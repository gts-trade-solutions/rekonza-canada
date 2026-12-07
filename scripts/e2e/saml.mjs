// SAML single sign-on through the screens (migration 172; lib/server/auth/saml.ts).
//
//   BASE=http://localhost:5101 node scripts/e2e/saml.mjs
//
// Signs up a fresh company, adds a user of its own email domain, and sets up
// SAML against an identity provider this script runs on 127.0.0.1: it reads
// the AuthnRequest, signs an assertion with a throwaway key (openssl, made
// for this run), and posts it back through the browser as a real provider
// does. Then: signed in with no password; the same answer replayed is
// refused; an answer nobody asked for is refused; the settings screen and the
// metadata say what to give the provider.

import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { SignedXml } from 'xml-crypto';
import { start, BASE } from './_sr7-common.mjs';

const t = await start('saml');
const { browser, page, check, shot, go, api, signUp, finish } = t;
const tag = String(Date.now()).slice(-6);
const DOMAIN = `saml-${tag}.example`;
const AMY = `amy@${DOMAIN}`;

// ── A throwaway provider key and certificate ──
const dir = mkdtempSync(path.join(tmpdir(), 'saml-e2e-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '2', '-subj', '/CN=e2e-saml-idp'], { stdio: 'ignore' });
const KEY = readFileSync(path.join(dir, 'k.pem'), 'utf8');
const CERT = readFileSync(path.join(dir, 'c.pem'), 'utf8');
rmSync(dir, { recursive: true, force: true });

// ── The provider: reads the AuthnRequest, answers with a signed assertion posted by the browser ──
let IDP = '';
const ENTITY = 'https://idp.e2e.test/entity';
let last = null;
function signedResponse({ acs, audience, inResponseTo, email }) {
  const now = Date.now();
  const iso = (ms) => new Date(now + ms).toISOString();
  const irt = inResponseTo ? ` InResponseTo="${inResponseTo}"` : '';
  const rnd = () => Math.random().toString(16).slice(2);
  const xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${rnd()}" Version="2.0" IssueInstant="${iso(0)}" Destination="${acs}"${irt}>`
    + `<saml:Issuer>${ENTITY}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`
    + `<saml:Assertion ID="_a${rnd()}" Version="2.0" IssueInstant="${iso(0)}"><saml:Issuer>${ENTITY}</saml:Issuer>`
    + `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${email}</saml:NameID>`
    + `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData${irt} NotOnOrAfter="${iso(300_000)}" Recipient="${acs}"/></saml:SubjectConfirmation></saml:Subject>`
    + `<saml:Conditions NotBefore="${iso(-60_000)}" NotOnOrAfter="${iso(300_000)}"><saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>`
    + `<saml:AuthnStatement AuthnInstant="${iso(0)}" SessionIndex="_s1"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`
    + `</saml:Assertion></samlp:Response>`;
  const sig = new SignedXml({ privateKey: KEY, publicCert: CERT, signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256', canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#' });
  sig.addReference({ xpath: "//*[local-name(.)='Assertion']", digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256', transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'] });
  sig.computeSignature(xml, { location: { reference: "//*[local-name(.)='Assertion']/*[local-name(.)='Issuer']", action: 'after' } });
  return Buffer.from(sig.getSignedXml()).toString('base64');
}
const autoPost = (acs, samlResponse) => `<!doctype html><html><body><form method="post" action="${acs}"><input type="hidden" name="SAMLResponse" value="${samlResponse}"></form><script>document.forms[0].submit()</script></body></html>`;
let spUrls = null;
const idp = http.createServer((req, res) => {
  const u = new URL(req.url, IDP);
  const html = (body) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(body); };
  if (u.pathname === '/sso') {
    const xml = inflateRawSync(Buffer.from(u.searchParams.get('SAMLRequest') ?? '', 'base64')).toString('utf8');
    const id = /ID="([^"]+)"/.exec(xml)?.[1];
    const acs = /AssertionConsumerServiceURL="([^"]+)"/.exec(xml)?.[1];
    const audience = /<saml:Issuer[^>]*>([^<]+)<\/saml:Issuer>/.exec(xml)?.[1];
    // The person signs in at once, as the login hint.
    const email = u.searchParams.get('login_hint') ?? AMY;
    last = { acs, response: signedResponse({ acs, audience, inResponseTo: id, email }) };
    return html(autoPost(acs, last.response));
  }
  if (u.pathname === '/replay' && last) return html(autoPost(last.acs, last.response));
  if (u.pathname === '/unsolicited' && spUrls) return html(autoPost(spUrls.acsUrl, signedResponse({ acs: spUrls.acsUrl, audience: spUrls.entityId, inResponseTo: null, email: AMY })));
  res.writeHead(404); res.end();
});
await new Promise((r) => idp.listen(0, '127.0.0.1', r));
IDP = `http://127.0.0.1:${idp.address().port}`;

