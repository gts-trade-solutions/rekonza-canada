//   BASE=http://localhost:5101 SHOTS=<folder> node scripts/e2e/canada-gaps.mjs
//
// The Canada checklist's remaining gaps as the Canadian demo's user sees them
// (scripts/seed-canada-gaps.ts): expense claims with the receipts' GST/HST and
// QST, the employer payroll taxes month by month, and the screens that spoke
// India's terms to a Canadian company (fixed assets, tax rates, items, the
// invoice's bank details, import templates, email samples, the CIP account).
// It posts November's employer taxes and takes them back; nothing else changes.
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
  check('signed in to the Canadian demo', true);

  // ── Expense claims ──
  await go('/payroll/claims');
  await page.locator('[data-slot=claim-canada]').waitFor();
  check('a claim asks for the province and the GST/HST on the receipts', (await page.locator('[data-slot=claim-province]').count()) === 1);
  const main = await text('main');
  check('Marc\'s Montreal lunch shows its GST and QST', /QC · GST\/HST 3\.75 · QST 7\.48/.test(main), main.slice(0, 200));
  check('the screen says repaid claims are outside gross pay and not on the T4', /not on the T4/.test(main));
  const claims = (await api('GET', '/api/payroll/claims')).json;
  check('the claims carry their province and tax', claims.canadian === true && claims.claims.some((c) => c.province === 'BC' && c.gstPaise === 125));
  await shot('gaps-01-claims');

  // ── Employer taxes ──
  await go('/payroll/canada?tab=employer-taxes');
  await page.locator('[data-slot=et-months]').waitFor();
  const months = await page.locator('[data-slot=et-month]').evaluateAll((rows) => rows.map((r) => [r.getAttribute('data-period'), r.getAttribute('data-posted')]));
  check('July to October posted, November not yet', ['2026-07', '2026-08', '2026-09', '2026-10'].every((p) => months.some(([m, x]) => m === p && x === '1')) && months.some(([m, x]) => m === '2026-11' && x === '0'), JSON.stringify(months));
  check('the HSF rate for a payroll under $1 million: 1.65%', (await text('[data-slot=et-hsf-rate]')) === '1.65%');
  const et = (await api('GET', '/api/payroll/canada?view=employer-taxes&year=2026')).json;
  const keys = et.taxes.map((t) => t.key);
  check('HSF, CNT, CNESST and the other boards are owed; no health tax under the exemptions', ['hsf', 'cnt', 'cnesst', 'wcb'].every((k) => keys.includes(k)) && !keys.includes('eht_on') && !keys.includes('eht_bc'), keys.join(','));
  const quebec = et.liabilities.find((l) => l.liability === 'quebec');
  const oct = et.months.find((m) => m.period === '2026-10');
  check('Quebec contributions: July to September paid, October owed', quebec.balancePaise === oct.amounts.hsf + oct.amounts.cnt + oct.amounts.wsdrf, `${quebec.balancePaise} vs ${oct.amounts.hsf + oct.amounts.cnt}`);
  await page.locator('[data-slot=et-post]').click();
  await page.locator('[data-slot=et-month][data-period="2026-11"][data-posted="1"]').waitFor({ timeout: 20000 }).catch(() => {});
  check('November posted from the screen', (await page.locator('[data-slot=et-month][data-period="2026-11"][data-posted="1"]').count()) === 1);
  await shot('gaps-02-employer-taxes');
  const back = await api('POST', '/api/payroll/canada', { action: 'employer-tax-unpost', period: '2026-11' });
  check('and taken back again', back.status === 200);

  // ── Canadian terms where India's were ──
  await go('/accountant/fixed-assets');
  const tabs = await page.getByRole('tab').allInnerTexts();
  check('fixed assets: an asset schedule, no Income-tax book', tabs.some((t) => /Asset schedule/.test(t)) && !tabs.some((t) => /Income-tax book/.test(t)), tabs.join(' | '));
  check('fixed assets point to CCA for the T2', /CCA \(Schedule 8\)/.test(await text('main')));
  const accounts = (await api('GET', '/api/accounts')).json;
  const list = accounts.accounts ?? accounts;
  check('account 1650 is Construction in Progress', list.some((a) => a.code === '1650' && a.name === 'Construction in Progress'));
  await go('/settings/tax-rates');
  await page.locator('[data-slot=canada-rates]').waitFor();
  check('tax rates: the provinces\' sales taxes, Ontario 13%', /13%/.test(await text('[data-slot=canada-rate][data-province=ON]')) && !/TDS/.test(await text('main')));
  await shot('gaps-03-tax-rates');
  await go('/settings/items');
  check('item settings: no HSN digits for Canada', (await page.locator('[data-slot=items-canada]').count()) === 1 && (await page.locator('[data-slot=hsn-setting]').count()) === 0);
  await go('/settings/invoice-print');
  check('invoice bank details never ask for an IFSC', !/IFSC/.test(await text('main')));
  check('no UPI section for a Canadian company', !/How the UPI code prints/.test(await text('main')));
  await go('/import/customers');
  const importText = await text('main');
  check('the customer import speaks Canadian: GST/HST number and Province', /GST\/HST number/.test(importText) && /province/i.test(importText) && !/Udyam/.test(importText), importText.slice(0, 160));
  await go('/settings/email-templates');
  const emailText = await text('main');
  check('email template samples are in dollars', /\$11,800\.00|\$1,180\.00/.test(emailText) && !/₹/.test(emailText));

  // ── The menu ──
  await go('/payroll/canada');
  const nav = await text('aside');
  check('the Payroll menu has Expense Claims and Employer Taxes', /Expense Claims/.test(nav) && /Employer Taxes/.test(nav));

  check('no page errors', errors.length === 0, errors.slice(0, 4).join(' | '));
} catch (e) {
  check('ran to the end', false, String(e?.message ?? e).slice(0, 300));
  await shot('gaps-error').catch(() => {});
} finally {
  console.log(`\n${pass} passed, ${fail} failed`);
  await browser.close();
  process.exit(fail ? 1 : 0);
}
