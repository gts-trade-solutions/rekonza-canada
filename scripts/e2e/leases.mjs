//   BASE=http://localhost:5101 SHOTS=<folder> node scripts/e2e/leases.mjs
//
// Leases and revenue recognition (migration 145) as the Canadian demo's user
// sees them (scripts/seed-canada-leases.ts): the showroom under IFRS 16 and the
// short-term forklift on the Leases screen, the showroom's schedule and its
// bills, the disclosures checked against the ledger, the lease lines on the US
// GAAP balance sheet and a cash flow statement that ties, the new-lease form's
// liability worked out as it is typed, and the service plan spread over its
// year on the Revenue Recognition screen. It only reads.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE || 'http://localhost:5101';
const SHOTS = process.env.SHOTS || path.join(process.cwd(), 'shots');
const EMAIL = process.env.EMAIL || 'canada.demo@example.com';
const PASSWORD = process.env.PASSWORD || 'Rekonza@2026';
const AS_OF = '2026-11-30';
mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
const page = await ctx.newPage();
page.setDefaultTimeout(60000);
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message.slice(0, 200)}`));
// The void probe below is meant to be refused (409): that refusal is not a page error.
page.on('console', (m) => { if (m.type() === 'error' && !/favicon|DevTools|status of 409/i.test(m.text())) errors.push(`console: ${m.text().slice(0, 200)}`); });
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
const dollars = (p) => `$${(p / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

try {
  await go('/login');
  await page.locator('#email').fill(EMAIL);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('button[type=submit]').click();
  await page.waitForURL(/\/(dashboard|change-password|two-step-setup)/, { timeout: 120000 });
  check('signed in to the Canadian demo', true);

  // ── Leases ──
  await go('/accountant/leases');
  // The Accountant group is open now, on one of its own pages.
  const nav = await text('aside');
  check('the Accountant menu has Leases and Revenue Recognition', /Leases/.test(nav) && /Revenue Recognition/.test(nav));
  await page.locator('[data-slot=leases-asof]').fill(AS_OF);
  await page.locator('[data-slot=lease-row]').first().waitFor();
  await idle(800);
  const rows = await page.locator('[data-slot=lease-row]').allInnerTexts();
  check('two leases: the showroom and the forklift', rows.length === 2 && rows.some((r) => /Showroom/.test(r)) && rows.some((r) => /Forklift/.test(r)), rows.map((r) => r.split('\n')[0]).join(' | '));
  const list = (await api('GET', `/api/leases?view=list&asOf=${AS_OF}`)).json;
  const show = list.leases.find((l) => /Showroom/.test(l.name));
  const fork = list.leases.find((l) => /Forklift/.test(l.name));
  // 48 payments of $3,800 in advance at 6.5% a year.
  const r = 0.065 / 12;
  const pv = Math.round(380_000 * (1 - (1 + r) ** -48) / r * (1 + r));
  check('the showroom\'s liability at commencement is its payments discounted at 6.5%', show.initialLiabilityPaise === pv, `${dollars(show.initialLiabilityPaise)} vs ${dollars(pv)}`);
  check('it is on the balance sheet; the forklift, short-term, is rent', show.treatment === 'finance' && fork.treatment === 'off' && fork.liabilityPaise === 0);
  check('August to November billed and posted', show.billed === 4 && show.posted === 4 && fork.billed === 3, `${show.billed}/${show.posted}, forklift ${fork.billed}`);
  check('the list shows its liability', rows.find((x) => /Showroom/.test(x)).includes(dollars(show.liabilityPaise)), dollars(show.liabilityPaise));
  await shot('lease-01-list');

  await page.locator('[data-slot=lease-row]').filter({ hasText: 'Showroom' }).click();
  await page.locator('[data-slot=lease-panel]').waitFor();
  await idle(500);
  check('its schedule has 48 periods', (await page.locator('[data-slot=lease-period]').count()) === 48);
  const first = await page.locator('[data-slot=lease-period]').first().innerText();
  check('the first period links its bill', /BILL\/2026\/\d{4}/.test(first), first.replace(/\s+/g, ' ').slice(0, 140));
  await shot('lease-02-schedule');

  // ── Disclosures ──
  await page.getByRole('tab', { name: 'Disclosures' }).click();
  await page.locator('[data-slot=lease-disclosures]').waitFor();
  const checks = await page.locator('[data-slot=lease-check]').allInnerTexts();
  check('the lease liabilities and right-of-use assets agree with the ledger', checks.length === 2 && !(await page.locator('[data-slot=lease-check] .text-amber-600').count()), checks.join(' | '));
  const disc = (await api('GET', `/api/leases?view=disclosure&asOf=${AS_OF}`)).json;
  check('the maturity analysis comes to the liability', disc.maturity.total - disc.maturity.interest === disc.liability, `${dollars(disc.maturity.total)} − ${dollars(disc.maturity.interest)}`);
  check('the costs: depreciation, interest and the forklift as short-term rent', disc.costs.depreciation > 0 && disc.costs.interest > 0 && disc.costs.rent === 3 * 65_000, JSON.stringify(disc.costs));
  await shot('lease-03-disclosures');

  // ── The US GAAP statements ──
  const bs = (await api('GET', `/api/reports?report=us-gaap-balance-sheet&to=${AS_OF}`)).json;
  const line = (k) => bs.lines.find((l) => l.key === k)?.currentPaise;
  check('the US GAAP balance sheet has right-of-use assets on their own line', line('rou_assets') === disc.rou, dollars(line('rou_assets') ?? 0));
  check('and the lease liability split: current and non-current', line('lease_liabilities_current') === disc.current && line('lease_liabilities') === disc.nonCurrent,
    `${dollars(line('lease_liabilities_current') ?? 0)} + ${dollars(line('lease_liabilities') ?? 0)}`);
  check('deferred revenue on its line', line('deferred_revenue') > 0, dollars(line('deferred_revenue') ?? 0));
  check('and it balances', bs.balanced === true);
  const cf = (await api('GET', `/api/reports?report=us-gaap-cash-flows&from=2026-01-01&to=${AS_OF}`)).json;
  check('the cash flow statement ties to the change in cash', cf.ties === true);
  const fin = cf.financing.find((l) => l.key === 'finance_lease_principal');
  check('finance-lease principal is in financing activities', fin && fin.currentPaise < 0, fin ? dollars(fin.currentPaise) : 'missing');

  // ── The new-lease form works the liability out as it is typed ──
  await go('/accountant/leases');
  await page.locator('[data-slot=lease-new]').click();
  const dlg = page.locator('[data-slot=lease-dialog]');
  await dlg.waitFor();
  await dlg.locator('[data-slot=lease-term]').fill('24');
  await dlg.locator('input[type=number]').nth(1).fill('1000');
  await dlg.locator('[data-slot=lease-rate]').fill('12');
  await page.waitForTimeout(400);
  const preview = await text('[data-slot=lease-preview]');
  const pv2 = Math.round(100_000 * (1 - 1.01 ** -24) / 0.01 * 1.01);
  check('the form shows the liability as it is typed', preview.includes(dollars(pv2)), `${preview.slice(0, 140)} (expected ${dollars(pv2)})`);
  await dlg.locator('[data-slot=lease-standard]').selectOption('aspe');
  await dlg.locator('[data-slot=lease-class]').selectOption('operating');
  await page.waitForTimeout(300);
  check('an ASPE operating lease is rent', /Off the balance sheet/.test(await text('[data-slot=lease-preview]')));
  await shot('lease-04-new');
  await page.keyboard.press('Escape');

  // ── Revenue recognition ──
  await go('/accountant/revenue-recognition');
  await page.locator('[data-slot=revenue-asof]').fill(AS_OF);
  await page.locator('[data-slot=revenue-row]').first().waitFor();
  await idle(600);
  const rev = (await api('GET', `/api/revenue-schedules?view=list&asOf=${AS_OF}`)).json;
  // The service plan (seed-canada-leases.ts); the franchise fee is spread too (seed-canada-stage5.ts).
  const plan = rev.schedules.find((s) => s.amountPaise === 600_000);
  check('the service plan is spread over twelve months', !!plan && plan.months === 12, `${plan?.months} months of ${dollars(plan?.amountPaise ?? 0)}`);
  check('October and November recognized; the rest deferred', plan.posted === 2 && plan.recognizedPaise + plan.deferredPaise === 600_000, `${dollars(plan.recognizedPaise)} + ${dollars(plan.deferredPaise)}`);
  check('the deferred revenue agrees with the ledger', rev.check.ok === true && /agrees/.test(await text('[data-slot=revenue-check]')));
  check('the next twelve months add up to the current part of what is deferred', rev.waterfall.reduce((t, w) => t + w.amountPaise, 0) === rev.summary.current);
  check('and the US GAAP balance sheet carries the same deferred revenue', line('deferred_revenue') === rev.summary.deferred);
  await page.locator('[data-slot=revenue-row]').filter({ hasText: 'Fleet brake maintenance' }).click();
  check('its months are listed by their days', (await page.locator('[data-slot=revenue-lines] p').count()) === 12);
  await shot('lease-05-revenue');
  // The invoice cannot be voided while its revenue is being spread.
  const voidTry = await api('POST', `/api/invoices/${plan.invoiceId}`, { action: 'void', reason: 'e2e check: must be refused' });
  check('the invoice cannot be voided while its revenue is spread', voidTry.status === 409 && /recognized over time/.test(JSON.stringify(voidTry.json)), `${voidTry.status} ${JSON.stringify(voidTry.json).slice(0, 120)}`);

  check('no page errors', errors.length === 0, errors.slice(0, 4).join(' | '));
} catch (e) {
  check('ran to the end', false, String(e?.message ?? e).slice(0, 300));
  await shot('lease-error').catch(() => {});
} finally {
  console.log(`\n${pass} passed, ${fail} failed`);
  await browser.close();
  process.exit(fail ? 1 : 0);
}