try {
  await signUp(`SAML ${tag} Pvt Ltd`);
  const added = await api('POST', '/api/settings/users', { action: 'add', name: 'Amy Reyes', email: AMY, role: 'accountant', seesAll: true });
  check('a user of the company’s own domain is added', added.status === 200, `${added.status} ${JSON.stringify(added.body).slice(0, 120)}`);

  // ── Set up ──
  const testCert = await api('POST', '/api/sso', { action: 'test', protocol: 'saml', issuer: ENTITY, samlEntryPoint: `${IDP}/sso`, samlCertificate: CERT });
  check('checking the settings reads the certificate', testCert.body?.ok === true && /e2e-saml-idp/.test(testCert.body?.message ?? ''), testCert.body?.message);
  const save = await api('POST', '/api/sso', { action: 'save', protocol: 'saml', issuer: ENTITY, samlEntryPoint: `${IDP}/sso`, samlCertificate: CERT, domains: [DOMAIN], enabled: true, enforce: false });
  check('SAML single sign-on is saved', save.status === 200 && save.body?.config?.protocol === 'saml' && save.body?.config?.certificates?.length === 1, `${save.status} ${JSON.stringify(save.body).slice(0, 160)}`);
  const sso = (await api('GET', '/api/sso')).body;
  spUrls = sso?.saml;
  check('the settings give the entity ID, ACS URL and metadata URL', /\/api\/auth\/sso\/saml\/\d+\/acs$/.test(spUrls?.acsUrl ?? ''), JSON.stringify(spUrls));
  const meta = await page.request.get(spUrls.metadataUrl);
  const metaXml = await meta.text();
  check('the metadata names this app and its ACS URL', meta.status() === 200 && metaXml.includes(`entityID="${spUrls.entityId}"`) && metaXml.includes(spUrls.acsUrl), `${meta.status()} ${metaXml.slice(0, 120)}`);
  await go('/settings?tab=sign-ins');
  await page.locator('[data-slot=sso-panel]').waitFor();
  check('the Sign-ins tab shows SAML with what to give the provider', (await page.locator('[data-slot=sso-saml-sp]').innerText()).includes(spUrls.acsUrl) && /SAML/.test(await page.locator('[data-slot=sso-status]').innerText()));
  await shot('saml-settings');

  // ── Sign in through the provider ──
  const out = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p2 = await out.newPage();
  await p2.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await p2.waitForLoadState('networkidle').catch(() => {});
  await p2.waitForTimeout(1200);
  await p2.locator('#email').fill(AMY);
  await p2.locator('[data-slot=login-sso]').click();
  await p2.waitForURL((u) => u.origin === new URL(BASE).origin && !u.pathname.startsWith('/login'), { timeout: 60000 }).catch(() => {});
  await p2.waitForLoadState('networkidle').catch(() => {});
  const who = await p2.evaluate(async () => { const r = await fetch('/api/auth/me', { credentials: 'include' }); return { status: r.status, text: await r.text() }; });
  check('signed in through the SAML provider, with no password', who.status === 200 && who.text.includes(AMY), `${who.status} ${p2.url()}`);
  await shot('saml-signed-in', p2).catch(() => {});
  await out.close();

  // ── The same answer again, and an answer nobody asked for ──
  for (const [what, route] of [['the same answer replayed', '/replay'], ['an answer nobody asked for (IdP-initiated)', '/unsolicited']]) {
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    await p.goto(`${IDP}${route}`);
    await p.waitForURL(/sso_error=/, { timeout: 30000 }).catch(() => {});
    const msg = decodeURIComponent(new URL(p.url()).searchParams.get('sso_error') ?? '');
    check(`${what} is refused, back at the sign-in page`, p.url().includes('/login') && /does not answer a sign-in started here|used already/.test(msg), `${p.url().slice(0, 80)} ${msg.slice(0, 120)}`);
    await ctx.close();
  }

  const removed = await api('POST', '/api/sso', { action: 'delete' });
  check('single sign-on removed again', removed.status === 200 && removed.body?.config === null);
} finally {
  idp.close();
}
await finish();
