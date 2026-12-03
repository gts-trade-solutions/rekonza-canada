//   BASE=http://localhost:5101 SHOTS=<folder> node scripts/e2e/stage6.mjs
//
// The Canada checklist's stage 6 (migration 147) as the Canadian demo's user
// sees it (scripts/seed-canada-stage6.ts): PIPEDA on the privacy screen (the
// privacy officer, the extended request, the assessed breach kept 24 months),
// the FINTRAC register with the franchisee's $11,000 in cash, the audit trail
// review written by the rules, a marketplace customer charged only the GST,
// the released payment batch as a CPA-005 file, and single sign-on through a
// provider this script runs on 127.0.0.1. It records and removes one FINTRAC
// report, makes and deletes one draft invoice, takes the batch's file number
// (kept for any later download), and sets single sign-on up and removes it.
import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { generateKeyPairSync, sign } from 'node:crypto';
import path from 'node:path';

const BASE = process.env.BASE || 'http://localhost:5101';
const SHOTS = process.env.SHOTS || path.join(process.cwd(), 'shots');
const EMAIL = process.env.EMAIL || 'canada.demo@example.com';
const PASSWORD = process.env.PASSWORD || 'Rekonza@2026';
mkdirSync(SHOTS, { recursive: true });

// ── A provider on this machine: discovery, keys, authorize (answers at once) and token ──
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'e2e', use: 'sig', alg: 'RS256' };
const codes = new Map();
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
let IDP = '';
const idp = http.createServer((req, res) => {
  const u = new URL(req.url, IDP);
  const json = (o, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (u.pathname === '/.well-known/openid-configuration') return json({ issuer: IDP, authorization_endpoint: `${IDP}/authorize`, token_endpoint: `${IDP}/token`, jwks_uri: `${IDP}/jwks`, token_endpoint_auth_methods_supported: ['client_secret_basic'] });
  if (u.pathname === '/jwks') return json({ keys: [jwk] });
  if (u.pathname === '/authorize') {
    // The person signs in at once, as the login hint.
    const code = `c-${Math.random().toString(36).slice(2)}`;
    const now = Math.floor(Date.now() / 1000);
    codes.set(code, { iss: IDP, aud: 'e2e-client', sub: 'e2e-user', exp: now + 300, iat: now, nonce: u.searchParams.get('nonce'), email: u.searchParams.get('login_hint'), email_verified: true, challenge: u.searchParams.get('code_challenge') });
    res.writeHead(302, { Location: `${u.searchParams.get('redirect_uri')}?code=${code}&state=${encodeURIComponent(u.searchParams.get('state'))}` });
    return res.end();
  }
  if (u.pathname === '/token' && req.method === 'POST') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const form = new URLSearchParams(raw);
      if (Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString() !== 'e2e-client:e2e-secret') return json({ error: 'invalid_client' }, 401);
      const claims = codes.get(form.get('code'));
      if (!claims || !form.get('code_verifier')) return json({ error: 'invalid_grant' }, 400);
      codes.delete(form.get('code'));
      const { challenge, ...id } = claims;
      void challenge;
      const head = b64({ alg: 'RS256', kid: 'e2e', typ: 'JWT' });
      const body = b64(id);
      json({ id_token: `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`, token_type: 'Bearer' });
    });
    return;
  }
  json({ error: 'not_found' }, 404);
});
await new Promise((r) => idp.listen(0, '127.0.0.1', r));
IDP = `http://127.0.0.1:${idp.address().port}`;

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 }, acceptDownloads: true });
const page = await ctx.newPage();
page.setDefaultTimeout(60000);
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message.slice(0, 200)}`));
// The refusals probed below (400, 404, 409) are the point; they are not page errors.
page.on('console', (m) => { if (m.type() === 'error' && !/favicon|DevTools|status of 40[0349]/i.test(m.text())) errors.push(`console: ${m.text().slice(0, 200)}`); });
page.on('response', (r) => { if (r.status() >= 500) errors.push(`HTTP ${r.status()} ${r.url().replace(BASE, '')}`); });

let pass = 0, fail = 0;
const check = (label, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`); ok ? pass++ : fail++; };
const idle = async (ms = 600, p = page) => { await p.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {}); await p.waitForTimeout(ms); };
const shot = async (name, p = page) => { await p.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }); console.log(`      shot ${name}.png`); };
const go = async (u, p = page) => { await p.goto(`${BASE}${u}`, { waitUntil: 'domcontentloaded', timeout: 120000 }); await idle(600, p); };
const api = (method, url, body, p = page) => p.evaluate(async ([m, u, b]) => {
  const r = await fetch(u, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
}, [method, url, body]);
const text = async (sel) => (await page.locator(sel).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();

let ssoOn = false;
try {
  await go('/login');
  await page.locator('#email').fill(EMAIL);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('button[type=submit]').click();
  await page.waitForURL(/\/(dashboard|change-password|two-step-setup)/, { timeout: 120000 });
  check('signed in to the Canadian demo', true);
  const masters = (await api('GET', '/api/masters')).json;
  const branch = masters.branches.find((b) => b.isPrimary) ?? masters.branches[0];

  // ── PIPEDA ──
  await go('/settings?tab=privacy');
  await page.locator('[data-slot=privacy-officer]').waitFor();
  check('the privacy screen speaks PIPEDA', (await page.locator('[data-slot=privacy-officer]').getAttribute('data-law')) === 'pipeda' && /Privacy officer/.test(await text('[data-slot=privacy-officer]')));
  const priv = (await api('GET', '/api/privacy')).json;
  const ext = priv.requests.find((r) => r.extendedTo);
  check('Toronto Garage\'s access request is extended once, by 30 days', ext && ext.firstDueOn === '2026-12-20' && ext.extendedTo === '2027-01-19' && /Toronto Garage/.test(ext.subjectName), JSON.stringify(ext ?? {}).slice(0, 120));
  check('the extension shows on the request', (await page.locator('[data-slot=privacy-extended]').count()) >= 1);
  const br = priv.breaches[0];
  check('the lost phone is assessed as no real risk, and kept until 18 November 2028', br?.realRisk === false && br.keepUntil === '2028-11-18', `${br?.realRisk} ${br?.keepUntil}`);
  check('the breach shows its assessment and its keep-until date', /No real risk of significant harm/.test(await text('[data-slot=privacy-breach]')) && /2028-11-18/.test(await text('[data-slot=breach-keep]')));
  const del = await api('POST', '/api/privacy', { action: 'delete-breach', id: br.id });
  check('the breach record cannot be deleted: PIPEDA keeps it 24 months', del.status === 409 && /24 months/.test(del.json?.error ?? ''), `${del.status} ${del.json?.error ?? ''}`.slice(0, 120));
  const rep = await api('POST', '/api/privacy', { action: 'commissioner-report', id: br.id });
  check('the Commissioner\'s report text has the Regulations\' items, and the privacy officer', /\(a\) What happened: A sales representative/.test(rep.json?.text ?? '') && /\(g\) Contact for questions: Jordan Leblanc/.test(rep.json?.text ?? ''));
  const tooLong = await api('POST', '/api/privacy', { action: 'settings', responseDays: 45 });
  check('more than 30 days to answer is refused under PIPEDA', tooLong.status === 400 && /30 days/.test(tooLong.json?.error ?? ''));
  await shot('s6-01-pipeda');

  // ── FINTRAC ──
  await go('/accountant/fintrac');
  await page.locator('[data-slot=fintrac-row]').first().waitFor();
  const row = await text('[data-slot=fintrac-row]');
  check('the franchisee\'s two cash receipts of 24 November add up to $11,000.00', /Ottawa/.test(row) && /\$11,000\.00/.test(row) && /2 receipts in the day/.test(row), row.slice(0, 160));
  check('its report is due by 9 December', /Due by/.test(row) && /Dec(ember)? 9|9 Dec/.test(row), row.slice(0, 200));
  check('not a reporting entity: the register is for information', /for information/.test(await text('[data-slot=fintrac-not-entity]')));
  await page.locator('[data-slot=fintrac-report]').first().click();
  await page.locator('[data-slot=fintrac-report-form] input[aria-label=Reference]').fill('E2E-LCTR-1');
  await page.locator('[data-slot=fintrac-report-save]').click();
  await page.locator('[data-slot=fintrac-row][data-reported="1"]').first().waitFor({ timeout: 20000 }).catch(() => {});
  const reported = (await api('GET', '/api/fintrac')).json.rows.find((r) => r.report?.reference === 'E2E-LCTR-1');
  check('a report recorded with its reference is kept five years', reported && reported.report.keepUntil.startsWith(String(Number(reported.report.reportedOn.slice(0, 4)) + 5)), JSON.stringify(reported?.report ?? {}));
  await shot('s6-02-fintrac');
  if (reported) {
    const off = await api('POST', '/api/fintrac', { action: 'delete', id: reported.report.id });
    check('a report recorded in error is taken off the same day', off.status === 200);
  }

  // ── The audit trail review ──
  await go('/accountant/audit-review');
  await page.locator('[data-slot=audit-review-summary]').waitFor();
  check('the review reads the trail in Toronto time', /America\/Toronto|America Toronto/.test(await text('[data-slot=audit-review-summary]')));
  const review = (await api('GET', '/api/audit-review?from=2026-11-01&to=2026-12-31')).json;
  check('it finds patterns in what really happened', review.summary.rows > 0 && Array.isArray(review.findings), `${review.summary.rows} entries, ${review.findings.length} findings`);
  await page.locator('[data-slot=audit-review-write]').click();
  await page.locator('[data-slot=audit-review-written]').waitFor({ timeout: 30000 });
  const by = await page.locator('[data-slot=audit-review-written]').getAttribute('data-by');
  const note = await text('[data-slot=audit-review-written]');
  check('with no AI model here, the review is written by the rules and says so', by === 'rules' && /Written by the rules: no AI model is set up/.test(note), `${by}: ${note.slice(-120)}`);
  await shot('s6-03-audit-review');

  // ── Marketplace ──
  const hub = masters.contacts.find((c) => /PartsHub/.test(c.displayName));
  check('PartsHub is a marketplace collecting the provincial tax', hub?.caMarketplaceCollects === 'provincial');
  const item = masters.items.find((i) => i.kind === 'goods' && (i.taxPref ?? 'taxable') === 'taxable' && !i.pstExempt);
  const draft = await api('POST', '/api/invoices', { branchId: branch.id, customerId: hub.id, date: '2026-12-02', dueDate: '2026-12-02', status: 'draft', lines: [{ itemId: item.id, qty: 1, ratePaise: 200_00 }] });
  check('an invoice to it charges the GST alone: $200.00 + $10.00', draft.status < 300 && draft.json?.totalPaise === 210_00, `${draft.status} ${JSON.stringify(draft.json).slice(0, 160)}`);
  const refused = await api('POST', '/api/invoices', { branchId: branch.id, customerId: hub.id, date: '2026-12-02', dueDate: '2026-12-02', status: 'draft', lines: [{ itemId: item.id, qty: 1, ratePaise: 200_00, gstRatePct: 12 }] });
  check('charging it the PST too is refused', refused.status === 400 && /at most 5%/.test(refused.json?.error ?? ''), `${refused.status} ${refused.json?.error ?? ''}`);
  if (draft.json?.id) await api('DELETE', `/api/invoices/${draft.json.id}?reason=${encodeURIComponent('E2E marketplace check')}`);
  await go(`/sales/customers/${hub.id}/edit`);
  await page.locator('[data-slot=customer-marketplace]').waitFor({ timeout: 20000 }).catch(() => {});
  check('the customer form shows what the marketplace collects', (await page.locator('[data-slot=customer-marketplace]').inputValue().catch(() => '')) === 'provincial');
  await shot('s6-04-marketplace');

  // ── EFT ──
  const brake = masters.contacts.find((c) => /Ontario Brake Supply/.test(c.displayName));
  await go(`/purchases/vendors/${brake.id}/edit`);
  await page.getByRole('tab', { name: /Bank/ }).or(page.getByRole('button', { name: /Bank Details/ })).first().click().catch(() => {});
  await page.locator('[data-slot=vendor-institution]').waitFor({ timeout: 20000 }).catch(() => {});
  check('a supplier\'s bank details are an institution and transit number', (await page.locator('[data-slot=vendor-institution]').inputValue().catch(() => '')) === '003' && (await page.locator('[data-slot=vendor-transit]').inputValue().catch(() => '')) === '01234');
  await go('/purchases/payment-batches');
  await page.locator('[data-slot=batch-bank-format]').first().waitFor();
  const formats = await page.locator('[data-slot=batch-format-select] option').allInnerTexts();
  check('a Canadian company is offered the CPA-005 file only', formats.length === 1 && /CPA-005/.test(formats[0]), formats.join(' | '));
  check('the batch pays by EFT, to account and routing numbers', /Account · Routing/i.test(await text('main')) && /EFT/.test(await text('main table')));
  await page.locator('[data-slot=batch-eft-test]').first().check();
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('[data-slot=batch-bank-file]').first().click()]);
  const file = readFileSync(await download.path(), 'latin1');
  const recs = file.split('\r\n').filter(Boolean);
  check('the test file: A, C and Z records of 1464 characters, marked TEST', recs.map((r) => r[0]).join('') === 'ACZ' && recs.every((r) => r.length === 1464) && recs[0].slice(20, 24) === 'TEST', `${download.suggestedFilename()} ${recs.map((r) => `${r[0]}${r.length}`).join(' ')}`);
  // One credit per supplier, as the batch pays: Lift Rentals' two bills are one transfer.
  check('two credits, $6,079.40 in all, in the trailer', recs[2]?.slice(46, 60) === '00000000607940' && recs[2]?.slice(60, 68) === '00000002', recs[2]?.slice(46, 68));
  check('each credit goes to its supplier\'s routing number, code 460', recs[1]?.slice(24, 27) === '460' && ['000301234', '000412345'].includes(recs[1]?.slice(43, 52)));
  await page.locator('[data-slot=batch-eft-settings]').first().click();
  await page.locator('[data-slot=eft-client]').waitFor();
  check('the EFT settings hold the bank\'s client number', (await page.locator('[data-slot=eft-client]').inputValue()) === '0004218765');
  await shot('s6-05-eft');
  await page.keyboard.press('Escape');
  const batches = (await api('GET', '/api/payment-batches')).json.batches;
  const pb = batches.find((b) => b.number === 'PB/2026/0001');
  const real1 = await api('POST', '/api/payment-batches', { action: 'bank-file', id: pb.id, format: 'cpa005' });
  const real2 = await api('POST', '/api/payment-batches', { action: 'bank-file', id: pb.id, format: 'cpa005' });
  check('the real file takes the next file number, and keeps it', real1.json?.fileNumber && real1.json.fileNumber === real2.json?.fileNumber && real1.json.text.slice(20, 24) === String(real1.json.fileNumber).padStart(4, '0'), `${real1.json?.fileNumber}/${real2.json?.fileNumber}`);

  // ── Single sign-on ──
  const save = await api('POST', '/api/sso', { action: 'save', issuer: IDP, clientId: 'e2e-client', clientSecret: 'e2e-secret', domains: ['example.com'], enabled: true, enforce: false });
  ssoOn = save.status === 200;
  check('single sign-on set up through the provider on 127.0.0.1', ssoOn && save.json?.config?.hasSecret === true, `${save.status} ${JSON.stringify(save.json).slice(0, 120)}`);
  const test = await api('POST', '/api/sso', { action: 'test', issuer: IDP });
  check('testing the provider reaches its discovery document', test.json?.ok === true, test.json?.message);
  await go('/settings?tab=sign-ins');
  await page.locator('[data-slot=sso-panel]').waitFor();
  check('the Sign-ins tab shows single sign-on with its redirect address', /api\/auth\/sso\/callback/.test(await text('[data-slot=sso-redirect]')) && /On/.test(await text('[data-slot=sso-status]')));
  await shot('s6-06-sso-settings');
  const out = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p2 = await out.newPage();
  await go('/login', p2);
  await p2.locator('#email').fill(EMAIL);
  await p2.locator('[data-slot=login-sso]').click();
  await p2.waitForURL(/\/(dashboard)?$|\/dashboard/, { timeout: 60000 }).catch(() => {});
  await idle(800, p2);
  const who = await api('GET', '/api/auth/me', null, p2);
  check('signed in through the provider, with no password', who.status === 200 && JSON.stringify(who.json).includes(EMAIL), `${who.status} ${p2.url()}`);
  await shot('s6-07-sso-signed-in', p2);
  await api('POST', '/api/auth/logout', {}, p2);
  await go('/login', p2);
  await p2.locator('#email').fill('someone@no-sso.example');
  await p2.locator('[data-slot=login-sso]').click();
  await p2.locator('[data-slot=login-error]').waitFor({ timeout: 30000 }).catch(() => {});
  check('an email no provider signs in comes back with a message', /not set up for no-sso\.example/.test(await p2.locator('[data-slot=login-error]').innerText().catch(() => '')));
  await api('POST', '/api/sso', { action: 'save', issuer: IDP, clientId: 'e2e-client', domains: ['example.com'], enabled: true, enforce: true });
  const admin = await api('POST', '/api/auth/login', { email: EMAIL, password: PASSWORD }, p2);
  check('with single sign-on required, an admin can still use a password', admin.status === 200, String(admin.status));
  await out.close();
  const removed = await api('POST', '/api/sso', { action: 'delete' });
  ssoOn = !(removed.status === 200 && removed.json?.config === null);
  check('single sign-on removed again', !ssoOn);

  // ── The menu ── (its Accountant group opens on one of its own screens)
  await go('/accountant/audit-review');
  const nav = await text('aside');
  check('the Accountant menu has Audit Trail Review and FINTRAC Cash Reports', /Audit Trail Review/.test(nav) && /FINTRAC Cash Reports/.test(nav));

  check('no page errors', errors.length === 0, errors.slice(0, 4).join(' | '));
} catch (e) {
  check('ran to the end', false, String(e?.message ?? e).slice(0, 300));
  await shot('s6-error').catch(() => {});
} finally {
  if (ssoOn) await api('POST', '/api/sso', { action: 'delete' }).catch(() => {});
  console.log(`\n${pass} passed, ${fail} failed`);
  await browser.close();
  idp.close();
  process.exit(fail ? 1 : 0);
}
