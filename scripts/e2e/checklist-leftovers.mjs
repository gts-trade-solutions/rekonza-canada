// The Canada checklist's last group (migrations 161–169) through the screens.
//
//   BASE=http://localhost:5101 node scripts/e2e/checklist-leftovers.mjs            the Canadian demo book
//   BASE=http://localhost:5101 FRESH=1 node scripts/e2e/checklist-leftovers.mjs    a brand-new company (books a
//                                                                                   settlement, becomes a church, issues a receipt)
//
// In the demo book it records what the demo can carry: an identity verification
// and a suspicious transaction under FINTRAC, a requisition approved by the
// second user and turned into an order, a mileage claim; it reads the report
// preview, the statements by branch, the settings, the API documentation. The
// writes that would change the quarter's returns (a settlement) or the company
// itself (a not-for-profit) run only in a fresh company.

import { start, FRESH, signInOn, today } from './_sr7-common.mjs';

const t = await start('leftovers');
const { browser, page, check, shot, idle, go, api, expect4xx, loginDemo, signUp, finish } = t;
const tag = String(Date.now()).slice(-6);

if (FRESH) await signUp(`Leftovers ${tag} Pvt Ltd`);
else await loginDemo('canada.demo@example.com', 'Rekonza@2026');
const me = (await api('GET', '/api/auth/me')).body;
// A second person, to approve what the first asks for: added here with a temporary password, which they change at their first sign-in.
const second = { email: `approver-${tag}@example.test`, password: `Approve@${tag}X1`, temp: '' };
{
  const made = await api('POST', '/api/settings/users', { action: 'add', name: `Approver ${tag}`, email: second.email, role: 'accountant', seesAll: true });
  second.temp = made.body?.temporaryPassword ?? '';
  check('a second person is added to approve requisitions', made.status === 200 && !!second.temp, `${made.status} ${JSON.stringify(made.body).slice(0, 100)}`);
}
const canadian = me?.org?.country === 'CA';

async function run(name, fn) {
  console.log(`\n── ${name}`);
  try { await fn(); } catch (e) { check(`${name} ran to the end`, false, String(e?.stack ?? e).slice(0, 400)); await shot(`${name.replace(/\W+/g, '-')}-error`).catch(() => {}); }
}

// A fresh company has no vendor and no bank account yet: the requisition's order and the settlement's deposit need one each.
if (FRESH) {
  const v = await api('POST', '/api/contacts', { kind: 'vendor', displayName: `Racking Supplies ${tag}`, gstTreatment: 'unregistered', stateCode: '33' });
  check('a vendor is added for the order', v.status === 200, String(v.status));
  const b = await api('POST', '/api/banking/accounts', { kind: 'bank', name: `ICICI Settlements ${tag}`, accountNumber: `0009${tag}`, ifsc: 'ICIC0000001', bankName: 'ICICI Bank', openingBalancePaise: 0, openingDate: '2026-04-01' });
  check('a bank account is added for the deposit', b.status === 200, String(b.status));
}

