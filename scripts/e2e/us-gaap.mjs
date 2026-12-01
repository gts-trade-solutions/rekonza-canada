//   BASE=http://localhost:5041 SHOTS=<folder> node scripts/e2e/us-gaap.mjs
//
// The US GAAP page as a user sees it: every tab draws with figures, the self-
// checks are green, the format switch and the Reports list lead to it, and
// Schedule III still opens as before. Screenshots go to SHOTS.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE || 'http://localhost:5041';
const SHOTS = process.env.SHOTS || path.join(process.cwd(), 'shots');
const EMAIL = process.env.EMAIL || 'arun@raceautospares.in';
const PASSWORD = process.env.PASSWORD || 'Rekonza@2026';
mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1375, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
page.setDefaultTimeout(90000);
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message.slice(0, 200)}`));
page.on('console', (m) => { if (m.type() === 'error' && !/favicon|DevTools/i.test(m.text())) errors.push(`console: ${m.text().slice(0, 200)}`); });
page.on('response', (r) => { if (r.status() >= 400 && r.url().includes('/api/reports')) errors.push(`HTTP ${r.status()} ${r.url().replace(BASE, '')}`); });

let pass = 0, fail = 0;
const check = (label, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`); ok ? pass++ : fail++; };
const idle = async (ms = 600) => { await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {}); await page.waitForTimeout(ms); };
const shot = async (name) => { await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }); console.log(`      shot ${name}.png`); };

await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded', timeout: 180000 });
await idle();
await page.locator('#email').fill(EMAIL);
await page.locator('#password').fill(PASSWORD);
await page.locator('button[type=submit]').click();
await page.waitForURL(/\/(dashboard|change-password|two-step-setup)/, { timeout: 180000 });
check('signed in', true);

// The Reports list offers the four statements.
await page.goto(`${BASE}/reports`, { waitUntil: 'domcontentloaded', timeout: 180000 });
await idle();
for (const t of ['Balance Sheet (US GAAP)', 'Income Statement (US GAAP)', 'Cash Flows (US GAAP)', "Stockholders' Equity (US GAAP)"]) {
  check(`Reports list shows "${t}"`, await page.getByText(t, { exact: true }).count() > 0);
}

// Schedule III still opens, with its own figures, and its switch now offers US GAAP.
await page.goto(`${BASE}/reports/schedule-iii`, { waitUntil: 'domcontentloaded', timeout: 180000 });
await idle(1500);
check('Schedule III still draws its lines', await page.locator('[data-slot=sch3-line]').count() > 5, `${await page.locator('[data-slot=sch3-line]').count()} lines`);
check('Schedule III balance check is green', (await page.locator('text=Equity and liabilities equal assets in both years.').count()) === 1);
check('format switch offers US GAAP', await page.getByRole('tab', { name: 'US GAAP' }).count() === 1);
await page.getByRole('tab', { name: 'US GAAP' }).click();
await page.waitForURL(/\/reports\/us-gaap/, { timeout: 60000 });
// The first statement has drawn once its self-check is there.
await page.locator('[data-slot=gaap-check]').first().waitFor({ timeout: 120000 });
await idle(500);
check('the switch opens the US GAAP page', page.url().includes('/reports/us-gaap'));

const want = {
  bs: { tab: 'Balance sheet', texts: ['Total current assets', 'Total assets', 'Total current liabilities', 'Total liabilities', "Total stockholders' equity", "Total liabilities and stockholders' equity"], ok: "Total assets equal total liabilities and stockholders' equity on both dates." },
  is: { tab: 'Income statement', texts: ['Gross profit', 'Total operating expenses', 'Operating income (loss)', 'Income (loss) before income taxes', 'Net income (loss)'], ok: 'Net income agrees with the profit and loss for both periods.' },
  cf: { tab: 'Cash flows', texts: ['Cash flows from operating activities', 'Net cash provided by (used in) operating activities', 'Cash flows from investing activities', 'Cash flows from financing activities', 'Cash and cash equivalents at end of period'], ok: 'The net change in cash agrees with the cash on the balance sheet for both periods.' },
  eq: { tab: "Stockholders' equity", texts: ['Net income', 'Common stock and paid-in capital', 'Retained earnings'], ok: 'Opening equity plus the movements equals the balance sheet at each date.' },
};
for (const [key, w] of Object.entries(want)) {
  await page.getByRole('tab', { name: w.tab, exact: true }).click();
  const panel = page.locator('[role=tabpanel]:visible');
  await panel.locator('[data-slot=gaap-check]').waitFor({ timeout: 120000 });
  await idle(300);
  for (const t of w.texts) check(`${w.tab}: shows "${t}"`, await panel.getByText(t, { exact: true }).count() > 0);
  check(`${w.tab}: self-check green`, await panel.getByText(w.ok, { exact: true }).count() === 1);
  const amounts = await panel.locator('td .num').allTextContents();
  const nonZero = amounts.filter((a) => /[1-9]/.test(a));
  check(`${w.tab}: real figures`, nonZero.length >= 4, `${nonZero.length} non-zero amounts`);
  await shot(`us-gaap-${key}`);
}

// An account under a line opens its ledger.
await page.getByRole('tab', { name: 'Balance sheet', exact: true }).click();
await idle(500);
const link = page.locator('[role=tabpanel]:visible [data-slot=rpt-account] a').first();
const href = await link.getAttribute('href');
check('account rows link to their ledger', !!href && href.includes('/reports/general-ledger'), href ?? 'none');

// Export downloads a CSV of the tab.
await page.locator('[data-slot=report-export]').click();
for (const [item, ext] of [['CSV', 'csv'], ['Excel (.xlsx)', 'xlsx']]) {
  if (ext !== 'csv') await page.locator('[data-slot=report-export]').click();
  const [dl] = await Promise.all([
    page.waitForEvent('download', { timeout: 30000 }).catch(() => null),
    page.getByRole('menuitem', { name: item, exact: true }).click(),
  ]);
  const name = dl ? dl.suggestedFilename() : 'no download';
  check(`export ${item} downloads the balance sheet`, new RegExp(`us-gaap-balance-sheet.*\.${ext}$`).test(name), name);
}

// Opened with ?tab=cf it starts on cash flows.
await page.goto(`${BASE}/reports/us-gaap?tab=cf`, { waitUntil: 'domcontentloaded', timeout: 180000 });
await page.locator('[role=tabpanel]:visible [data-slot=gaap-check]').waitFor({ timeout: 120000 });
check('?tab=cf opens on cash flows', (await page.getByRole('tab', { name: 'Cash flows', exact: true }).getAttribute('aria-selected')) === 'true');

check('no page errors, console errors or failed report calls', errors.length === 0, errors.slice(0, 5).join(' | '));
console.log(`\n${pass} passed, ${fail} failed`);
await browser.close();
process.exit(fail ? 1 : 0);
