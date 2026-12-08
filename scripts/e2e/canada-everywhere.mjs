//   BASE=http://localhost:5101 SHOTS=<folder> node scripts/e2e/canada-everywhere.mjs
//
// The Canadian sales taxes everywhere a rate is picked or a tax is shown, past
// the invoice and bill forms (scripts/e2e/canada.mjs): expenses, vendor
// credits, recurring bills, the bank's Add Transaction, projects, the reports
// list, a customer payment, the invoice list, the import screen, and a quote
// opened from a shared link by someone not signed in. Signed in as the
// Canadian demo's own user (scripts/seed-canada.ts). It only reads, except for
// one quote, which it deletes again.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE || 'http://localhost:5101';
const SHOTS = process.env.SHOTS || path.join(process.cwd(), 'shots');
const EMAIL = process.env.EMAIL || 'canada.demo@example.com';
const PASSWORD = process.env.PASSWORD || 'Rekonza@2026';
mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
const page = await ctx.newPage();
page.setDefaultTimeout(60000);
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message.slice(0, 200)}`));
page.on('console', (m) => { if (m.type() === 'error' && !/favicon|DevTools/i.test(m.text())) errors.push(`console: ${m.text().slice(0, 200)}`); });
page.on('response', (r) => { if (r.status() >= 500) errors.push(`HTTP ${r.status()} ${r.url().replace(BASE, '')}`); });

let pass = 0, fail = 0;
const check = (label, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`); ok ? pass++ : fail++; };
const idle = async (ms = 600) => { await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {}); await page.waitForTimeout(ms); };
const shot = async (name, p = page) => { await p.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }); console.log(`      shot ${name}.png`); };
const go = async (p) => { await page.goto(`${BASE}${p}`, { waitUntil: 'domcontentloaded', timeout: 120000 }); await idle(); };
const api = (method, url, body) => page.evaluate(async ([m, u, b]) => {
  const r = await fetch(u, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
}, [method, url, body]);
/** A page's text, or a part's (a dialog): spaces squeezed. */
const bodyText = async (p = page) => (typeof p.goto === 'function'
  ? await p.locator('body').innerText().catch(() => '')
  : await p.first().innerText().catch(() => '')).replace(/\s+/g, ' ');
/** The options a combobox offers: open it, read the list, close it. */
const comboOptions = async (scope) => {
  await scope.click();
  await page.waitForTimeout(300);
  const opts = await page.locator('[role=option], [cmdk-item]').allInnerTexts().catch(() => []);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  return opts.map((o) => o.replace(/\s+/g, ' ').trim());
};

try {
  await go('/login');
  await page.locator('#email').fill(EMAIL);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('button[type=submit]').click();
  await page.waitForURL(/\/(dashboard|change-password|two-step-setup)/, { timeout: 120000 });
  check('signed in to the Canadian demo', true);
  await go('/dashboard');
  const masters = (await api('GET', '/api/masters')).json;
  const branch = masters?.branches?.find((b) => b.isPrimary) ?? masters?.branches?.[0];
  check('its branch is in a province', /^[A-Z]{2}$/.test(branch?.stateCode ?? ''), branch?.stateCode);
  const hst = branch?.stateCode === 'ON';
  // Its year starts in January: document numbers carry the calendar year, and carry on from the count so far.
  check('the next invoice and bill numbers carry the calendar year', /^INV\/2026\/\d{4}$/.test(masters?.nextInvoiceNumber ?? '') && /^BILL\/2026\/\d{4}$/.test(masters?.nextBillNumber ?? ''),
    `${masters?.nextInvoiceNumber} · ${masters?.nextBillNumber}`);

  // ── Expenses ──────────────────────────────────────────────────────────────
  await go('/purchases/expenses');
  await page.getByRole('button', { name: /new|record expense|add expense/i }).first().click();
  await page.waitForTimeout(600);
  const dlg = page.getByRole('dialog');
  const expText = await bodyText(dlg);
  check('the expense form asks a tax rate, not a GST rate', /Tax rate/.test(expText) && !/GST rate/.test(expText));
  const rateField = dlg.locator('label:has-text("Tax rate")').locator('xpath=..').locator('button, [role=combobox]').first();
  const expOpts = await comboOptions(rateField);
  check('and offers the province\'s rates', hst ? expOpts.some((o) => /HST 13%/.test(o)) : expOpts.some((o) => /GST 5%/.test(o)), expOpts.join(' | '));
  check('none of India\'s 12%, 18% or 28%', !expOpts.some((o) => /^(12|18|28)%$/.test(o)));
  await shot('cae-01-expense');
  await page.keyboard.press('Escape');

  // ── Vendor credits ────────────────────────────────────────────────────────
  await go('/purchases/vendor-credits');
  await page.getByRole('button', { name: /new|record/i }).first().click();
  await page.waitForTimeout(600);
  const vc = page.getByRole('dialog');
  const vcText = await bodyText(vc);
  check('the vendor credit asks a tax rate', /Tax rate/.test(vcText) && /Credit incl\. tax/.test(vcText), vcText.match(/(Tax rate|GST rate)/)?.[0]);
  const vcOpts = await comboOptions(vc.locator('label:has-text("Tax rate")').locator('xpath=..').locator('button, [role=combobox]').first());
  check('of the province', hst ? vcOpts.some((o) => /HST 13%/.test(o)) : vcOpts.some((o) => /GST/.test(o)), vcOpts.join(' | '));
  await shot('cae-02-vendor-credit');
  await page.keyboard.press('Escape');

  // ── Recurring bills ───────────────────────────────────────────────────────
  await go('/purchases/recurring');
  await page.getByRole('button', { name: /new|recurring/i }).first().click();
  await page.waitForTimeout(500);
  const pick = page.getByRole('menuitem', { name: /bill/i }).or(page.getByRole('button', { name: /recurring bill/i })).first();
  if (await pick.count()) { await pick.click(); await page.waitForTimeout(500); }
  const recText = await bodyText();
  check('a recurring bill\'s lines are before tax, not GST', /amounts before tax/.test(recText) || !/amounts before GST/.test(recText));
  await shot('cae-03-recurring-bill');
  await page.keyboard.press('Escape');

  // ── Bank: Add Transaction ─────────────────────────────────────────────────
  const banks = masters?.bankAccounts ?? [];
  const bank = banks.find((b) => b.kind === 'bank') ?? banks[0];
  await go(`/banking/transactions?account_id=${bank?.id}`);
  await page.locator('[data-slot=add-transaction]').first().click();
  await page.locator('[data-slot=add-kind][data-kind=sales_without_invoice]').click();
  await page.waitForTimeout(700);
  const sheetText = await bodyText();
  check('a sale over the counter from the bank asks the sales tax, not GST', /Sales tax/.test(sheetText));
  const bankOpts = await comboOptions(page.locator('label:has-text("Sales tax")').locator('xpath=..').locator('button, [role=combobox]').first());
  check('at the province\'s rates', hst ? bankOpts.some((o) => /HST 13%/.test(o)) : bankOpts.some((o) => /GST/.test(o)), bankOpts.join(' | '));
  await shot('cae-03b-bank-sale');
  await page.keyboard.press('Escape');

  // ── Projects ──────────────────────────────────────────────────────────────
  await go('/projects');
  await page.getByRole('button', { name: /new project|new/i }).first().click();
  await page.waitForTimeout(600);
  check('a project asks no GST rate: the customer\'s province decides', await page.locator('[data-slot=project-ca-tax]').count() > 0 && !/GST rate/.test(await bodyText(page.getByRole('dialog'))));
  await shot('cae-04-project');
  await page.keyboard.press('Escape');

  // ── Reports list ──────────────────────────────────────────────────────────
  await go('/reports');
  const rep = await bodyText();
  check('the reports list has the GST/HST, QST and PST returns', /GST\/HST Return/.test(rep) && /QST Return/.test(rep) && /PST Returns/.test(rep));
  check('and T5018, NR4, CCA and GIFI', /T5018/.test(rep) && /NR4/.test(rep) && /CCA \(Schedule 8\)/.test(rep) && /GIFI/.test(rep));
  check('and none of GSTR-1, GSTR-3B, ITC Reconciliation, E-invoice or Sales by Supply', !/GSTR-1 Summary|GSTR-3B Summary|ITC Reconciliation|E-invoice Register|Sales by Supply/.test(rep));
  const taxes = page.getByText('Taxes', { exact: true }).first();
  if (await taxes.count()) { await taxes.click(); await page.waitForTimeout(400); }
  check('its Taxes group names the CRA', /CRA, Revenu Québec and the provinces/.test(await bodyText()));
  await shot('cae-05-reports');

  // ── A customer payment: no Indian GST on an advance ───────────────────────
  await go('/sales/payments/new');
  const advTab = page.getByRole('tab', { name: /advance/i }).or(page.getByRole('button', { name: /advance/i })).first();
  if (await advTab.count()) { await advTab.click(); await page.waitForTimeout(400); }
  check('a payment does not ask India\'s GST-on-advance question', !/GST is due on it now|CGST Act/.test(await bodyText()));

  // ── Import ────────────────────────────────────────────────────────────────
  await go('/settings/import');
  check('the import screen says what its columns take in Canada', await page.locator('[data-slot=import-ca-note]').count() > 0);

  // ── Settings → Integrations ───────────────────────────────────────────────
  await go('/settings?tab=integrations');
  const integ = await bodyText();
  check('Integrations lists what a Canadian company exchanges by file', await page.locator('[data-slot=ca-connection]').count() === 5
    && /Bank statements/.test(integ) && /Pre-authorized debits/.test(integ) && /T5018 and NR4/.test(integ));
  check('and what is not connected for Canada: bank feeds, online payments, filing from the app, RL-1 XML',
    /Daily transaction sync straight from your Canadian banks/.test(integ) && /No Canadian payment gateway/.test(integ) && /Filing returns from the app/.test(integ) && /RL-1 XML for Revenu Québec/.test(integ));
  check('not India\'s GST portals, GSTIN checks, Razorpay or Account Aggregator',
    !/e-invoice portal|E-way bills|GST returns \(GSTN\)|fails its checksum|Online payments \(Razorpay\)|Account Aggregator|RBI/.test(integ),
    (integ.match(/e-invoice portal|E-way bills|GSTN|checksum|Razorpay|Account Aggregator|RBI/g) ?? []).slice(0, 5).join(' | '));
  await shot('cae-07-integrations');
  // A bank account that does not exist, so nothing could be stored even if the refusal were missing.
  const seen = errors.length;
  const rzp = await api('POST', '/api/payment-links', { action: 'connect', keyId: 'rzp_test_e2echeck', keySecret: 'secret_0123456789', webhookSecret: 'whsec_123', depositBankAccountId: '0' });
  // The browser logs the refusal's 400 as a console error: it is the one this check asks for.
  for (let i = errors.length - 1; i >= seen; i--) if (/status of 400/.test(errors[i])) errors.splice(i, 1);
  check('Razorpay, in rupees, refuses a company keeping its books in CAD', rzp.status === 400 && /in rupees/.test(rzp.json?.error ?? ''), `${rzp.status} ${rzp.json?.error ?? ''}`);
  await go('/sales/payments/online');
  check('Online Payments tells a Canadian company there is no gateway for dollars, and points to PAD', await page.locator('[data-slot=online-pad]').count() > 0);

  // ── A quote from a shared link, opened by someone not signed in ──────────
  const qc = (masters?.contacts ?? []).find((c) => c.stateCode === 'QC' && (c.kind === 'customer' || c.kind === 'both'));
  const item = (masters?.items ?? []).find((i) => i.kind === 'goods' && (i.taxPref ?? 'taxable') === 'taxable');
  check('the demo has a Quebec customer and a taxable item', !!qc && !!item, `${qc?.displayName ?? qc?.name ?? '—'} · ${item?.name ?? '—'}`);
  if (qc && item) {
    const made = await api('POST', '/api/sales-documents', {
      kind: 'estimate', branchId: branch.id, customerId: qc.id, date: '2026-11-20', expiryDate: '2026-12-20',
      lines: [{ itemId: item.id, qty: 1, ratePaise: 100_00 }],
    });
    check('a quote to Quebec is made', made.status < 300, `${made.status} ${made.json?.error?.message ?? ''}`);
    const id = made.json?.id;
    if (id) {
      const link = await api('POST', '/api/share', { document: { kind: 'estimate', id: Number(id) } });
      check('and shared', link.status < 300 && !!link.json?.path, link.json?.path);
      if (link.json?.path) {
        const outsider = await browser.newContext({ viewport: { width: 1200, height: 1400 } });
        const op = await outsider.newPage();
        await op.goto(`${BASE}${link.json.path}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await op.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
        await op.waitForTimeout(800);
        const shared = await bodyText(op);
        check('the shared quote prints GST and QST', /GST \(5%\)/.test(shared) && /QST \(9\.975%\)/.test(shared), (shared.match(/(GST|QST|HST|IGST|CGST)[^A-Z]{0,30}/g) ?? []).slice(0, 6).join(' | '));
        check('with the GST/HST number, not a GSTIN or PAN, and no IGST, CGST or round-off row', /GST\/HST No\./.test(shared) && !/\bIGST\b|\bCGST\b|Round Off|GSTIN|\bPAN\b/.test(shared));
        check('to the cent, in dollars: $114.98', /\$114\.98/.test(shared) && !/₹/.test(shared), (shared.match(/Total[^A-Za-z]{0,20}/) ?? [''])[0]);
        await shot('cae-06-shared-quote', op);
        await outsider.close();
      }
      const del = await api('DELETE', `/api/sales-documents/estimate/${id}?reason=${encodeURIComponent('Test quote made by the e2e check')}`);
      check('the test quote is deleted again', del.status < 300, String(del.status));
    }
  }

  check('no page errors', errors.length === 0, errors.slice(0, 4).join(' | '));
} catch (e) {
  check('ran to the end', false, String(e?.message ?? e).slice(0, 300));
  await shot('cae-error').catch(() => {});
} finally {
  console.log(`\n${pass} passed, ${fail} failed`);
  await browser.close();
  process.exit(fail ? 1 : 0);
}
