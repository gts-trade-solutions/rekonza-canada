import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Single sign-on by SAML 2.0 (migration 172), beside OpenID Connect (oidc.ts).
// Microsoft Entra ID, Okta, OneLogin, ADFS, Google Workspace and JumpCloud all
// speak it. The XML signature work is @node-saml/node-saml's; what this file
// decides is how a company's provider is set up and what is trusted.
//
//   1. start     the email's domain names the company (oidc.ts startSignIn);
//                an AuthnRequest goes to the provider by HTTP-Redirect. Its
//                ID is kept ten minutes in sso_states, as a hash.
//   2. acs       the provider posts the SAMLResponse to this company's
//                assertion consumer URL. Accepted only if the assertion is
//                signed by the provider's certificate on file, issued by its
//                entity ID, meant for this app (audience and recipient), in
//                time, and in answer to a request we sent: unsolicited
//                (IdP-initiated) responses are refused, each request ID is
//                used once, and an assertion seen before is refused.
//   3. session   the email in the assertion (its NameID, or an email
//                attribute), of one of the company's domains, must be an
//                active user of that company, as for OpenID.
//
// This app's entity ID is its metadata URL, per company:
//   <site>/api/auth/sso/saml/<company>/metadata    (SP metadata XML)
//   <site>/api/auth/sso/saml/<company>/acs         (assertion consumer, POST)
// ─────────────────────────────────────────────────────────────────────────────

import { createHash, X509Certificate } from 'node:crypto';
import { SAML, ValidateInResponseTo, type CacheItem, type CacheProvider, type Profile } from '@node-saml/node-saml';
import type { Executor, Trx } from '../db';
import { ApiError } from '../http';

const REQUEST_MINUTES = 10;
const SKEW_MS = 120_000;
const EMAIL_FORMAT = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** This app's addresses for one company, given to its provider. */
export function samlUrls(site: string, orgId: number) {
  const base = `${site.replace(/\/+$/, '')}/api/auth/sso/saml/${orgId}`;
  return { entityId: `${base}/metadata`, acsUrl: `${base}/acs`, metadataUrl: `${base}/metadata` };
}

/** The provider's sign-on URL: https, or http to this machine for testing. */
export function entryPointProblem(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return 'The single sign-on URL is a web address, such as https://login.microsoftonline.com/<tenant>/saml2.'; }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return 'The single sign-on URL must be https (http only for a provider on this machine, for testing).';
  return null;
}

export interface CertInfo { subject: string; validTo: string; expired: boolean; fingerprint: string }

/**
 * The provider's signing certificate(s) as pasted: PEM blocks, or the bare
 * base64 a metadata file carries. Each is read as X.509; what is wrong is said.
 * A second certificate may be kept while the provider rolls its key over.
 */
export function readCertificates(text: string): { pems: string[]; info: CertInfo[] } | { problem: string } {
  const raw = text.trim();
  if (!raw) return { problem: 'Paste the provider’s signing certificate (the X.509 certificate from its SAML set-up or metadata).' };
  const blocks = raw.includes('-----BEGIN')
    ? [...raw.matchAll(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g)].map((m) => m[1])
    : [raw];
  if (!blocks.length) return { problem: 'No certificate was found between BEGIN CERTIFICATE and END CERTIFICATE.' };
  if (blocks.length > 3) return { problem: 'Keep at most three certificates (the current one and those being rolled over to).' };
  const pems: string[] = [];
  const info: CertInfo[] = [];
  for (const b of blocks) {
    const body = b.replace(/[^A-Za-z0-9+/=]/g, '');
    const pem = `-----BEGIN CERTIFICATE-----\n${body.match(/.{1,64}/g)?.join('\n') ?? ''}\n-----END CERTIFICATE-----`;
    try {
      const x = new X509Certificate(pem);
      const validTo = new Date(x.validTo).toISOString().slice(0, 10);
      info.push({ subject: x.subject.replace(/\n/g, ', '), validTo, expired: new Date(x.validTo) < new Date(), fingerprint: x.fingerprint256 });
      pems.push(pem);
    } catch {
      return { problem: 'That is not an X.509 certificate. Copy the whole certificate, or the base64 between its BEGIN and END lines.' };
    }
  }
  return { pems, info };
}

/** What a certificate on file says, for the settings screen. */
export function certificateInfo(stored: string | null): CertInfo[] {
  if (!stored) return [];
  const r = readCertificates(stored);
  return 'info' in r ? r.info : [];
}

/**
 * Request IDs and assertion IDs kept in sso_states, as hashes: a request ID
 * until it is answered (or ten minutes), an assertion ID until it would have
 * expired anyway, so neither can be used twice. Bound to the company.
 */
