// Who can see whose data (the client's question of 2026-11-30, and its answer):
//
//   1. Between companies: nothing. Company B's admin cannot open, list, find,
//      change or delete company A's invoices, customers or files, nor switch
//      into company A, even with A's record numbers in hand.
//   2. Inside one company: the admin sees every record; a user who is not an
//      admin sees only what they created (their invoices, their uploaded
//      files); another person's record answers "not found"; the company-wide
//      reports are refused to them; the admin's "Sees all records" switch
//      (Settings → Users) opens everything to them, and turning it off closes
//      it again.
//
//   FRESH=1 BASE=http://localhost:5022 node scripts/e2e/data-isolation.mjs
// Always signs up its own two companies (FRESH or not): it never touches the demo book.

import { start, BASE, PASSWORD, today, signInOn } from './_sr7-common.mjs';

const t = await start('iso');
const { page, check, shot, go, api, expect4xx, finish } = t;
// The refusals below are the point of the test: the browser logs them, and they are expected.
for (const p of ['/api/invoices/', '/api/files/', '/api/contacts/', '/api/companies', '/api/reports', '/api/gst', '/api/banking', '/api/audit', '/api/payroll', '/api/dashboard']) expect4xx(p);

const tag = Date.now().toString(36);

async function signUpOn(p, business, person) {
  const email = `iso-${tag}-${Math.floor(Math.random() * 1e5)}@example.test`;
  await p.goto(`${BASE}/register`, { waitUntil: 'domcontentloaded', timeout: 180000 });
  await p.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
  await p.locator('#businessName').fill(business);
  // Sign-up starts as a Canadian company in this edition: these tests are India's.
  await p.locator('[data-slot="register-country-IN"]').check();
  await p.locator('[data-slot="combobox-trigger"]').first().click();
  await p.getByPlaceholder('Search states').fill('Tamil');
  await p.getByRole('option', { name: /Tamil Nadu/ }).click();
  await p.locator('#name').fill(person);
  await p.locator('#email').fill(email);
  await p.locator('#password').fill(PASSWORD);
  await p.getByRole('button', { name: /Create my books/ }).click();
  await p.waitForURL('**/dashboard', { timeout: 180000 });
  return email;
}
const apiOn = (p) => (method, url, body) => p.evaluate(async ([m, u, b]) => {
  const r = await fetch(u, { method: m, credentials: 'include', headers: { 'Content-Type': 'application/json', 'X-Change-Reason': encodeURIComponent('Isolation test') }, body: b ? JSON.stringify(b) : undefined });
  let j = null; try { j = await r.json(); } catch { /* none */ }
  return { status: r.status, body: j };
}, [method, url, body]);
const uploadOn = (p) => (targetType, targetId, name) => p.evaluate(async ([tt, ti, n]) => {
  const f = new FormData();
  f.append('targetType', tt); f.append('targetId', String(ti));
  f.append('file', new File([`isolation test file ${n}`], n, { type: 'text/plain' }));
  const r = await fetch('/api/files', { method: 'POST', body: f, credentials: 'include', headers: { 'X-Change-Reason': 'Isolation test' } });
  let j = null; try { j = await r.json(); } catch { /* none */ }
  return { status: r.status, body: j };
}, [targetType, targetId, name]);
const contains = (body, text) => JSON.stringify(body ?? {}).includes(text);