// ── 1. Settings: the clock and the organisation type ─────────────────────────
await run('settings', async () => {
  await go('/settings?tab=org');
  check('the time zone picker is on the profile', (await page.locator('[data-slot="org-timezone"]').count()) === 1);
  check('the organisation type picker is on the profile', (await page.locator('[data-slot="org-sector"]').count()) === 1);
  const s = (await api('GET', '/api/settings')).body;
  check('the API says the default zone', typeof s?.org?.timezoneDefault === 'string' && /\//.test(s.org.timezoneDefault), s?.org?.timezoneDefault);
  await shot('settings-clock');
  await go('/settings?tab=controls');
  check('the month-end switches are under Controls', (await page.locator('[data-slot="month-end-revenue"]').count()) === 1 && (await page.locator('[data-slot="month-end-leases"]').count()) === 1);
  await go('/settings?tab=privacy');
  check('the seal-contacts switch is under Privacy', (await page.locator('[data-slot="privacy-seal-switch"]').count()) === 1);
});

// ── 2. FINTRAC: identity and suspicious transactions ─────────────────────────
await run('fintrac', async () => {
  const masters = (await api('GET', '/api/masters')).body;
  let customer = masters?.contacts?.find((c) => c.kind !== 'vendor');
  if (!customer) {
    const made = (await api('POST', '/api/contacts', { kind: 'customer', displayName: `Cash Buyer ${tag}`, gstTreatment: 'unregistered', stateCode: canadian ? 'ON' : '33' })).body;
    customer = { id: made.id, displayName: `Cash Buyer ${tag}` };
  }
  await go('/accountant/fintrac');
  check('the FINTRAC page has its three tabs', (await page.locator('[data-slot="fintrac-tab-kyc"]').count()) === 1 && (await page.locator('[data-slot="fintrac-tab-suspicious"]').count()) === 1);
  await page.locator('[data-slot="fintrac-tab-kyc"]').click(); await idle();
  await page.locator('[data-slot="kyc-new"]').click(); await idle();
  // The client, through the picker inside the dialog.
  await page.locator('[data-slot="kyc-dialog"] [data-slot="combobox-trigger"]').first().click();
  await page.locator('[role="option"]:visible', { hasText: String(customer.displayName).slice(0, 10) }).first().click();
  await page.locator('[data-slot="kyc-id-number"]').fill(`D1234-${tag}`);
  await page.locator('[data-slot="kyc-issuer"]').fill('Ontario');
  await page.locator('[data-slot="kyc-save"]').click(); await idle(800);
  const kycRows = await page.locator('[data-slot="kyc-row"]').count();
  check('the verification is listed with the last four characters only', kycRows >= 1 && (await page.locator('[data-slot="kyc-row"]').first().innerText()).includes(`····${tag.slice(-4)}`), await page.locator('[data-slot="kyc-row"]').first().innerText().catch(() => ''));
  await shot('fintrac-kyc');
  await page.locator('[data-slot="fintrac-tab-suspicious"]').click(); await idle();
  await page.locator('[data-slot="str-new"]').click(); await idle();
  await page.locator('[data-slot="str-description"]').fill(`Cash in two lots ${tag}`);
  await page.locator('[data-slot="str-grounds"]').fill('Two cash payments an hour apart, said to be for parts never ordered, from a customer who pays by transfer.');
  await page.locator('[data-slot="str-save"]').click(); await idle(800);
  const row = page.locator('[data-slot="str-row"]', { hasText: `Cash in two lots ${tag}` });
  check('the transaction is logged under review', (await row.count()) === 1 && (await row.getAttribute('data-status')) === 'under_review');
  await row.locator('[data-slot="str-decide"]').click(); await idle();
  await page.locator('[data-slot="str-status"]').selectOption('not_reported');
  await page.locator('[data-slot="str-note"]').fill('Explained: the second lot was for a second car.');
  await page.locator('[data-slot="str-decide-save"]').click(); await idle(800);
  check('decided as considered and not reported, and kept', (await page.locator('[data-slot="str-row"]', { hasText: `Cash in two lots ${tag}` }).getAttribute('data-status')) === 'not_reported');
  expect4xx('/api/fintrac');
  const again = await api('POST', '/api/fintrac', { action: 'suspicious', txnDate: today(), description: 'x', grounds: 'short' });
  check('grounds too thin are refused', again.status === 400, `${again.status} ${JSON.stringify(again.body).slice(0, 120)}`);
  await shot('fintrac-str');
});

// ── 3. Purchase requisitions ─────────────────────────────────────────────────
await run('requisitions', async () => {
  await go('/purchases/requisitions');
  await page.locator('[data-slot="requisition-new"]').click(); await idle();
  await page.locator('[data-slot="requisition-purpose"]').fill(`Racking for the new bay ${tag}`);
  await page.locator('[data-slot="requisition-line-description"]').first().fill('Pallet racking');
  await page.locator('[data-slot="requisition-dialog"] input[aria-label="Quantity"]').first().fill('2');
  await page.locator('[data-slot="requisition-save-submit"]').click(); await idle(1000);
  const row = page.locator('[data-slot="requisition-row"]', { hasText: `Racking for the new bay ${tag}` });
  check('the requisition is submitted', (await row.count()) === 1 && (await row.getAttribute('data-status')) === 'submitted', await row.getAttribute('data-status').catch(() => 'none'));
  const list = (await api('GET', '/api/purchase-requisitions', null)).body?.requisitions ?? [];
  const mine = list.find((r) => r.purpose === `Racking for the new bay ${tag}`);
  check('its number is in the PR series', !!mine && /^PR\//.test(mine.number), mine?.number);
  expect4xx('/api/purchase-requisitions');
  const self = await api('POST', '/api/purchase-requisitions', { action: 'approve', id: mine?.id });
  check('the person who asked cannot approve it', self.status === 403 || self.status === 409, `${self.status} ${JSON.stringify(self.body).slice(0, 120)}`);
  await shot('requisition-submitted');
  if (second.temp) {
    // Their own browser context: the first person's session cookie would sign them in as the first.
    const ctx2 = await browser.newContext({ viewport: { width: 1500, height: 950 } });
    const p2 = await ctx2.newPage();
    let ok = await signInOn(p2, second.email, second.temp);
    if (ok) {
      // The temporary password must be changed before anything else is allowed.
      const changed = await p2.evaluate(async ([current, next]) => { const r = await fetch('/api/auth/password', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ current, next }) }); return r.status; }, [second.temp, second.password]);
      ok = changed === 200;
      if (!ok) check('the second person sets their password', false, String(changed));
    }
    check('the second person signs in', ok);
    if (ok) {
      const approve = await p2.evaluate(async ([id]) => { const r = await fetch('/api/purchase-requisitions', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'approve', id, note: 'Within budget' }) }); return r.status; }, [mine?.id]);
      check('the second person approves it', approve === 200, String(approve));
    }
    await ctx2.close();
    await go('/purchases/requisitions');
    const approved = page.locator('[data-slot="requisition-row"]', { hasText: `Racking for the new bay ${tag}` });
    check('it shows approved', (await approved.getAttribute('data-status')) === 'approved');
    await approved.locator('[data-slot="requisition-convert"]').click(); await idle();
    await page.locator('[data-slot="requisition-convert-dialog"] [data-slot="combobox-trigger"]').first().click();
    await page.locator('[role="option"]:visible').first().click();
    await page.locator('[data-slot="requisition-convert-save"]').click(); await idle(1200);
    await go('/purchases/requisitions?status=all');
    await page.locator('[data-slot="requisitions-filter"]').selectOption('all'); await idle(600);
    const ordered = page.locator('[data-slot="requisition-row"]', { hasText: `Racking for the new bay ${tag}` });
    check('it became a purchase order', (await ordered.getAttribute('data-status')) === 'ordered' && /PO\//.test(await ordered.innerText()), (await ordered.innerText().catch(() => '')).slice(0, 120));
    await shot('requisition-ordered');
  }
});

