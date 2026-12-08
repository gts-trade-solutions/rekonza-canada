//   BASE=http://localhost:5101 SHOTS=<folder> node scripts/e2e/canada-payroll.mjs
//
// Canadian payroll (migration 141) as its user sees it, in the seeded demo
// Maple Leaf Auto Parts Inc. (scripts/seed-canada.ts, seed-canada-payroll.ts):
// the Payroll menu; the ten pay runs and one run's lines, whose net pay is its
// gross less every deduction; a new run prepared, an hourly employee's hours
// changed and the run worked out again, then the draft deleted; the
// employees with their SINs masked; the remittances, November's still due;
// the T4 slips and Summary; Tom Baker's Record of Employment.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE || 'http://localhost:5101';
const SHOTS = process.env.SHOTS || path.join(process.cwd(), 'shots');
const EMAIL = process.env.EMAIL || 'canada.demo@example.com';
const PASSWORD = process.env.PASSWORD || 'Rekonza@2026';
mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 } });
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
const dollars = (s) => Number(String(s).replace(/[^\d.-]/g, ''));
const api = (method, url, body) => page.evaluate(async ([m, u, b]) => {
  const r = await fetch(u, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
}, [method, url, body]);

try {
  await go('/login');
  await page.locator('#email').fill(EMAIL);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('button[type=submit]').click();
  await page.waitForURL(/\/(dashboard|change-password|two-step-setup)/, { timeout: 120000 });
  check('signed in to the Canadian company', true);

  // ── Pay runs ──
  await go('/payroll/canada');
  await page.locator('[data-slot="ca-run-row"]').first().waitFor({ timeout: 60000 });
  // The Payroll group is open now, on one of its own pages.
  const nav = await text('aside');
  check('the menu has Canadian Payroll: Pay Runs, Remittances, T4 Slips', /Pay Runs/.test(nav) && /Remittances/.test(nav) && /T4 Slips/.test(nav), nav.slice(0, 160));
  check('and not India\'s Form 16 or Full & Final', !/Form 16|Full & Final/.test(nav));
  check('the ten seeded pay runs are listed', (await page.locator('[data-slot="ca-run-row"]').count()) === 10, String(await page.locator('[data-slot="ca-run-row"]').count()));
  await page.locator('[data-slot="ca-run-detail"]').waitFor({ timeout: 60000 });
  await idle(600);
  const sarah = page.locator('[data-slot="ca-run-line"][data-employee="MLA-01"] td');
  const cells = await sarah.allInnerTexts();
  const gross = dollars(cells[7]), deductions = [8, 9, 10, 11, 12].map((i) => dollars(cells[i])), net = dollars(cells[13]);
  check('Sarah Chen, Ontario, $68,000 a year: $2,615.38 a pay', Math.abs(gross - 2615.38) < 0.005, cells[7]);
  check('her net pay is her gross less CPP, EI and both taxes', Math.abs(gross - deductions.reduce((a, b) => a + b, 0) - net) < 0.011, `${gross} − ${deductions.join(' − ')} = ${net}`);
  const marc = await page.locator('[data-slot="ca-run-line"][data-employee="MLA-02"] td').allInnerTexts();
  check('Marc Tremblay is paid in Quebec, with QPIP', marc[1] === 'QC' && dollars(marc[10]) > 0, `${marc[1]} QPIP ${marc[10]}`);
  check('the employer\'s share and cost are stated', /The employer adds \$[\d,.]+ .* for a cost of \$[\d,.]+/.test(await text('[data-slot="ca-run-employer"]')));
  await shot('pay-01-run');

  // ── A new run: prepared, an hourly employee's hours changed, worked out again, deleted ──
  await page.locator('[data-slot="ca-run-paydate"]').fill('2026-12-04');
  await page.locator('[data-slot="ca-run-prepare"]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-slot="ca-run-row"]').length === 11, null, { timeout: 60000 });
  await idle(1000);
  const head = await text('[data-slot="ca-run-detail"]');
  check('the next run follows on: 15 to 28 November, paid 4 December, a draft', /2026-11-15 to 2026-11-28/.test(head) && /2026-12-04/.test(head) && /draft/i.test(head), head.slice(0, 110));
  check('Tom Baker, who left in October, is not on it', !(await page.locator('[data-slot="ca-run-line"][data-employee="MLA-05"]').count()));
  const jordan = () => page.locator('[data-slot="ca-run-line"][data-employee="MLA-03"] td');
  const before = dollars((await jordan().allInnerTexts())[7]);
  check('Jordan Smith, 80 hours at $24 with 4% vacation pay: $1,996.80', Math.abs(before - 1996.80) < 0.005, String(before));
  await page.getByLabel('Jordan Smith hours').fill('88');
  await page.locator('[data-slot="ca-run-recalc"]').click();
  await idle(1500);
  const after = dollars((await jordan().allInnerTexts())[7]);
  check('88 hours typed and the run worked out again: $2,196.48', Math.abs(after - 2196.48) < 0.005, String(after));
  await shot('pay-02-new-run');
  const runs = (await api('GET', '/api/payroll/canada?view=runs')).json?.runs ?? [];
  const draft = runs.find((r) => r.status === 'draft');
  const del = draft ? await api('POST', '/api/payroll/canada', { action: 'delete', runId: Number(draft.id) }) : { status: 0 };
  check('the draft is deleted again', del.status === 200, String(del.status));

  // ── Employees ──
  await go('/payroll/canada?tab=employees');
  await page.locator('[data-slot="ca-employee-row"]').first().waitFor({ timeout: 60000 });
  const emps = await page.locator('[data-slot="ca-employee-row"]').allInnerTexts();
  check('five employees, their SINs shown only by the last three digits', emps.length === 5 && emps.every((e) => /\*\*\* \*\*\* \d{3}/.test(e)), String(emps.length));
  check('Tom Baker shows the day he left', emps.some((e) => /Tom Baker/.test(e) && /left 2026-10-17/.test(e)));
  await page.locator('[data-slot="ca-employee-row"]').filter({ hasText: 'Emily Wong' }).click();
  await idle(400);
  check('an employee opens in the form', (await page.locator('[data-slot="ca-emp-name"]').inputValue()) === 'Emily Wong' && (await page.locator('[data-slot="ca-emp-province"]').inputValue()) === 'BC');
  await shot('pay-03-employees');

  // ── Remittances ──
  await go('/payroll/canada?tab=remittances');
  await page.locator('[data-slot="ca-year"]').selectOption('2026');
  await page.locator('[data-slot="ca-remittance-row"]').first().waitFor({ timeout: 60000 });
  await idle(600);
  const rows = await page.locator('[data-slot="ca-remittance-row"]').allInnerTexts();
  check('a remittance for each month to the CRA and to Revenu Québec', rows.length === 10, String(rows.length));
  // A row starts with its month; October's are due in November, so match the start only.
  const nov = rows.filter((r) => r.startsWith('2026-11'));
  check('November\'s are due on 15 December and not yet paid', nov.length === 2 && nov.every((r) => /2026-12-15/.test(r) && /Record payment/.test(r)), nov.join(' | ').slice(0, 160));
  check('July to October are paid', rows.filter((r) => !r.startsWith('2026-11')).every((r) => /2026-\d\d-10/.test(r)));
  await shot('pay-04-remittances');

  // ── T4 ──
  await go('/payroll/canada?tab=t4');
  await page.locator('[data-slot="ca-year"]').selectOption('2026');
  await page.locator('[data-slot="ca-t4-row"]').first().waitFor({ timeout: 60000 });
  await idle(600);
  check('a T4 slip for each of the five employees', (await page.locator('[data-slot="ca-t4-row"]').count()) === 5);
  const summary = await text('[data-slot="ca-t4-summary"]');
  check('the T4 Summary shows the balance still due (November\'s remittance)', /Balance due \$[\d,]+\.\d\d/.test(summary), summary.slice(0, 160));
  const t4 = (await api('GET', '/api/payroll/canada?view=t4&year=2026')).json;
  const due = (await api('GET', '/api/payroll/canada?view=remittances&year=2026')).json.remittances.filter((r) => r.authority === 'CRA' && !r.paid).reduce((t, r) => t + r.totalPaise, 0);
  check('and that balance is exactly November\'s CRA remittance', t4.summary.difference === due, `${t4.summary.difference} vs ${due}`);
  const quebec = t4.slips.find((s) => s.province === 'QC');
  check('the Quebec employee\'s T4 has QPP (box 17) and QPIP (box 55), no CPP', quebec && quebec.box16 === 0 && quebec.box17 > 0 && quebec.box55 > 0);
  await shot('pay-05-t4');

  // ── RL-1 (Revenu Québec) ──
  await go('/payroll/canada?tab=rl1');
  await page.locator('[data-slot="ca-year"]').selectOption('2026');
  await page.locator('[data-slot="ca-rl1-row"]').first().waitFor({ timeout: 60000 });
  await idle(600);
  const rlRows = await page.locator('[data-slot="ca-rl1-row"]').allInnerTexts();
  check('an RL-1 for the one employee working in Quebec', rlRows.length === 1 && /Marc Tremblay/.test(rlRows[0]), rlRows.join(' | ').slice(0, 120));
  const rl1 = (await api('GET', '/api/payroll/canada?view=rl1&year=2026')).json;
  const m = rl1.slips[0];
  check('its boxes are the T4\'s Quebec figures: A = 14, B.A = 17, B.B = 17A, H = 55', m && quebec && m.boxA === quebec.box14 && m.boxBA === quebec.box17 && m.boxBB === quebec.box17A && m.boxH === quebec.box55,
    m ? `A ${m.boxA} B.A ${m.boxBA} H ${m.boxH}` : 'no slip');
  check('box E holds the Quebec tax, which the T4 leaves out', m && m.boxE > 0);
  const rqDue = (await api('GET', '/api/payroll/canada?view=remittances&year=2026')).json.remittances.filter((r) => r.authority === 'RQ' && !r.paid).reduce((t, r) => t + r.totalPaise, 0);
  check('of the RLZ-1.S source deductions, what is left is exactly what is still to remit to Revenu Québec', rl1.summary.deductions - rl1.summary.deductionsRemitted === rqDue, `${rl1.summary.deductions - rl1.summary.deductionsRemitted} vs ${rqDue}`);
  const et = (await api('GET', '/api/payroll/canada?view=employer-taxes&year=2026')).json;
  const etOwed = (k) => et.taxes.find((t) => t.key === k)?.owedPaise ?? 0;
  const E = rl1.summary.employer;
  check('its employer contributions are the Employer taxes tab’s: HSF, CNT and WSDRF', E && E.hsf === etOwed('hsf') && E.cnt === etOwed('cnt') && E.wsdrf === etOwed('wsdrf') && E.hsf > 0, E ? `HSF ${E.hsf} vs ${etOwed('hsf')}, CNT ${E.cnt} vs ${etOwed('cnt')}` : 'none');
  check('and the balance due adds what of them is unpaid', E && rl1.summary.difference === rqDue + E.total - E.paid, E ? `${rl1.summary.difference} vs ${rqDue} + ${E.total} - ${E.paid}` : 'none');
  check('the summary on screen shows the employer contributions', /Health Services Fund: [\d.]+% of \$[\d,]+\.\d\d/.test(await text('[data-slot="ca-rl1-summary"]')));
  check('due the last day of February', rl1.dueDate === '2027-02-28', rl1.dueDate);
  await shot('pay-05b-rl1');

  // ── Record of Employment ──
  await go('/payroll/canada?tab=roe');
  await page.locator('[data-slot="ca-roe-employee"]').waitFor({ timeout: 60000 });
  const tom = await page.locator('[data-slot="ca-roe-employee"] option').filter({ hasText: 'Tom Baker' }).getAttribute('value');
  await page.locator('[data-slot="ca-roe-employee"]').selectOption(tom);
  await page.locator('[data-slot="ca-roe"]').waitFor({ timeout: 60000 });
  await idle(600);
  const roe = await text('[data-slot="ca-roe"]');
  check('Tom Baker\'s ROE: 640 insurable hours over eight pays', /640/.test(await text('[data-slot="ca-roe-15a"]')), await text('[data-slot="ca-roe-15a"]'));
  check('insurable earnings $13,977.60 (8 × $1,747.20)', /\$13,977\.60/.test(await text('[data-slot="ca-roe-15b"]')), await text('[data-slot="ca-roe-15b"]'));
  check('reason E, quit; nothing missing', /E · Quit/.test(roe) && !(await page.locator('[data-slot="ca-roe-missing"]').count()));
  await shot('pay-06-roe');
} catch (e) {
  check('the run finished without an exception', false, e instanceof Error ? e.message.split('\n')[0] : String(e));
  await shot('pay-failure').catch(() => {});
}

check('no page errors, console errors or server errors', errors.length === 0, errors.slice(0, 5).join(' | '));
console.log(`\n${pass} passed, ${fail} failed`);
await browser.close();
process.exit(fail ? 1 : 0);
