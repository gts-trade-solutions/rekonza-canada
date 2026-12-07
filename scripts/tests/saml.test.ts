// SAML single sign-on (migration 172; lib/server/auth/saml.ts, oidc.ts):
// the settings, the AuthnRequest, and an assertion signed by a provider's key
// accepted once — and refused when replayed, signed by another key, meant for
// another application, unsolicited, or naming someone who is not a user.
//
// Each run makes a throwaway provider certificate with openssl, so no key is
// kept in the repository; without openssl the tests are skipped.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/saml.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { SignedXml } from 'xml-crypto';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { ApiError } from '../../lib/server/http';
import { finishSamlSignIn, getSsoConfig, saveSsoConfig, startSignIn } from '../../lib/server/auth/oidc';
import { readCertificates, samlFor, samlUrls } from '../../lib/server/auth/saml';

test.after(() => db.destroy());

const SITE = 'https://books.example.ca';
const IDP = 'https://idp.example.test/entity';
const DOMAIN = 'saml-test.example';

/** A key and a self-signed certificate, made by openssl for this run only. */
function keyPair(cn: string): { key: string; cert: string } | null {
  const dir = mkdtempSync(path.join(tmpdir(), 'saml-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '2', '-subj', `/CN=${cn}`], { stdio: 'ignore' });
    return { key: readFileSync(path.join(dir, 'k.pem'), 'utf8'), cert: readFileSync(path.join(dir, 'c.pem'), 'utf8') };
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const idp = keyPair('test-idp');
const stranger = keyPair('someone-else');
const skip = !idp || !stranger ? 'openssl is not available here' : false;

interface Fx { trx: Trx; orgId: number; userEmail: string }

async function company(fn: (f: Fx) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const tag = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'SAML Test Ltd.', email: `saml-${tag}@example.ca`, country: 'CA', gstRegistrationType: 'regular', provincialRegistrations: {}, filingFrequency: 'quarterly' },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: `${tag.slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Admin', email: `saml-admin-${tag}@example.ca`, password: 'Saml@2026Test' },
      });
      const orgId = created.orgId;
      // A domain is one company's: this run's own, so a test company left by another run is no clash.
      const domain = `${tag}.${DOMAIN}`;
      const userEmail = `amy@${domain}`;
      await trx.insertInto('users').values({ org_id: orgId, name: 'Amy Reyes', email: userEmail, role: 'accountant' }).execute();
      await saveSsoConfig(trx, orgId, Object.values(created.users)[0], {
        protocol: 'saml', issuer: IDP, samlEntryPoint: 'https://idp.example.test/sso', samlCertificate: idp!.cert, domains: [domain], enabled: true, enforce: false,
      });
      await fn({ trx, orgId, userEmail });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

/** Start a sign-in, and the AuthnRequest's ID the provider will answer. */
async function start(f: Fx, email = f.userEmail) {
  const { url } = await startSignIn(f.trx, { email, redirectUri: `${SITE}/api/auth/sso/callback`, site: SITE });
  const u = new URL(url);
  const xml = inflateRawSync(Buffer.from(u.searchParams.get('SAMLRequest')!, 'base64')).toString('utf8');
  return { url: u, xml, requestId: /ID="([^"]+)"/.exec(xml)![1] };
}

/** A provider's answer: the assertion signed with `key`. */
function response(f: Fx, o: { inResponseTo?: string | null; email?: string; audience?: string; key?: string; cert?: string; issuer?: string }) {
  const urls = samlUrls(SITE, f.orgId);
  const now = new Date();
  const iso = (ms: number) => new Date(now.getTime() + ms).toISOString();
  const irt = o.inResponseTo ? ` InResponseTo="${o.inResponseTo}"` : '';
  const id = `_a${Math.random().toString(16).slice(2)}`;
  const xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${Math.random().toString(16).slice(2)}" Version="2.0" IssueInstant="${iso(0)}" Destination="${urls.acsUrl}"${irt}>`
    + `<saml:Issuer>${o.issuer ?? IDP}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`
    + `<saml:Assertion ID="${id}" Version="2.0" IssueInstant="${iso(0)}"><saml:Issuer>${o.issuer ?? IDP}</saml:Issuer>`
    + `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${o.email ?? f.userEmail}</saml:NameID>`
    + `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData${irt} NotOnOrAfter="${iso(300_000)}" Recipient="${urls.acsUrl}"/></saml:SubjectConfirmation></saml:Subject>`
    + `<saml:Conditions NotBefore="${iso(-60_000)}" NotOnOrAfter="${iso(300_000)}"><saml:AudienceRestriction><saml:Audience>${o.audience ?? urls.entityId}</saml:Audience></saml:AudienceRestriction></saml:Conditions>`
    + `<saml:AuthnStatement AuthnInstant="${iso(0)}" SessionIndex="_s1"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`
    + `</saml:Assertion></samlp:Response>`;
  const sig = new SignedXml({
    privateKey: o.key ?? idp!.key, publicCert: o.cert ?? idp!.cert,
    signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256', canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
  });
  sig.addReference({ xpath: "//*[local-name(.)='Assertion']", digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256', transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'] });
  sig.computeSignature(xml, { location: { reference: "//*[local-name(.)='Assertion']/*[local-name(.)='Issuer']", action: 'after' } });
  return Buffer.from(sig.getSignedXml()).toString('base64');
}

const refused = (re: RegExp) => (e: unknown) => e instanceof ApiError && re.test(e.message);

test('the provider’s certificate is read as pasted, and refused when it is not one', { skip }, () => {
  const pem = readCertificates(idp!.cert);
  assert.ok('pems' in pem && pem.info[0].subject.includes('test-idp') && !pem.info[0].expired);
  const bare = readCertificates(idp!.cert.replace(/-----(BEGIN|END) CERTIFICATE-----|\s/g, ''));
  assert.ok('pems' in bare, 'the bare base64 a metadata file carries');
  assert.ok('problem' in readCertificates('not a certificate'));
  assert.ok('problem' in readCertificates(''));
});

test('a company set up for SAML: its settings, its metadata, and an AuthnRequest to the provider', { skip }, () => company(async (f) => {
  const c = await getSsoConfig(f.trx, f.orgId);
  assert.equal(c?.protocol, 'saml'); assert.equal(c?.issuer, IDP); assert.equal(c?.clientId, null); assert.equal(c?.certificates.length, 1);
  const urls = samlUrls(SITE, f.orgId);
  assert.equal(urls.acsUrl, `${SITE}/api/auth/sso/saml/${f.orgId}/acs`);
  const meta = samlFor(f.trx, { orgId: f.orgId, idpEntityId: IDP, entryPoint: 'https://idp.example.test/sso', certificates: idp!.cert }, SITE).generateServiceProviderMetadata(null, null);
  assert.ok(meta.includes(`entityID="${urls.entityId}"`) && meta.includes(`Location="${urls.acsUrl}"`), meta.slice(0, 400));
  const { url, xml, requestId } = await start(f);
  assert.equal(`${url.origin}${url.pathname}`, 'https://idp.example.test/sso');
  assert.equal(url.searchParams.get('login_hint'), f.userEmail);
  assert.ok(xml.includes(`AssertionConsumerServiceURL="${urls.acsUrl}"`) && xml.includes(urls.entityId));
  assert.ok(requestId.startsWith('_'));
  // A setting with no certificate, or a plain-http sign-on URL, is refused.
  await assert.rejects(saveSsoConfig(f.trx, f.orgId, 1, { protocol: 'saml', issuer: IDP, samlEntryPoint: 'http://idp.example.test/sso', domains: ['x.example'], enabled: true, enforce: false }), /https/);
}));

test('a signed assertion answering our request signs the user in, once', { skip }, () => company(async (f) => {
  const { requestId } = await start(f);
  const answer = response(f, { inResponseTo: requestId });
  const r = await finishSamlSignIn(f.trx, { orgId: f.orgId, samlResponse: answer, site: SITE });
  assert.equal(r.user.email, f.userEmail);
  assert.equal(r.issuer, IDP);
  await assert.rejects(finishSamlSignIn(f.trx, { orgId: f.orgId, samlResponse: answer, site: SITE }), refused(/does not answer a sign-in started here|used already/), 'the same answer again');
}));

test('refused: signed by another key, meant for another application, unsolicited, or not a user', { skip }, () => company(async (f) => {
  const forged = await start(f);
  await assert.rejects(finishSamlSignIn(f.trx, { orgId: f.orgId, samlResponse: response(f, { inResponseTo: forged.requestId, key: stranger!.key, cert: stranger!.cert }), site: SITE }), refused(/signature does not match/));
  const elsewhere = await start(f);
  await assert.rejects(finishSamlSignIn(f.trx, { orgId: f.orgId, samlResponse: response(f, { inResponseTo: elsewhere.requestId, audience: 'https://another.app/metadata' }), site: SITE }), refused(/another application/));
  await assert.rejects(finishSamlSignIn(f.trx, { orgId: f.orgId, samlResponse: response(f, { inResponseTo: null }), site: SITE }), refused(/does not answer a sign-in started here/), 'an unsolicited (IdP-initiated) answer');
  const wrongIdp = await start(f);
  await assert.rejects(finishSamlSignIn(f.trx, { orgId: f.orgId, samlResponse: response(f, { inResponseTo: wrongIdp.requestId, issuer: 'https://other-idp.example/entity' }), site: SITE }), refused(/another provider|signature does not match/));
  const stranger2 = await start(f);
  const domain = f.userEmail.split('@')[1];
  await assert.rejects(finishSamlSignIn(f.trx, { orgId: f.orgId, samlResponse: response(f, { inResponseTo: stranger2.requestId, email: `bob@${domain}` }), site: SITE }), refused(/not a user of this company/));
  const otherDomain = await start(f);
  await assert.rejects(finishSamlSignIn(f.trx, { orgId: f.orgId, samlResponse: response(f, { inResponseTo: otherDomain.requestId, email: 'amy@not-ours.example' }), site: SITE }), refused(/not of a domain/));
}));
