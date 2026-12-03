//   BASE=http://localhost:5101 SHOTS=<folder> node scripts/e2e/canada-yearend.mjs
//
// A Canadian company's year-end returns (migrations 142, 143) as its user sees
// them, in the seeded demo Maple Leaf Auto Parts Inc. (seed-canada.ts,
// seed-canada-payroll.ts, seed-canada-yearend.ts): the T5018 with its flagged
// subcontractor; the NR4 with the rent paid to a US landlord, the Part XIII
// tax held back and November's still to remit; Schedule 8's capital cost
// allowance, worked out by hand below; the GIFI schedules, whose checks
// against the books are green; and the vendor form's NR4 fields.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE || 'http://localhost:5101';
const SHOTS = process.env.SHOTS || path.join(process.cwd(), 'shots');
const EMAIL = process.env.EMAIL || 'canada.demo@example.com';
const PASSWORD = process.env.PASSWORD || 'Rekonza@2026';
mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 }, acceptDownloads: true });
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
const text = async (sel) => (await page.locator(sel).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
const api = (method, url, body) => page.evaluate(async ([m, u, b]) => {
  const r = await fetch(u, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
}, [method, url, body]);
const year = async () => { await page.locator('[data-slot="tax-returns-year"]').selectOption('2026'); await idle(900); };

try {
  await go('/login');
  await page.locator('#email').fill(EMAIL);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('button[type=submit]').click();
  await page.waitForURL(/\/(dashboard|change-password|two-step-setup)/, { timeout: 120000 });
  check('signed in to the Canadian company', true);

  // ── T5018 ──
  await go('/tax-returns');
  await page.locator('[data-slot="t5018-settings"]').waitFor({ timeout: 60000 });
  await year();
  const nav = await text('aside');
  check('the menu has Tax Returns: T5018, NR4, CCA, GIFI', /T5018 Contract Payments/.test(nav) && /NR4 Non-Residents/.test(nav) && /CCA \(Schedule 8\)/.test(nav) && /GIFI \(T2\)/.test(nav), nav.slice(0, 120));
  check('a distributor is told the T5018 is for construction businesses', (await page.locator('[data-slot="t5018-not-construction"]').count()) === 1);
  const sub = await text('[data-slot="t5018-row"]');
  check('the flagged subcontractor: $8,400 before HST, $9,492.00 in box 22, reported', /Northern Build Contracting/.test(sub) && /\$8,400\.00/.test(sub) && /\$9,492\.00/.test(sub) && /Yes/.test(sub), sub);
  check('its GST/HST number fills box 24', /889912345RT0001/.test(sub));
  check('the summary totals box 22 on line 82, due 30 June 2027', /\$9,492\.00/.test(await text('[data-slot="t5018-total"]')) && /2027-06-30/.test(await text('[data-slot="t5018-due"]')));
  await shot('ye-01-t5018');

  // ── NR4 ──
  await page.getByRole('tab', { name: /NR4/ }).click();
  await page.locator('[data-slot="nr4-slips"]').waitFor({ timeout: 60000 });
  await idle(700);
  const slip = await text('[data-slot="nr4-row"]');
  check('the US landlord: rent code 13, $32,500.00 gross, $8,125.00 held back at 25%', /Great Lakes Property/.test(slip) && /USA/.test(slip) && /13 · Gross rents/.test(slip) && /\$32,500\.00/.test(slip) && /25%/.test(slip) && /\$8,125\.00/.test(slip), slip);
  const months = await page.locator('[data-slot="nr4-month"]').allInnerTexts();
  check('five months of Part XIII tax, $1,625.00 each', months.length === 5 && months.every((m) => /\$1,625\.00/.test(m)), String(months.length));
  const nov = months.find((m) => m.startsWith('2026-11')) ?? '';
  check('November is due 15 December and not yet remitted', /2026-12-15/.test(nov) && /Record payment/.test(nov), nov.replace(/\s+/g, ' '));
  check('the balance still to remit is $1,625.00', /\$1,625\.00/.test(await text('[data-slot="nr4-balance"]')), await text('[data-slot="nr4-balance"]'));
  check('the non-resident account number and the 31 March filing date show', (await page.locator('[data-slot="nr4-account"]').inputValue()) === 'NRA482915' && /2027-03-31/.test(await text('[data-slot="nr4-due"]')));
  await shot('ye-02-nr4');

  // ── CCA ──
  await page.getByRole('tab', { name: /CCA/ }).click();
  await page.locator('[data-slot="cca-schedule"]').waitFor({ timeout: 60000 });
  await idle(700);
  const cca = async (cls) => text(`[data-slot="cca-row"][data-class="${cls}"]`);
  // 2026 additions take the full rate: the half-year rule is lifted for property available for use in 2024 to 2027.
  check('class 8 racking: 20% of $18,000 = $3,600.00', /\$18,000\.00/.test(await cca('8')) && /\$3,600\.00/.test(await cca('8')) && /\$14,400\.00/.test(await cca('8')), (await cca('8')).slice(0, 200));
  check('class 10 van: 30% of $42,000 = $12,600.00', /\$12,600\.00/.test(await cca('10')), (await cca('10')).slice(0, 160));
  check('class 50 laptops: 55% of $6,400 = $3,520.00', /\$3,520\.00/.test(await cca('50')), (await cca('50')).slice(0, 160));
  check('the first-year rule applied is said', /half-year rule lifted/.test(await cca('8')));
  check('total CCA $19,720.00', /\$19,720\.00/.test(await text('[data-slot="cca-total"]')), await text('[data-slot="cca-total"]'));
  await shot('ye-03-cca');

  // ── GIFI ──
  await page.getByRole('tab', { name: /GIFI/ }).click();
  await page.locator('[data-slot="gifi-100"]').waitFor({ timeout: 60000 });
  await idle(900);
  const checks = await page.locator('[data-slot="gifi-check"]').allInnerTexts();
  check('all four GIFI checks against the books are green', checks.length === 4 && checks.every((c) => !/against/.test(c)), checks.join(' | ').slice(0, 300));
  const g = (await api('GET', '/api/tax-returns/canada?view=gifi&year=2026')).json;
  const of = (lines, code) => lines.find((l) => l.code === code)?.amountPaise;
  check('total assets (2599) equal liabilities and equity (3640)', of(g.schedule100, '2599') === of(g.schedule100, '3640') && of(g.schedule100, '2599') > 0, `${of(g.schedule100, '2599')} / ${of(g.schedule100, '3640')}`);
  check('salaries (9060) and the employer\'s share (8622) come from payroll', of(g.schedule125, '9060') === 11009940 && of(g.schedule125, '8622') > 0, `${of(g.schedule125, '9060')} / ${of(g.schedule125, '8622')}`);
  // The landlord's five months, $32,500, and the forklift's three months of short-term rental, $1,950
  // (seed-canada-leases.ts); the showroom's lease interest is interest (8710), not rent.
  check('rent (8910): the landlord\'s five months and the forklift: $34,450', of(g.schedule125, '8910') === 3445000, String(of(g.schedule125, '8910')));
  await page.locator('[data-slot="gifi-line"][data-code="8910"]').click();
  await idle(300);
  check('an item opens to show its accounts, with a picker to report one elsewhere', (await page.locator('[data-slot="gifi-move"]').count()) >= 1);
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }).catch(() => null), page.locator('[data-slot="gifi-export"]').click()]);
  check('the GIFI exports as a file', !!dl && /gifi-2026/.test(dl.suggestedFilename()), dl ? dl.suggestedFilename() : 'no download');
  await shot('ye-04-gifi');

  // ── The vendor form ──
  const vendors = (await api('GET', '/api/contacts?kind=vendor')).json?.contacts ?? [];
  const landlord = vendors.find((v) => /Great Lakes Property/.test(v.displayName));
  check('the landlord carries its NR4 code and rate', landlord?.caNr4Code === '13' && landlord?.caNr4Rate === 25, JSON.stringify({ c: landlord?.caNr4Code, r: landlord?.caNr4Rate }));
  await go(`/purchases/vendors/${landlord.id}/edit`);
  await page.locator('[data-slot="vendor-nr4-code"]').waitFor({ timeout: 60000 });
  check('the vendor form shows the NR4 income, rate and recipient type', (await page.locator('[data-slot="vendor-nr4-code"]').inputValue()) === '13' && (await page.locator('[data-slot="vendor-nr4-rate"]').inputValue()) === '25' && (await page.locator('[data-slot="vendor-nr4-recipient"]').inputValue()) === '3');
  await shot('ye-05-vendor');
} catch (e) {
  check('the run finished without an exception', false, e instanceof Error ? e.message.split('\n')[0] : String(e));
  await shot('ye-failure').catch(() => {});
}

check('no page errors, console errors or server errors', errors.length === 0, errors.slice(0, 5).join(' | '));
console.log(`\n${pass} passed, ${fail} failed`);
await browser.close();
process.exit(fail ? 1 : 0);