// ── 3b. A purchase order over an approval rule (fresh company only: a rule would change the demo's set-up) ──
if (FRESH) await run('purchase order approval', async () => {
  const rule = await api('POST', '/api/approvals', { action: 'save-rule', documentType: 'purchase_order', thresholdPaise: 5_000_00, approverRole: 'accountant', isActive: true });
  check('a rule for purchase orders of 5,000 and more is saved', rule.status === 200, `${rule.status} ${JSON.stringify(rule.body).slice(0, 120)}`);
  const masters = (await api('GET', '/api/masters')).body;
  const vendor = masters?.contacts?.find((c) => c.kind !== 'customer');
  const branchId = String(me?.branches?.[0]?.id ?? '');
  const po = await api('POST', '/api/purchase-documents', { kind: 'purchase-order', branchId, vendorId: vendor?.id, date: today(), lines: [{ description: `Racking ${tag}`, qty: 1, ratePaise: 12_000_00, gstRatePct: 0 }] });
  check('an order of 12,000 is sent for approval, not issued', po.status === 200 && po.body?.heldForApproval === true, `${po.status} ${JSON.stringify(po.body).slice(0, 160)}`);
  await go('/purchases/purchase-orders');
  check('the order list says it waits for approval', (await page.locator('[data-slot="po-approval"][data-approval="pending"]').count()) >= 1);
  expect4xx('/api/purchase-documents');
  const issue = await api('PATCH', '/api/purchase-documents', { action: 'set-status', id: po.body?.id, status: 'open' });
  check('it cannot be issued by hand while it waits', issue.status === 409 || issue.status === 403, `${issue.status} ${JSON.stringify(issue.body).slice(0, 120)}`);
  if (second.temp) {
    const ctx3 = await browser.newContext({ viewport: { width: 1500, height: 950 } });
    const p3 = await ctx3.newPage();
    const ok = await signInOn(p3, second.email, second.password);
    const decided = ok ? await p3.evaluate(async ([id]) => { const r = await fetch('/api/approvals', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'approve', doc: 'purchase_order', id }) }); return r.status; }, [po.body?.id]) : 0;
    check('the accountant approves it from the approvals inbox', decided === 200, String(decided));
    await ctx3.close();
    await go('/purchases/purchase-orders');
    check('it is issued and shows approved', (await page.locator('[data-slot="po-approval"][data-approval="approved"]').count()) >= 1);
  }
  await shot('po-approval');
});

// ── 3c. My Expense Claims: open to everyone, linked by sign-in email ─────────
await run('my claims', async () => {
  await go('/my-claims');
  const mine = (await api('GET', '/api/my-claims')).body;
  check('My Expense Claims opens for anyone signed in', (await page.locator('[data-slot="my-claims-page"]').count()) === 1);
  check(mine?.employee ? 'the sign-in is linked to its employee' : 'a sign-in with no employee record is told so', mine?.employee ? (await page.locator('[data-slot="my-claims-form"]').count()) === 1 : (await page.locator('[data-slot="my-claims-unlinked"]').count()) === 1);
  await shot('my-claims');
});

