import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Single sign-on through a company's own identity provider: OpenID Connect,
// the authorization code flow with PKCE (migration 147). Microsoft Entra ID,
// Google Workspace, Okta, Auth0 and Keycloak all speak it.
//
//   1. start     the person gives their email; its domain names the company
//                whose provider signs them in. A state, a nonce and a PKCE
//                verifier are made and kept ten minutes (sso_states, the state
//                stored only as its hash); the browser goes to the provider.
//   2. callback  the provider sends the browser back with a code and the
//                state. The state is used once and deleted. The code is
//                exchanged, with the verifier and the client secret, for an ID
//                token, which is checked here: an RS256 signature by a key in
//                the provider's published JWKS, the issuer, the audience (our
//                client id), not expired, and the nonce we sent.
//   3. session   the token's email, verified by the provider and of one of the
//                company's domains, must be an active user of that company:
//                nobody is created by signing in. The book's own address rules
//                still apply; the provider is trusted for the second factor,
//                so the book's own two-step code is not asked again.
//
// "Require single sign-on" refuses a password to everyone in the company but
// an admin, so a provider that is down or misconfigured cannot lock the
// company out of its own books.
//
// The provider's address must be https, except on this machine (localhost),
// for testing. No library: node's crypto reads a JWK and checks RS256.
// ─────────────────────────────────────────────────────────────────────────────

import { createHash, createPublicKey, randomBytes, verify as verifySignature, type JsonWebKey } from 'node:crypto';
import type { Executor, Trx } from '../db';
import { ApiError, badRequest, notFound } from '../http';
import { seal, unseal } from '../crypto/fields';

export interface SsoConfig {
  issuer: string; clientId: string; hasSecret: boolean; domains: string[]; enabled: boolean; enforce: boolean;
}

const STATE_MINUTES = 10;
const CACHE_MS = 10 * 60_000;
const SKEW_S = 120;
const DOMAIN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const b64url = (b: Buffer) => b.toString('base64url');
const sha256 = (s: string) => createHash('sha256').update(s).digest();
const trimSlash = (s: string) => s.replace(/\/+$/, '');

/** Refused unless https, or http to this machine. */
export function issuerProblem(issuer: string): string | null {
  let u: URL;
  try { u = new URL(issuer); } catch { return 'The issuer is a web address, such as https://login.microsoftonline.com/<tenant>/v2.0.'; }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return 'The issuer must be an https address (http only for a provider on this machine, for testing).';
  if (u.search || u.hash) return 'The issuer has no query or fragment.';
  return null;
}

const parseDomains = (v: unknown): string[] => {
  const raw = typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return []; } })() : v;
  return Array.isArray(raw) ? raw.map(String) : [];
};

export async function getSsoConfig(ex: Executor, orgId: number): Promise<SsoConfig | null> {
  const r = await ex.selectFrom('sso_configs').selectAll().where('org_id', '=', orgId).executeTakeFirst();
  if (!r) return null;
  return { issuer: r.issuer, clientId: r.client_id, hasSecret: !!r.client_secret, domains: parseDomains(r.domains), enabled: !!r.enabled, enforce: !!r.enforce };
}

export async function saveSsoConfig(trx: Trx, orgId: number, userId: number, input: {
  issuer: string; clientId: string; clientSecret?: string | null; domains: string[]; enabled: boolean; enforce: boolean;
}) {
  const issuer = trimSlash(input.issuer.trim());
  const p = issuerProblem(issuer);
  if (p) throw badRequest(p);
  if (!input.clientId.trim()) throw badRequest('Give the client (application) id the provider gave this app.');
  const domains = [...new Set(input.domains.map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean))];
  if (!domains.length) throw badRequest('Name at least one email domain the provider signs in, such as example.ca.');
  const bad = domains.find((d) => !DOMAIN.test(d));
  if (bad) throw badRequest(`${bad} is not an email domain.`);
  // A domain is another company's to claim only once.
  const taken = await trx.selectFrom('sso_configs').select(['org_id', 'domains']).where('org_id', '<>', orgId).execute();
  const clash = domains.find((d) => taken.some((t) => parseDomains(t.domains).includes(d)));
  if (clash) throw badRequest(`${clash} is already signed in through another company's provider.`);
  const existing = await trx.selectFrom('sso_configs').select('client_secret').where('org_id', '=', orgId).executeTakeFirst();
  // A secret left out on an edit stays as it was; sent, it replaces the one on file.
  const secret = input.clientSecret === undefined ? existing?.client_secret ?? null : seal(input.clientSecret?.trim() || null);
  const values = {
    issuer, client_id: input.clientId.trim(), client_secret: secret, domains: JSON.stringify(domains),
    enabled: input.enabled ? 1 : 0, enforce: input.enabled && input.enforce ? 1 : 0, updated_by_user_id: userId,
  };
  if (existing) await trx.updateTable('sso_configs').set(values).where('org_id', '=', orgId).execute();
  else await trx.insertInto('sso_configs').values({ org_id: orgId, ...values }).execute();
  return getSsoConfig(trx, orgId);
}

