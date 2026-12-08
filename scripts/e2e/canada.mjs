//   BASE=http://localhost:5101 SHOTS=<folder> node scripts/e2e/canada.mjs
//
// A Canadian company (migration 140) as its user sees it, in the seeded demo
// Maple Leaf Auto Parts Inc. (scripts/seed-canada.ts), signed in as its own
// user; its menu has Sales Tax and none of India's GST, payroll or Tally; its
// amounts are in dollars; an invoice to a Quebec customer charges GST and QST
// and one to Ontario HST, as the form shows them; its GST/HST, QST and PST
// returns give the figures worked out by hand below, and agree with the
// ledger; its settings, customer and item forms ask Canadian questions.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE || 'http://localhost:5101';
const SHOTS = process.env.SHOTS || path.join(process.cwd(), 'shots');
const EMAIL = process.env.EMAIL || 'canada.demo@example.com';
const PASSWORD = process.env.PASSWORD || 'Rekonza@2026';
const COMPANY = 'Maple Leaf Auto Parts Inc.';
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
const shot = async (name) => { await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }); console.log(`      shot ${name}.png`); };
const go = async (p) => { await page.goto(`${BASE}${p}`, { waitUntil: 'domcontentloaded', timeout: 120000 }); await idle(); };
const api = (method, url, body) => page.evaluate(async ([m, u, b]) => {
  const r = await fetch(u, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
}, [method, url, body]);
const text = async (sel) => (await page.locator(sel).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();

try {
  await go('/login');
  await page.locator('#email').fill(EMAIL);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('button[type=submit]').click();
  await page.waitForURL(/\/(dashboard|change-password|two-step-setup)/, { timeout: 120000 });
  check('signed in', true);

  await go('/dashboard');
  const me = (await api('GET', '/api/auth/me')).json;
  check('the session says Canada and CAD', me?.org?.country === 'CA' && me?.org?.baseCurrency === 'CAD', `${me?.org?.country} ${me?.org?.baseCurrency}`);

  // ── The menu ───────────────────────────────────────────────────────────────
  const nav = await text('aside, nav');
  check('the menu has Sales Tax', /Sales Tax/.test(nav));
  check('and none of India\'s GST & Taxes, e-Way Bills, MSME or Tally', !/GST & Taxes|e-Way Bills|MSME Payments|Tally/.test(nav));
  await shot('ca-01-dashboard');

  // ── Amounts in dollars ────────────────────────────────────────────────────
  await go('/sales/invoices');
  const list = await text('main');
  check('the invoice list shows dollars, not rupees', /\$1,966\.07/.test(list) && !/₹/.test(list), list.match(/\$[\d,]+\.\d\d/)?.[0] ?? 'no $ amount');
  await shot('ca-02-invoices');

  // ── A new invoice to Quebec, then Ontario, through the form ────────────────
  await go('/sales/invoices/new');
  await page.locator('[data-slot="combobox-trigger"]').first().click();
  await page.waitForTimeout(400);
  await page.getByRole('option', { name: /Garage Laval/ }).first().click();
  await page.waitForTimeout(800);
  await page.locator('table [data-slot="combobox-trigger"]').first().click();
  await page.waitForTimeout(400);
  await page.getByRole('option', { name: /Ceramic brake pad set/ }).first().click();
  await page.waitForTimeout(1000);
  check('the form has no HSN column for a Canadian company', !(await page.locator('th', { hasText: 'HSN/SAC' }).count()));
  const gst = await text('[data-slot="invoice-tax-gst"]');
  const qst = await text('[data-slot="invoice-tax-pst"]');
  check('Quebec: GST 5% of $120 is $6.00', /GST\s*\$6\.00/.test(gst), gst);
  check('and QST 9.975% of $120 is $11.97', /QST\s*\$11\.97/.test(qst), qst);
  check('the tax picker offers Quebec\'s rates', (await page.locator('table [role="combobox"]').last().innerText().catch(() => '')).includes('QST') || /14\.975/.test(await text('table')), await text('table tbody tr td:nth-child(5)'));
  await shot('ca-03-invoice-quebec');
  await page.locator('[data-slot="combobox-trigger"]').first().click();
  await page.waitForTimeout(400);
  await page.getByRole('option', { name: /Toronto Garage/ }).first().click();
  await page.waitForTimeout(1200);
  const hst = await text('[data-slot="invoice-tax-hst"]');
  check('Ontario: HST 13% of $120 is $15.60', /HST\s*\$15\.60/.test(hst), hst);
  check('and no GST or QST row', !(await page.locator('[data-slot="invoice-tax-gst"], [data-slot="invoice-tax-pst"]').count()));
  await page.getByRole('button', { name: 'Save and Send' }).click();
  await page.waitForURL((u) => /\/sales\/invoices\/\d+$/.test(u.toString()), { timeout: 60000 }).catch(() => {});
  const newId = (/\/sales\/invoices\/(\d+)$/.exec(page.url()) ?? [])[1];
  check('the invoice saves', !!newId, page.url());
  const saved = newId ? (await api('GET', `/api/invoices/${newId}`)).json : null;
  const savedTax = saved?.tax ?? saved?.invoice?.tax ?? {};
  check('saved with HST $15.60, total $135.60', (savedTax.igstPaise === 1560 || /135\.60/.test(JSON.stringify(saved))), JSON.stringify(savedTax).slice(0, 120));
  await idle(800);
  await shot('ca-04-invoice-saved');
  // Take it away again, so the returns below stay as worked out.
  if (newId) {
    // Deleted with its reason, as the app asks (X-Change-Reason).
    const del = await api('DELETE', `/api/invoices/${newId}?reason=${encodeURIComponent('Test invoice from the Canada check')}`);
    check('and is deleted again, with its reason', del.status === 200, String(del.status));
  }

  // ── The returns ───────────────────────────────────────────────────────────
  await go('/sales-tax');
  await page.locator('[data-slot="gst-hst-return"]').waitFor({ timeout: 60000 });
  await idle(800);
  const pick = async (from, to) => { await page.locator('[data-slot="sales-tax-period"] select').nth(1).selectOption(`${from}|${to}`); await idle(1200); };
  await pick('2026-07-01', '2026-09-30');
  const line = async (k) => text(`[data-slot="gst-${k}"]`);
  // Q3 by hand: HST 198.90 (ON) + GST 85.50 (QC) + 70.00 (BC) + 76.00 (AB) = 430.40 collected, and HST on
  // the Ottawa franchisee's June royalty invoice, dated 5 July (seed-canada-stage5.ts): 13% of $2,755.00
  // royalty, 358.15, and of $1,102.00 marketing fund, 143.26 = 931.81;
  // ITCs: HST 13% on the $5,480 Ontario bill = 712.40, on September's hydro 156.00, and on the $8,400
  // racking installation (seed-canada-yearend.ts) 1,092.00, and (seed-canada-leases.ts) HST on the showroom's
  // August and September payments 2 × 494.00 and on September's forklift rental 84.50 = 3,032.90.
  check('Q3 line 103, GST/HST collected: $931.81', /\$931\.81/.test(await line('line103')), await line('line103'));
  check('Q3 line 106, input tax credits: $3,032.90', /\$3,032\.90/.test(await line('line106')), await line('line106'));
  check('Q3 line 109, net tax: -$2,101.09', /-\$2,101\.09/.test(await line('line109')), await line('line109'));
  check('Q3 line 114, refund claimed: $2,101.09', /\$2,101\.09/.test(await line('line114')), await line('line114'));
  check('Q3 line 91 has the export to Detroit: $1,280.00', /\$1,280\.00/.test(await line('line91')), await line('line91'));
  check('due one month after the quarter: 31 Oct 2026', /Oct/.test(await text('[data-slot="gst-hst-due"]')) && /31/.test(await text('[data-slot="gst-hst-due"]')), await text('[data-slot="gst-hst-due"]'));
  const checks = await page.locator('[data-slot="gst-hst-check"]').allInnerTexts();
  check('both checks against the ledger are green', checks.length === 2 && checks.every((c) => /agree/.test(c) && !/the ledger \$/.test(c)), checks.join(' | '));
  await page.getByRole('textbox', { name: 'Line 110' }).fill('100');
  await idle(1500);
  check('an instalment typed in moves line 113A: -$2,201.09', /-\$2,201\.09/.test(await line('line113A')), await line('line113A'));
  await shot('ca-05-gst-hst-return-q3');
  await pick('2026-10-01', '2026-12-31');
  // Q4 by hand: GST 62.25 (QC) + HST 344.40 (NS) + 209.30 (ON) + GST 90.00 (BC) − GST 8.00 on the credit note = 697.95,
  // HST 780.00 on the $6,000 service plan (seed-canada-leases.ts) = 1,477.95, and GST 32.25 on the three PartsHub
  // marketplace orders of 1–4 December (12.00 + 4.25 + 16.00; the marketplace collects BC's PST, seed-canada-showcase.ts) = 1,510.20.
  check('Q4 line 103, with the credit note taken back: $1,510.20', /\$1,510\.20/.test(await line('line103')), await line('line103'));
  await page.getByRole('tab', { name: /QST return/ }).click();
  await idle(600);
  // QST: 124.19 on the October Laval invoice less 15.96 on the returned caliper = 108.23.
  check('Q4 QST collected (line 205): $108.23', /\$108\.23/.test(await text('[data-slot="qst-line205"]')), await text('[data-slot="qst-line205"]'));
  await shot('ca-06-qst-return');
  await page.getByRole('tab', { name: /PST returns/ }).click();
  await idle(600);
  const bc = await text('[data-slot="pst-BC"]');
  // BC Q4: PST 7% on 15 pads ($1,800) = 126.00; commission 6.6% of a sum under $333.33 is the flat $22.
  check('Q4 British Columbia PST collected $126.00, commission $22.00, remit $104.00', /\$126\.00/.test(bc) && /\$22\.00/.test(bc) && /\$104\.00/.test(bc), bc);
  await shot('ca-07-pst-returns');

  // ── The US GAAP statements, in dollars ─────────────────────────────────────
  await go('/reports/us-gaap');
  await page.locator('[data-slot=gaap-check]').first().waitFor({ timeout: 120000 });
  await idle(800);
  const gaap = (await page.locator('main').innerText()).replace(/\s+/g, ' ');
  check('the US GAAP balance sheet is in dollars', /\$[\d,]+\.\d\d/.test(gaap) && !/₹/.test(gaap), gaap.match(/\$[\d,]+\.\d\d/)?.[0] ?? 'none');
  check('and balances', /Total assets equal total liabilities and stockholders' equity/.test(gaap));
  await shot('ca-10-us-gaap');

  // ── Canadian questions on the forms ───────────────────────────────────────
  await go('/settings?tab=statutory');
  await page.locator('[data-slot="canada-tax-panel"]').waitFor({ timeout: 60000 });
  check('Settings shows the GST/HST number', (await page.locator('[data-slot="canada-bn"]').inputValue()) === '123456782RT0001');
  check('and the QST and BC PST registrations', (await page.locator('[data-slot="canada-reg-QC"]').inputValue()) === '1234567890TQ0001' && (await page.locator('[data-slot="canada-reg-BC"]').inputValue()) === 'PST-1234-5678');
  await shot('ca-08-settings');
  await go('/sales/customers/new');
  await page.locator('[data-slot="gst-treatment"]').waitFor({ timeout: 60000 });
  const cform = await text('main');
  check('a new customer is asked for GST/HST status and province, not GSTIN or PAN', /GST\/HST Status/.test(cform) && /Province/.test(cform) && !/\bPAN\b/.test(cform) && !/GSTIN/.test(cform), cform.slice(0, 120));
  await go('/sales/items/new');
  await idle(800);
  const iform = await text('main');
  check('a new item asks about PST, not HSN', /PST applies/.test(iform) && !/HSN Code/.test(iform));
  check('and shows how it is taxed in each province', /Quebec\s*GST 5% \+ QST 9\.975%/.test(iform) && /Ontario\s*HST 13%/.test(iform));
  await shot('ca-09-item');
} catch (e) {
  check('the run finished without an exception', false, e instanceof Error ? e.message.split('\n')[0] : String(e));
  await shot('ca-failure').catch(() => {});
}

check('no page errors, console errors or server errors', errors.length === 0, errors.slice(0, 5).join(' | '));
console.log(`\n${pass} passed, ${fail} failed`);
await browser.close();
process.exit(fail ? 1 : 0);