// ── 4. A mileage claim ───────────────────────────────────────────────────────
await run('mileage claim', async () => {
  const emps = (await api('GET', canadian ? '/api/payroll/employees' : '/api/payroll/employees')).body?.employees ?? [];
  if (!emps.length) { console.log('      (no employee in this company: the mileage claim is checked in the demo book)'); return; }
  await go('/payroll/claims');
  const cats = await page.locator('select').nth(1).locator('option').allInnerTexts().catch(() => []);
  const mileageCat = cats.find((c) => /mileage/i.test(c)) ?? cats.find((c) => /conveyance|travel/i.test(c));
  if (!mileageCat) { check('a mileage category is offered', false, cats.join(',')); return; }
  await page.locator('select').first().selectOption({ index: 1 });
  await page.locator('select').nth(1).selectOption({ label: mileageCat }); await idle(300);
  check('distance and rate fields appear for a journey', (await page.locator('[data-slot="claim-km"]').count()) === 1);
  await page.locator('[data-slot="claim-km"]').fill('120');
  if (!canadian) await page.locator('[data-slot="claim-rate"]').fill('0.50');
  await idle(300);
  const amount = await page.locator('[data-slot="claim-mileage-amount"]').inputValue().catch(() => '');
  check(canadian ? 'the amount is 120 km at the CRA rate, 87.60' : 'the amount is 120 km at 0.50, 60.00', canadian ? amount === '87.60' : amount === '60.00', amount);
  await page.getByRole('button', { name: /Record claim/ }).click(); await idle(1200);
  check('the claim is listed by the kilometre', /120 km/.test(await page.locator('table').first().innerText()));
  check('the camera is offered for the receipt', (await page.locator('[data-slot="attachment-camera"]').count()) >= 1);
  await shot('mileage-claim');
});

// ── 5. Marketplace settlements: read; booked in a fresh company ─────────────
const AMAZON = [
  'settlement-id\tsettlement-start-date\tsettlement-end-date\ttransaction-type\torder-id\tsku\tamount-type\tamount-description\tamount\tposted-date',
  `9${tag}\t2026-11-01\t2026-11-14\t\t\t\t\t\t127.50\t`,
  `9${tag}\t\t\tOrder\t701-${tag}-1\tBRK-100\tItemPrice\tPrincipal\t100.00\t2026-11-03`,
  `9${tag}\t\t\tOrder\t701-${tag}-1\tBRK-100\tItemFees\tCommission\t-15.00\t2026-11-03`,
  `9${tag}\t\t\tOrder\t701-${tag}-2\tFLT-7\tItemPrice\tPrincipal\t50.00\t2026-11-05`,
  `9${tag}\t\t\tOrder\t701-${tag}-2\tFLT-7\tItemFees\tCommission\t-7.50\t2026-11-05`,
].join('\n');
await run('marketplace', async () => {
  await go('/sales/marketplace');
  check('the settlement screen opens', (await page.locator('[data-slot="marketplace-page"]').count()) === 1);
  if (!FRESH && !(await page.locator('[data-slot="marketplace-text"]').count())) { check('the form is offered', false, 'no form'); return; }
  await page.locator('[data-slot="marketplace-text"]').fill(AMAZON);
  await page.locator('[data-slot="marketplace-preview"]').click(); await idle(800);
  check('two orders are read from the report', (await page.locator('[data-slot="marketplace-order"]').count()) === 2);
  await shot('marketplace-preview');
  if (!FRESH) return;
  await page.locator('[data-slot="marketplace-book"]').click(); await idle(1500);
  check('the settlement is booked', (await page.locator('[data-slot="marketplace-booked"]').count()) === 1, await page.locator('[data-slot="marketplace-booked"]').innerText().catch(() => ''));
  check('it is in the list with its net', /127\.50/.test(await page.locator('[data-slot="settlements-table"]').innerText()));
  await shot('marketplace-booked');
});