export async function deleteSsoConfig(trx: Trx, orgId: number) {
  await trx.deleteFrom('sso_configs').where('org_id', '=', orgId).execute();
}

/** Whether a password is refused to this user: the company requires single sign-on and they are not an admin. */
export async function passwordRefused(ex: Executor, orgId: number, role: string): Promise<boolean> {
  if (role === 'admin') return false;
  const c = await getSsoConfig(ex, orgId);
  return !!c?.enabled && c.enforce;
}

// ── The provider's documents, cached ─────────────────────────────────────────

interface Discovery { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; token_endpoint_auth_methods_supported?: string[] }
const discoveryCache = new Map<string, { at: number; doc: Discovery }>();
const jwksCache = new Map<string, { at: number; keys: (JsonWebKey & { kid?: string; use?: string; alg?: string })[] }>();

async function getJson(url: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8000), redirect: 'error' });
  const text = await res.text();
  let body: unknown = null;
  try { body = JSON.parse(text); } catch { /* reported below */ }
  if (!res.ok) {
    const e = body as { error?: string; error_description?: string } | null;
    throw new ApiError(502, `The provider answered ${res.status}${e?.error ? `: ${e.error}${e.error_description ? ` (${e.error_description})` : ''}` : ''}.`, 'sso_provider');
  }
  if (body === null) throw new ApiError(502, 'The provider did not answer in JSON.', 'sso_provider');
  return body;
}

export async function discover(issuer: string): Promise<Discovery> {
  const hit = discoveryCache.get(issuer);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.doc;
  const doc = await getJson(`${issuer}/.well-known/openid-configuration`) as Discovery;
  if (trimSlash(doc.issuer ?? '') !== issuer) throw new ApiError(502, `The provider calls itself ${doc.issuer}, not ${issuer}: check the issuer.`, 'sso_provider');
  for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
    if (!doc[k] || issuerProblem(new URL(doc[k]).origin)) throw new ApiError(502, `The provider's ${k.replace('_', ' ')} is missing or not https.`, 'sso_provider');
  }
  discoveryCache.set(issuer, { at: Date.now(), doc });
  return doc;
}

async function signingKey(jwksUri: string, kid: string | undefined) {
  const find = (keys: (JsonWebKey & { kid?: string; use?: string })[]) => keys.find((k) => k.kty === 'RSA' && (k.use ?? 'sig') === 'sig' && (!kid || k.kid === kid));
  let hit = jwksCache.get(jwksUri);
  let key = hit && Date.now() - hit.at < CACHE_MS ? find(hit.keys) : undefined;
  // A key not yet seen: the provider may have rotated its keys. Fetch once more.
  if (!key) {
    const doc = await getJson(jwksUri) as { keys?: (JsonWebKey & { kid?: string })[] };
    hit = { at: Date.now(), keys: doc.keys ?? [] };
    jwksCache.set(jwksUri, hit);
    key = find(hit.keys);
  }
  if (!key) throw new ApiError(401, 'The sign-in was signed with a key the provider does not publish.', 'sso_token');
  return createPublicKey({ key, format: 'jwk' });
}

export interface IdClaims { iss: string; aud: string | string[]; azp?: string; exp: number; iat?: number; nonce?: string; email?: string; email_verified?: boolean | string; preferred_username?: string; upn?: string; name?: string; sub: string }

/**
 * An ID token checked: RS256 by a published key, our issuer and client id,
 * in date, and carrying our nonce. Returns its claims.
 */
export async function verifyIdToken(token: string, expect: { issuer: string; clientId: string; nonce: string; jwksUri: string; now?: number }): Promise<IdClaims> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new ApiError(401, 'The provider sent something that is not an ID token.', 'sso_token');
  const [h, p, s] = parts;
  let header: { alg?: string; kid?: string };
  let claims: IdClaims;
  try {
    header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  } catch { throw new ApiError(401, 'The ID token could not be read.', 'sso_token'); }
  if (header.alg !== 'RS256') throw new ApiError(401, `The ID token is signed with ${header.alg ?? 'nothing'}; only RS256 is accepted.`, 'sso_token');
  const key = await signingKey(expect.jwksUri, header.kid);
  if (!verifySignature('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'))) throw new ApiError(401, 'The ID token\'s signature does not check out.', 'sso_token');
  const now = Math.floor((expect.now ?? Date.now()) / 1000);
  if (trimSlash(claims.iss ?? '') !== expect.issuer) throw new ApiError(401, 'The ID token is from another issuer.', 'sso_token');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(expect.clientId)) throw new ApiError(401, 'The ID token is for another application.', 'sso_token');
  if (aud.length > 1 && claims.azp && claims.azp !== expect.clientId) throw new ApiError(401, 'The ID token was issued to another application.', 'sso_token');
  if (typeof claims.exp !== 'number' || claims.exp + SKEW_S < now) throw new ApiError(401, 'The ID token has expired. Sign in again.', 'sso_token');
  if (typeof claims.iat === 'number' && claims.iat - SKEW_S > now) throw new ApiError(401, 'The ID token is dated in the future: check the server clocks.', 'sso_token');
  if (claims.nonce !== expect.nonce) throw new ApiError(401, 'The ID token does not answer this sign-in.', 'sso_token');
  return claims;
}