try {
  // ── Company A: an admin, a customer, an invoice and a file ──────────────
  await signUpOn(page, `Isolation Alpha ${tag}`, 'Alpha Admin');
  const branchId = String(((await api('GET', '/api/settings')).body?.branches ?? [])[0]?.id ?? '');
  const custA = (await api('POST', '/api/contacts', { kind: 'customer', displayName: `Alpha Secret Buyer ${tag}`, gstTreatment: 'unregistered', stateCode: '33' })).body;
  const invA = (await api('POST', '/api/invoices', { branchId, customerId: String(custA.id), date: today(), dueDate: today(), status: 'approved', lines: [{ description: 'Alpha work', qty: 1, ratePaise: 123_400, gstRatePct: 0 }] })).body;
  const fileA = (await uploadOn(page)('invoice', invA.id, `alpha-secret-${tag}.txt`)).body?.attachment;
  check('set-up: company A has a customer, an invoice and an uploaded file', !!custA?.id && !!invA?.id && !!fileA?.id, `${invA?.number} file ${fileA?.id}`);
  const orgA = (await api('GET', '/api/companies')).body?.current;

  // ── Company B, signed up by someone else, in their own browser ──────────
  const bctx = await t.browser.newContext({ viewport: { width: 1500, height: 950 }, extraHTTPHeaders: { 'X-Forwarded-For': '10.77.0.2' } });
  const bpage = await bctx.newPage();
  bpage.setDefaultTimeout(60000);
  await signUpOn(bpage, `Isolation Beta ${tag}`, 'Beta Admin');
  const b = apiOn(bpage);
  check('company B is a different company', (await b('GET', '/api/companies')).body?.current !== orgA);

  const bInv = await b('GET', `/api/invoices/${invA.id}`);
  check("B cannot open A's invoice by its number (not found)", bInv.status === 404, String(bInv.status));
  const bList = await b('GET', '/api/invoices?limit=200');
  check("B's invoice list has nothing of A's", bList.status === 200 && !contains(bList.body, invA.number) && !contains(bList.body, `Alpha Secret Buyer ${tag}`));
  const bCust = await b('GET', `/api/contacts/${custA.id}`);
  check("B cannot open A's customer", bCust.status === 404, String(bCust.status));
  const bFile = await b('GET', `/api/files/${fileA.id}`);
  check("B cannot download A's file", bFile.status === 404, String(bFile.status));
  const bFiles = await b('GET', `/api/files?targetType=invoice&targetId=${invA.id}`);
  check("B cannot list the files on A's invoice", !contains(bFiles.body, `alpha-secret-${tag}`), String(bFiles.status));
  const bSearch = await b('GET', `/api/search?q=${encodeURIComponent(`Alpha Secret Buyer ${tag}`)}`);
  check("B's search finds nothing of A's", !contains(bSearch.body, invA.number) && !contains(bSearch.body, `Alpha Secret Buyer ${tag}`), String(bSearch.status));
  const bEdit = await b('PUT', `/api/invoices/${invA.id}`, { branchId, customerId: String(custA.id), date: today(), dueDate: today(), lines: [{ description: 'Changed by B', qty: 1, ratePaise: 1, gstRatePct: 0 }] });
  const bDel = await b('DELETE', `/api/invoices/${invA.id}?reason=${encodeURIComponent('Isolation test')}`);
  check("B cannot change or delete A's invoice", bEdit.status >= 400 && bDel.status >= 400, `${bEdit.status} / ${bDel.status}`);
  const stillA = await api('GET', `/api/invoices/${invA.id}`);
  check("…and A's invoice is untouched", stillA.status === 200 && stillA.body?.totalPaise === 123_400, String(stillA.body?.totalPaise));
  const bSwitch = await b('POST', '/api/companies', { action: 'switch', orgId: Number(orgA) });
  check('B cannot switch into company A', bSwitch.status === 403, String(bSwitch.status));
  await bctx.close();

  // ── Inside company A: a salesperson who sees only their own records ─────
  const salesEmail = `iso-sales-${tag}@example.test`;
  const salesPassword = 'Sales@2026Okay';
  const made = (await api('POST', '/api/settings/users', { action: 'add', name: `Siva Sales ${tag}`, email: salesEmail, role: 'sales' })).body; // no home branch, as Settings → Users' "Primary" saves it
  const c0 = await t.browser.newContext({ extraHTTPHeaders: { 'X-Forwarded-For': '10.77.0.3' } });
  await c0.request.post(`${BASE}/api/auth/login`, { data: { email: salesEmail, password: made.temporaryPassword } });
  const changed = await c0.request.post(`${BASE}/api/auth/password`, { data: { current: made.temporaryPassword, next: salesPassword } });
  await c0.close();
  check('set-up: a salesperson (not an admin, not ticked "Sees all records") is added', changed.status() === 200, String(changed.status()));
  const sctx = await t.browser.newContext({ viewport: { width: 1500, height: 950 }, extraHTTPHeaders: { 'X-Forwarded-For': '10.77.0.4' } });
  const spage = await sctx.newPage();
  spage.setDefaultTimeout(60000);
  await signInOn(spage, salesEmail, salesPassword);
  const s = apiOn(spage);

  const me = (await s('GET', '/api/auth/me')).body;
  check('the salesperson is told they see only their own records', me?.user?.seesAll === false, JSON.stringify(me?.user?.seesAll));
  const invS = (await s('POST', '/api/invoices', { branchId, customerId: String(custA.id), date: today(), dueDate: today(), status: 'approved', lines: [{ description: 'Siva work', qty: 1, ratePaise: 55_500, gstRatePct: 0 }] })).body;
  const fileS = (await uploadOn(spage)('invoice', invS?.id, `siva-own-${tag}.txt`)).body?.attachment;
  check('the salesperson raises their own invoice (shared customer) and attaches a file', !!invS?.id && !!fileS?.id, `${invS?.number}`);

  const sList = await s('GET', '/api/invoices?limit=200');
  check("the salesperson's invoice list has their own invoice", contains(sList.body, invS.number));
  check("…and not the admin's", !contains(sList.body, invA.number), invA.number);
  const sOpen = await s('GET', `/api/invoices/${invA.id}`);
  check("the admin's invoice is 'not found' for the salesperson", sOpen.status === 404, String(sOpen.status));
  const sFile = await s('GET', `/api/files/${fileA.id}`);
  check("the admin's uploaded file is 'not found' for the salesperson", sFile.status === 404, String(sFile.status));
  const sOwnFile = await s('GET', `/api/files/${fileS.id}`);
  check('their own uploaded file opens', sOwnFile.status === 200, String(sOwnFile.status));
  const sSearch = await s('GET', `/api/search?q=${encodeURIComponent(invA.number)}`);
  check("search does not find the admin's invoice for them", !contains(sSearch.body, invA.number), String(sSearch.status));
  const sCust = await s('GET', `/api/contacts/${custA.id}`);
  check('customers stay shared: the salesperson opens the customer', sCust.status === 200, String(sCust.status));
  check("…but the customer's page lists only the salesperson's own invoices", !contains(sCust.body, invA.number), invA.number);

  for (const [label, url] of [
    ['the balance sheet', `/api/reports?report=balance-sheet&to=${today()}`],
    ['the profit and loss', `/api/reports?report=profit-and-loss&from=${today().slice(0, 8)}01&to=${today()}`],
    ['the general ledger', `/api/reports?report=general-ledger&to=${today()}`],
    ['GSTR-1', `/api/gst/returns?view=gstr1-report&period=${today().slice(0, 7)}`],
    ['the audit trail', '/api/audit'],
  ]) {
    const r = await s('GET', url);
    // Refused either way: by the own-records rule (company_wide), or already by the role (a salesperson has no GST or audit rights).
    check(`${label} is refused to the salesperson`, r.status === 403 && ['company_wide', 'forbidden'].includes(r.body?.code), `${r.status} ${r.body?.code ?? ''}`);
  }
  await spage.goto(`${BASE}/reports/balance-sheet`, { waitUntil: 'domcontentloaded' });
  await spage.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
  await spage.waitForTimeout(1500);
  check('the balance sheet screen tells the salesperson why, in plain words', /opens only for an admin|see all records/i.test(await spage.locator('main').innerText()));
  await spage.screenshot({ path: `${process.env.SHOTS ?? '.'}/iso-sales-balance-sheet-refused.png`, fullPage: true });
  await spage.goto(`${BASE}/sales/invoices`, { waitUntil: 'domcontentloaded' });
  await spage.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
  await spage.waitForTimeout(1500);
  const sScreen = await spage.locator('main').innerText();
  check("the salesperson's invoice screen shows their invoice and not the admin's", sScreen.includes(invS.number) && !sScreen.includes(invA.number));
  await spage.screenshot({ path: `${process.env.SHOTS ?? '.'}/iso-sales-own-invoices.png`, fullPage: true });

  // ── The admin sees everything, and can open it all to the salesperson ───
  const aList = await api('GET', '/api/invoices?limit=200');
  check('the admin sees both invoices', contains(aList.body, invA.number) && contains(aList.body, invS.number));
  const aFile = await api('GET', `/api/files/${fileS.id}`);
  check("the admin opens the salesperson's file", aFile.status === 200, String(aFile.status));
  await go('/settings?tab=users');
  await page.locator('[data-slot="users-own-records-note"]').waitFor({ timeout: 60000 }).catch(() => {});
  await shot('users-sees-all');
  const tick = await api('POST', '/api/settings/users', { action: 'update', id: made.id, seesAll: true });
  check('the admin turns on "Sees all records" for the salesperson', tick.status === 200, String(tick.status));
  const sAll = await s('GET', '/api/invoices?limit=200');
  check('…who now sees both invoices', contains(sAll.body, invA.number) && contains(sAll.body, invS.number));
  const sBs = await s('GET', `/api/reports?report=balance-sheet&to=${today()}`);
  check('…and the balance sheet opens for them', sBs.status === 200, String(sBs.status));
  await api('POST', '/api/settings/users', { action: 'update', id: made.id, seesAll: false });
  const sBack = await s('GET', `/api/invoices/${invA.id}`);
  check('turned off again: the admin\'s invoice is "not found" once more', sBack.status === 404, String(sBack.status));
  const trail = (await api('GET', '/api/audit?targetType=user&limit=20')).body;
  check('the audit trail keeps who turned "Sees all records" on and off', contains(trail, 'seesAllRecords') || contains(trail, 'sees all'), '');
  await sctx.close();
} catch (e) {
  check('the run finished without an error', false, e instanceof Error ? e.message.split('\n')[0] : String(e));
  await shot('failure').catch(() => {});
}
await finish();