function stateCache(ex: Executor | Trx, orgId: number, acsUrl: string): CacheProvider {
  const reqKey = (k: string) => sha(`saml-request:${orgId}:${k}`);
  // The library keeps the moment the request was made as its value, and reads it back to judge the request's age.
  const row = async (hash: string) => ex.selectFrom('sso_states').select(['org_id', 'expires_at', 'code_verifier']).where('state_hash', '=', hash).executeTakeFirst();
  const live = (r: { org_id: number; expires_at: Date } | undefined) => !!r && Number(r.org_id) === orgId && new Date(r.expires_at) > new Date();
  return {
    async saveAsync(key: string, value: string): Promise<CacheItem | null> {
      await ex.deleteFrom('sso_states').where('expires_at', '<', new Date()).execute();
      await ex.insertInto('sso_states').values({
        state_hash: reqKey(key), org_id: orgId, code_verifier: value.slice(0, 128), nonce: 'saml', redirect_uri: acsUrl.slice(0, 500),
        expires_at: new Date(Date.now() + REQUEST_MINUTES * 60_000),
      }).execute();
      return { value, createdAt: Date.now() };
    },
    async getAsync(key: string) {
      const r = await row(reqKey(key));
      return live(r) ? r!.code_verifier : null;
    },
    async removeAsync(key: string | null) {
      if (!key) return null;
      await ex.deleteFrom('sso_states').where('state_hash', '=', reqKey(key)).execute();
      return key;
    },
    async consumeAsync(key: string) {
      const hash = reqKey(key);
      const r = await row(hash);
      const deleted = await ex.deleteFrom('sso_states').where('state_hash', '=', hash).executeTakeFirst();
      // Of two copies of one response, only the one that deleted the row goes on.
      return Number(deleted.numDeletedRows) === 1 && live(r) ? r!.code_verifier : null;
    },
    async saveIfAbsentAsync(key: string, _value: string, expiresAtMs: number) {
      try {
        await ex.insertInto('sso_states').values({
          state_hash: sha(`saml-assertion:${orgId}:${key}`), org_id: orgId, code_verifier: '', nonce: 'saml-assertion', redirect_uri: acsUrl.slice(0, 500),
          expires_at: new Date(Math.max(expiresAtMs, Date.now() + 60_000)),
        }).execute();
        return true;
      } catch (e) {
        if ((e as { code?: string }).code === 'ER_DUP_ENTRY') return false;
        throw e;
      }
    },
  };
}

export interface SamlSettings { orgId: number; idpEntityId: string; entryPoint: string; certificates: string }

/** The library set up for one company: what is checked, as the header says. */
export function samlFor(ex: Executor | Trx, s: SamlSettings, site: string): SAML {
  const urls = samlUrls(site, s.orgId);
  const certs = readCertificates(s.certificates);
  if ('problem' in certs) throw new ApiError(500, `The provider’s certificate on file cannot be read: ${certs.problem}`, 'sso_config');
  return new SAML({
    entryPoint: s.entryPoint,
    issuer: urls.entityId,
    audience: urls.entityId,
    callbackUrl: urls.acsUrl,
    idpIssuer: s.idpEntityId,
    idpCert: certs.pems,
    identifierFormat: EMAIL_FORMAT,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    acceptedClockSkewMs: SKEW_MS,
    validateInResponseTo: ValidateInResponseTo.always,
    requestIdExpirationPeriodMs: REQUEST_MINUTES * 60_000,
    rejectReplayedAssertions: true,
    cacheProvider: stateCache(ex, s.orgId, urls.acsUrl),
    // The provider decides how strongly to sign people in (its MFA included); none is asked for here.
    disableRequestedAuthnContext: true,
    signatureAlgorithm: 'sha256',
  });
}

/** The URL the browser is sent to, carrying the AuthnRequest. */
export async function samlAuthorizeUrl(trx: Trx, s: SamlSettings, site: string, email: string): Promise<string> {
  const saml = samlFor(trx, s, site);
  // login_hint fills the email on providers that read it (Entra ID); the others ignore it.
  return saml.getAuthorizeUrlAsync('', { additionalParams: { login_hint: email } });
}

const EMAIL_ATTRS = ['email', 'mail', 'urn:oid:0.9.2342.19200300.100.1.3', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn', 'emailAddress'];

/** The email an assertion signs in: its NameID when that is an email, else an email attribute. */
export function samlEmail(p: Profile): string {
  const fromName = p.nameID && /@/.test(p.nameID) ? p.nameID : '';
  const attrs = p as unknown as Record<string, unknown>;
  const fromAttr = EMAIL_ATTRS.map((k) => attrs[k]).map((v) => (Array.isArray(v) ? v[0] : v)).find((v) => typeof v === 'string' && /@/.test(v)) as string | undefined;
  const email = (fromName || fromAttr || '').trim().toLowerCase();
  if (!email) throw new ApiError(401, 'The provider did not say which email signed in. Send the email as the NameID (email address format) or as an "email" attribute.', 'sso_email');
  return email;
}

/** Check a posted SAMLResponse and say whose email it signs in. */
export async function samlAssertionEmail(trx: Trx, s: SamlSettings, site: string, samlResponse: string): Promise<{ email: string; profile: Profile }> {
  const saml = samlFor(trx, s, site);
  let profile: Profile | null;
  try {
    ({ profile } = await saml.validatePostResponseAsync({ SAMLResponse: samlResponse }));
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    console.warn('[sso] SAML response refused:', why);
    throw new ApiError(401, `The identity provider's answer was refused: ${plain(why)}`, 'sso_saml');
  }
  if (!profile) throw new ApiError(401, 'The identity provider sent a sign-out, not a sign-in.', 'sso_saml');
  return { email: samlEmail(profile), profile };
}

/** The library's reasons, in words a person can act on. */
function plain(why: string): string {
  if (/InResponseTo/i.test(why)) return 'it does not answer a sign-in started here, or it was used already. Start again from the sign-in page.';
  if (/signature/i.test(why)) return 'its signature does not match the provider’s certificate on file. Check the certificate under Settings → Sign-ins.';
  if (/audience/i.test(why)) return 'it is meant for another application. Check the entity ID given to the provider.';
  if (/issuer/i.test(why)) return 'it comes from another provider than the one set up. Check the provider’s entity ID.';
  if (/expired|NotOnOrAfter|NotBefore|too old/i.test(why)) return 'it is out of date. Check that the provider’s clock is right, and start again.';
  if (/replay|already/i.test(why)) return 'it was used already. Start again from the sign-in page.';
  return 'it could not be verified. Start again, or sign in with your password.';
}