/** The email an ID token vouches for: its email claim, or a Microsoft account's username; refused if the provider says it is not verified. */
export function tokenEmail(c: IdClaims): string {
  const email = (c.email ?? (c.preferred_username?.includes('@') ? c.preferred_username : c.upn?.includes('@') ? c.upn : '') ?? '').trim().toLowerCase();
  if (!email) throw new ApiError(401, 'The provider did not say which email signed in. Add the email claim (scope "email") to the application.', 'sso_email');
  if (c.email_verified === false || c.email_verified === 'false') throw new ApiError(401, 'The provider says that email is not verified.', 'sso_email');
  return email;
}

// ── The flow ─────────────────────────────────────────────────────────────────

/** The company whose provider signs in this email: by its domain, where a user of that email exists. */
async function configForEmail(ex: Executor, email: string) {
  const domain = email.split('@')[1]?.toLowerCase() ?? '';
  if (!domain) throw badRequest('Give your work email.');
  const rows = await ex.selectFrom('sso_configs').selectAll().where('enabled', '=', 1).execute();
  const match = rows.find((r) => parseDomains(r.domains).includes(domain));
  if (!match) throw notFound(`Single sign-on is not set up for ${domain}. Sign in with your password, or ask your admin.`);
  return match;
}

export async function startSignIn(trx: Trx, input: { email: string; redirectUri: string }) {
  const email = input.email.trim().toLowerCase();
  const c = await configForEmail(trx, email);
  const d = await discover(c.issuer);
  const state = b64url(randomBytes(32));
  const nonce = b64url(randomBytes(24));
  const verifier = b64url(randomBytes(48));
  await trx.deleteFrom('sso_states').where('expires_at', '<', new Date()).execute();
  await trx.insertInto('sso_states').values({
    state_hash: sha256(state).toString('hex'), org_id: c.org_id, code_verifier: verifier, nonce, redirect_uri: input.redirectUri,
    expires_at: new Date(Date.now() + STATE_MINUTES * 60_000),
  }).execute();
  const url = new URL(d.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: 'code', client_id: c.client_id, redirect_uri: input.redirectUri, scope: 'openid email profile',
    state, nonce, code_challenge: b64url(sha256(verifier)), code_challenge_method: 'S256', login_hint: email,
  }).toString();
  return { url: url.toString(), orgId: Number(c.org_id) };
}

/** The provider's answer: the state used up, the code exchanged, the token checked, the user found. */
export async function finishSignIn(trx: Trx, input: { code: string; state: string }) {
  const hash = sha256(input.state).toString('hex');
  const st = await trx.selectFrom('sso_states').selectAll().where('state_hash', '=', hash).forUpdate().executeTakeFirst();
  if (!st) throw new ApiError(400, 'That sign-in has already been used or was never started. Start again.', 'sso_state');
  await trx.deleteFrom('sso_states').where('state_hash', '=', hash).execute();
  if (new Date(st.expires_at) < new Date()) throw new ApiError(400, 'That sign-in took longer than ten minutes. Start again.', 'sso_state');
  const c = await trx.selectFrom('sso_configs').selectAll().where('org_id', '=', st.org_id).where('enabled', '=', 1).executeTakeFirst();
  if (!c) throw new ApiError(400, 'Single sign-on has been turned off for this company.', 'sso_state');
  const d = await discover(c.issuer);
  const secret = unseal(c.client_secret);
  const form = new URLSearchParams({ grant_type: 'authorization_code', code: input.code, redirect_uri: st.redirect_uri, code_verifier: st.code_verifier, client_id: c.client_id });
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  const methods = d.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
  if (secret) {
    if (methods.includes('client_secret_basic')) headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(c.client_id)}:${encodeURIComponent(secret)}`).toString('base64')}`;
    else form.set('client_secret', secret);
  }
  const tokens = await getJson(d.token_endpoint, { method: 'POST', headers, body: form.toString() }) as { id_token?: string };
  if (!tokens.id_token) throw new ApiError(502, 'The provider sent no ID token. Is the "openid" scope allowed for the application?', 'sso_provider');
  const claims = await verifyIdToken(tokens.id_token, { issuer: c.issuer, clientId: c.client_id, nonce: st.nonce, jwksUri: d.jwks_uri });
  const email = tokenEmail(claims);
  if (!parseDomains(c.domains).includes(email.split('@')[1])) throw new ApiError(403, `${email} is not of a domain this company signs in.`, 'sso_email');
  const user = await trx.selectFrom('users')
    .select(['id', 'org_id', 'name', 'email', 'role', 'home_branch_id', 'is_active', 'mfa_enabled_at'])
    .where('org_id', '=', st.org_id).where('email', '=', email).executeTakeFirst();
  if (!user) throw new ApiError(403, `${email} is not a user of this company. An admin adds you under Settings → Users first.`, 'sso_no_user');
  if (!user.is_active) throw new ApiError(403, 'This account has been disabled.', 'disabled');
  return { user, issuer: c.issuer, subject: claims.sub };
}