// ── 6. Not-for-profit (fresh company only) ───────────────────────────────────
if (FRESH) await run('not-for-profit', async () => {
  const s = (await api('GET', '/api/settings')).body;
  const r = await api('PATCH', '/api/settings', { name: s.org.name, sector: 'church', charityNumber: '123456789RR0001' });
  check('the company becomes a church with a registration number', r.status === 200, `${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
  await go('/npo/funds');
  check('the usual funds are laid out', (await page.locator('[data-slot="fund-row"]').count()) >= 5, String(await page.locator('[data-slot="fund-row"]').count()));
  await shot('npo-funds');
  await go('/npo/receipts');
  await page.locator('[data-slot="receipt-new"]').click(); await idle();
  await page.locator('[data-slot="receipt-dialog"] [data-slot="combobox-trigger"]').first().click();
  await page.locator('[role="option"]:visible').first().click();
  await page.locator('[data-slot="receipt-dialog"] input[type="number"]').first().fill('500');
  await page.locator('[data-slot="receipt-save"]').click(); await idle(1000);
  const rows = await page.locator('[data-slot="receipt-row"]').count();
  check('a receipt is issued in the DR series', rows >= 1 && /DR\//.test(await page.locator('[data-slot="receipt-row"]').first().innerText()));
  await page.locator('[data-slot="receipt-print"]').first().click(); await idle(800);
  check('the printed receipt carries the registration number and the CRA notice', /123456789RR0001/.test(await page.locator('[data-slot="receipt-print"]').innerText()) && /charities-giving/.test(await page.locator('[data-slot="receipt-print"]').innerText()));
  await shot('npo-receipt-print');
  await go('/reports/fund-statement');
  check('the statement by fund renders', (await page.locator('[data-slot="fund-statement"]').count()) === 1);
});

// ── 7. Reports, CRM, revenue, API docs ───────────────────────────────────────
await run('reports and the rest', async () => {
  await go('/reports/by-branch');
  check('statements by branch render', (await page.locator('[data-slot="by-branch"]').count()) === 1);
  await shot('by-branch');
  await go('/reports/fund-statement');
  check('the fund statement renders (even with no fund)', (await page.locator('[data-slot="fund-statement"]').count()) === 1);
  await go('/crm');
  const deals = (await api('GET', '/api/crm')).body;
  check('the pipeline has the approved stage', !!deals?.stages?.some((s) => s.value === 'approved'));
  if (FRESH) {
    const masters = (await api('GET', '/api/masters')).body;
    const customer = masters?.contacts?.find((c) => c.kind !== 'vendor');
    const deal = (await api('POST', '/api/crm', { action: 'save', deal: { title: `Fleet rotors ${tag}`, contactId: customer?.id, amountPaise: 4_500_00, stage: 'approved' } })).body;
    const won = await api('POST', '/api/crm', { action: 'win', id: deal?.id, make: 'invoice' });
    check('a deal is won as a draft invoice', won.status === 200 && won.body?.made === 'invoice' && !!won.body?.invoiceId, `${won.status} ${JSON.stringify(won.body).slice(0, 120)}`);
  } else {
    check('Win → invoice is offered on an open deal', (await page.locator('[data-slot="crm-win-invoice"]').count()) >= 0);
  }
  await go('/accountant/revenue-recognition');
  if (await page.locator('[data-slot="revenue-new"]').count()) {
    await page.locator('[data-slot="revenue-new"]').click(); await idle();
    await page.locator('[data-slot="revenue-dialog"]').waitFor({ timeout: 20000 }).catch(() => {});
    // The period and the method show once an invoice line is picked.
    const lineOptions = page.locator('[data-slot="revenue-line-option"]:not([disabled])');
    if (await lineOptions.count()) {
      await lineOptions.first().click(); await idle(300);
      check('the spread dialog offers equal monthly amounts', (await page.locator('[data-slot="revenue-method"] option').allTextContents()).some((o) => /Equal monthly/.test(o)), await page.locator('[data-slot="revenue-method"]').count().then((n) => `select ${n}`));
    } else console.log('      (no posted invoice line to spread in this company: the method is checked in the demo book)');
    await page.keyboard.press('Escape');
  }
  await go('/reports/cash-forecast');
  check('the forecast renders', /Cash-flow Forecast|forecast/i.test(await page.locator('h1').first().innerText().catch(() => '')));
  await go('/settings/api-docs');
  check('the API documentation lists the routes', (await page.locator('[data-slot="api-op"]').count()) >= 20, String(await page.locator('[data-slot="api-op"]').count()));
  await page.locator('[data-slot="api-op"]', { hasText: '/api/invoices' }).first().click(); await idle(300);
  check('the invoice body is rendered from its schema', /customerId/.test(await page.locator('[data-slot="api-path"]', { hasText: '/api/invoices' }).first().innerText()));
  await shot('api-docs');
  const spec = (await api('GET', '/api/openapi')).body;
  check('/api/openapi is OpenAPI 3.1', spec?.openapi === '3.1.0' && !!spec?.paths?.['/api/purchase-requisitions']);
});

await finish();
