//   BASE=http://localhost:5101 SHOTS=<folder> node scripts/e2e/stage5.mjs
//
// The Canada checklist's stage 5 (migration 146) as the Canadian demo's user
// sees it (scripts/seed-canada-stage5.ts): the approval matrix — a rule with
// two steps, a bill waiting at step 1, a step taken and the next refused to
// the same person — the contracts with what is left of their value and the
// one within its notice period, the maintenance plans and what is due, the
// franchisee's royalties, and the CRM board with a won deal's quote. It makes
// one draft bill to walk through the matrix and sends it back and deletes it
// again; nothing else is changed.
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
// The refusals probed below (403) are the point; they are not page errors.
page.on('console', (m) => { if (m.type() === 'error' && !/favicon|DevTools|status of 403/i.test(m.text())) errors.push(`console: ${m.text().slice(0, 200)}`); });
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
  const me = (await api('GET', '/api/auth/me')).json;
  const masters = (await api('GET', '/api/masters')).json;
  const branch = masters.branches.find((b) => b.isPrimary) ?? masters.branches[0];

  // ── The approval matrix ──
  await go('/approvals');
  await page.locator('[data-slot=approval-rule-roles]').first().waitFor();
  const roles = await page.locator('[data-slot=approval-rule-roles]').allInnerTexts();
  check('a rule with two steps: accountant, then admin', roles.some((r) => /accountant → (an )?admin/i.test(r)), roles.join(' | '));
  const steps = await page.locator('[data-slot=approval-step]').allInnerTexts();
  check('the seeded racking bill waits at step 1 of 2', steps.some((s) => /step 1 of 2/.test(s)), steps.join(' | '));
  await shot('s5-01-approvals');
  // A bill of our own: submitted, refused to its maker at every step, shown at step 1 of 2, sent back and deleted.
  // (Two other people taking the two steps is in scripts/tests/stage5.test.ts; the demo has one user.)
  const vendor = masters.contacts.find((c) => /Northern Build/.test(c.displayName ?? c.name));
  // Saved as a draft and submitted, as the bill screen does.
  const made = await api('POST', '/api/bills', {
    branchId: branch.id, vendorId: vendor.id, vendorInvoiceNo: `E2E-${Date.now()}`, date: '2026-11-30', dueDate: '2026-12-30', status: 'draft',
    duplicateReason: 'An e2e check of the approval matrix', lines: [{ description: 'E2E matrix check', accountId: masters.accounts.find((a) => a.code === '6600')?.id, qty: 1, ratePaise: 26_000_00 }],
  });
  const billId = made.json?.id;
  const submitted = billId ? await api('POST', '/api/approvals', { action: 'submit', doc: 'bill', id: billId }) : { status: 0 };
  check('a $26,000 bill saved as a draft is submitted for approval', made.status < 300 && submitted.status < 300, `${made.status}/${submitted.status} ${JSON.stringify(made.json).slice(0, 100)}`);
  if (billId) {
    const own = await api('POST', '/api/approvals', { action: 'approve', doc: 'bill', id: billId, note: 'Prices checked' });
    check('whoever submitted it cannot approve it, admin or not', own.status === 403 && /Someone else/.test(JSON.stringify(own.json)), `${own.status} ${JSON.stringify(own.json).slice(0, 100)}`);
    const billView = (await api('GET', `/api/bills/${billId}`)).json;
    check('the bill says it is at step 1 of 2, waiting for an accountant', billView?.approval?.step === 1 && billView?.approval?.of === 2 && billView?.approval?.approverRole === 'accountant', JSON.stringify(billView?.approval));
    const back = await api('POST', '/api/approvals', { action: 'reject', doc: 'bill', id: billId, reason: 'E2E check done' });
    check('its maker can send it back', back.status < 300, String(back.status));
    const del = await api('DELETE', `/api/bills/${billId}?reason=${encodeURIComponent('E2E check done')}`);
    check('and delete it', del.status < 300, String(del.status));
  }

  // ── Contracts ──
  await go('/contracts');
  await page.locator('[data-slot=contracts-asof]').fill('2026-11-30');
  await page.locator('[data-slot=contract-row]').first().waitFor();
  await idle(600);
  const list = (await api('GET', '/api/contracts?view=list&asOf=2026-11-30')).json;
  const fleet = list.contracts.find((c) => /Fleet maintenance/.test(c.title));
  check('the fleet contract is within its 60 days\' notice', fleet && fleet.noticeDue === true && fleet.daysLeft === 31, `${fleet?.daysLeft} days left`);
  // The seed puts Toronto Garage's invoices under it: what they come to, with their HST, is what is used.
  const detail = (await api('GET', `/api/contracts?view=detail&id=${fleet.id}`)).json;
  const invoiced = detail.documents.reduce((t, x) => t + x.totalPaise, 0);
  check('what is used of its $25,000 is the invoices under it, and the rest is left', fleet.documents === 3 && fleet.usedPaise === invoiced && fleet.leftPaise === 25_000_00 - invoiced, `${fleet.documents} invoices, ${dollars(invoiced)} used`);
  check('the notice banner names it', /notice period/.test(await text('[data-slot=contracts-notice]')) && (await text('[data-slot=contracts-notice]')).includes(fleet.number));
  await page.locator('[data-slot=contract-row]').filter({ hasText: 'Fleet maintenance' }).click();
  await page.locator('[data-slot=contract-panel]').waitFor();
  check('its panel lists the three invoices and its history', (await page.locator('[data-slot=contract-docs] tr').count()) === 3 && /Activated/i.test(await text('[data-slot=contract-events]')), `${await page.locator('[data-slot=contract-docs] tr').count()} rows · ${await text('[data-slot=contract-events]')}`);
  await shot('s5-02-contracts');

  // ── Asset maintenance ──
  await go('/accountant/asset-maintenance');
  await page.locator('[data-slot=maintenance-asof]').fill('2026-11-30');
  await page.locator('[data-slot=maintenance-row]').first().waitFor();
  await idle(600);
  const plans = (await api('GET', '/api/asset-maintenance?view=schedule&asOf=2026-11-30')).json.plans;
  const oil = plans.find((p) => /Oil/.test(p.task));
  check('the oil change is due by km: 19,870 due, 18,950 now, 920 to go', oil && oil.nextDueReading === 19_870 && oil.currentReading === 18_950 && oil.left === 920 && oil.state === 'soon', JSON.stringify({ due: oil?.nextDueReading, now: oil?.currentReading, state: oil?.state }));
  const racking = plans.find((p) => /Racking/.test(p.task));
  check('the racking inspection is due in January', racking && racking.nextDueOn === '2027-01-10' && racking.state === 'ok', racking?.nextDueOn);
  check('the banner says one service is due soon', /1 service due or due soon/.test(await text('[data-slot=maintenance-due]')), await text('[data-slot=maintenance-due]'));
  await shot('s5-03-maintenance');

  // ── Franchise ──
  await go('/franchise');
  await page.locator('[data-slot=franchise-asof]').fill('2026-11-30');
  await page.locator('[data-slot=franchise-row]').first().waitFor();
  await idle(600);
  const fr = (await api('GET', '/api/franchise?asOf=2026-11-30')).json.agreements[0];
  // January: 5% of $38,400 = $1,920 royalty, $768 marketing; six months reported, July to November not.
  check('six months reported, with January\'s royalty $1,920', fr.reports.length === 6 && fr.reports[0].royaltyPaise === 1_920_00 && fr.reports[0].marketingPaise === 768_00, `${fr.reports.length} reports, ${dollars(fr.reports[0]?.royaltyPaise ?? 0)}`);
  // November is not over on 30 November: July to October have ended without a report.
  check('July to October are unreported', fr.unreported.length === 4 && fr.unreported[0].start === '2026-07-01', fr.unreported.map((u) => u.start).join(','));
  check('the initial fee is invoiced and spread over the term', !!fr.feeInvoice, fr.feeInvoice);
  const rev = (await api('GET', '/api/revenue-schedules?view=list&asOf=2026-11-30')).json;
  check('its revenue schedule runs 60 months', rev.schedules.some((s) => s.months === 60 && s.amountPaise === 40_000_00));
  check('the year\'s royalties add up', fr.yearToDate.royaltyPaise === [38_400, 41_200, 47_900, 52_300, 49_800, 55_100].reduce((t, s) => t + Math.round(s * 100 * 0.05), 0), dollars(fr.yearToDate.royaltyPaise));
  await shot('s5-04-franchise');

  // ── CRM ──
  await go('/crm');
  await page.locator('[data-slot=crm-deal]').first().waitFor();
  await idle(600);
  const pipe = (await api('GET', '/api/crm')).json;
  check('four open deals on the board', (await page.locator('[data-slot=crm-deal]').count()) === 4 && pipe.summary.open === 4, `${pipe.summary.open} open`);
  const won = pipe.deals.find((d) => d.stage === 'won');
  check('the won deal has its quote', won && won.estimate && /^EST\//.test(won.estimate.number), won?.estimate?.number);
  check('the synced HubSpot deal is on the board with its contact', pipe.deals.some((d) => d.source === 'hubspot' && d.externalRef === 'D-7781' && /Lakeshore/.test(d.contact ?? '')));
  check('a win rate of 50%: one won, one lost', pipe.summary.winRate === 50, String(pipe.summary.winRate));
  await shot('s5-05-crm');

  // ── The menu ──
  const nav = await text('aside');
  check('the Sales menu has CRM, Contracts and Franchise', /CRM/.test(nav) && /Contracts/.test(nav) && /Franchise/.test(nav));

  check('no page errors', errors.length === 0, errors.slice(0, 4).join(' | '));
} catch (e) {
  check('ran to the end', false, String(e?.message ?? e).slice(0, 300));
  await shot('s5-error').catch(() => {});
} finally {
  console.log(`\n${pass} passed, ${fail} failed`);
  await browser.close();
  process.exit(fail ? 1 : 0);
}
