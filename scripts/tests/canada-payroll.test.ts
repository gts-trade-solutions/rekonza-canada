// Canadian payroll (migration 141): the deductions on a pay follow the CRA's
// Payroll Deductions Formulas; a pay run posts a balanced entry; the year's
// maximums stop the contributions; remittances, T4 slips and the Record of
// Employment add up from the same lines.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/canada-payroll.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { payEmployerTax } from '../../lib/server/payroll/canada-employer-taxes';
import { CA_YEARS, caYear, caTableNotes } from '../../lib/payroll/canada-rates';
import { computeCaPay, federalBasicAmount, nextPeriod, periodContaining, remittanceDueDate, sinProblem, maskSin } from '../../lib/payroll/canada';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { createBankAccount } from '../../lib/server/services/banking';
import {
  caRunDetail, createCaEmployee, deleteCaRun, listCaRuns, payCaRun, postCaRun, prepareCaRun, recordOfEmployment, recordRemittance,
  remittancesDue, reopenCaRun, rl1Slips, t4Slips, updateCaEmployee,
} from '../../lib/server/payroll/canada-payroll';

const none = { cppCents: 0, cpp2Cents: 0, eiCents: 0, qpipCents: 0, pensionableCents: 0 };

// ── The tables ──────────────────────────────────────────────────────────────

test('every constant K agrees with its thresholds and rates, to the dollar', () => {
  for (const y of CA_YEARS) {
    const tables = [['federal', y.federal] as const, ...Object.entries(y.provinces)];
    for (const [name, t] of tables) {
      assert.equal(t.thresholds.length, t.rates.length, `${y.year} ${name}: a rate for each threshold`);
      assert.equal(t.thresholds.length, t.constants.length, `${y.year} ${name}: a constant for each threshold`);
      let k = 0;
      for (let i = 1; i < t.thresholds.length; i++) {
        assert.ok(t.thresholds[i] > t.thresholds[i - 1], `${y.year} ${name}: thresholds rise`);
        assert.ok(t.rates[i] > t.rates[i - 1], `${y.year} ${name}: rates rise`);
        k += (t.rates[i] - t.rates[i - 1]) * t.thresholds[i];
        assert.ok(Math.abs(k - t.constants[i]) <= 1, `${y.year} ${name} row ${i + 1}: K printed ${t.constants[i]}, worked out ${k.toFixed(2)}`);
      }
    }
    // The maximums are the rates on the earnings they stop at.
    for (const [name, p] of [['CPP', y.cpp], ['QPP', y.qpp]] as const) {
      assert.ok(Math.abs((p.ympe - p.exemption) * p.rate - p.max) < 0.005, `${y.year} ${name} maximum`);
      assert.ok(Math.abs((p.ympe - p.exemption) * p.baseRate - p.maxBase) < 0.005, `${y.year} ${name} base maximum`);
      assert.ok(Math.abs((p.yampe - p.ympe) * p.rate2 - p.max2) < 0.005, `${y.year} ${name} second maximum`);
    }
    assert.ok(Math.abs(y.ei.mie * y.ei.rate - y.ei.max) < 0.005, `${y.year} EI maximum`);
    assert.ok(Math.abs(y.ei.mie * y.ei.quebecRate - y.ei.quebecMax) < 0.005, `${y.year} Quebec EI maximum`);
    assert.ok(Math.abs(y.qpip.mie * y.qpip.rate - y.qpip.max) < 0.005, `${y.year} QPIP maximum`);
    assert.ok(Math.abs(y.qpip.mie * y.qpip.employerRate - y.qpip.maxEmployer) < 0.005, `${y.year} QPIP employer maximum`);
  }
  assert.equal(caYear(2026).year, 2026);
  assert.equal(caYear(2027).cpp.rate, 0.0575, 'the base CPP rate falls in 2027');
  assert.equal(caYear(2030).year, 2027, 'a later year uses the latest table');
  assert.match(caTableNotes(2030, false)[0], /2027's rates/);
  assert.match(caTableNotes(2027, true)[0], /Revenu Québec's 2026 table/);
  assert.deepEqual(caTableNotes(2026, true), []);
});

// ── One pay, worked out by hand ─────────────────────────────────────────────

test('Ontario, $2,000 every two weeks, 2026: CPP, EI and tax as the formulas give them', () => {
  // CPP  = 5.95% × (2,000 − 134.61) = 110.99      EI = 1.63% × 2,000 = 32.60
  // F5   = 110.99 × (1 ÷ 5.95) = 18.65            A  = 26 × (2,000 − 18.65) = 51,515.00
  // fed  : 14% × 51,515.00 − 14% × 16,452 − K2 (336.10 + 118.66) − 14% × 1,501 = 4,243.91 → 163.23 a pay
  // Ont. : 5.05% × 51,515.00 − 5.05% × 12,989 − K2P (121.24 + 42.80) = 1,781.53; health premium 600 → 2,381.53 → 91.60 a pay
  const r = computeCaPay({ year: 2026, province: 'ON', periods: 26, grossCents: 2_000_00, pensionableCents: 2_000_00, insurableCents: 2_000_00, ytd: none });
  assert.equal(r.cppCents, 110_99);
  assert.equal(r.cpp2Cents, 0);
  assert.equal(r.eiCents, 32_60);
  assert.equal(r.qpipCents, 0);
  assert.ok(Math.abs(r.annualIncome - 51_515.0) < 0.05, String(r.annualIncome));
  assert.equal(r.federalTaxCents, 163_23);
  assert.equal(r.provincialTaxCents, 91_60);
  assert.equal(r.employerCppCents, 110_99, 'the employer pays the same CPP');
  assert.equal(r.employerEiCents, 45_64, 'and 1.4 times the EI');
});

test('the year\'s maximums stop CPP and EI, and CPP2 starts above the maximum pensionable earnings', () => {
  // $8,000 a month in 2026: by the tenth pay 72,000 has been paid; the YMPE is 74,600 and the YAMPE 85,000.
  const before = { cppCents: 4_100_00, cpp2Cents: 0, eiCents: 1_100_00, qpipCents: 0, pensionableCents: 72_000_00 };
  const r = computeCaPay({ year: 2026, province: 'AB', periods: 12, grossCents: 8_000_00, pensionableCents: 8_000_00, insurableCents: 8_000_00, ytd: before });
  assert.equal(r.cppCents, 130_45, 'only what is left of the 4,230.45 maximum');
  assert.equal(r.eiCents, 23_07, 'only what is left of the 1,123.07 maximum');
  assert.equal(r.cpp2Cents, 216_00, '4% of the 5,400 above 74,600');
  const after = { cppCents: 4_230_45, cpp2Cents: 416_00, eiCents: 1_123_07, qpipCents: 0, pensionableCents: 96_000_00 };
  const done = computeCaPay({ year: 2026, province: 'AB', periods: 12, grossCents: 8_000_00, pensionableCents: 8_000_00, insurableCents: 8_000_00, ytd: after });
  assert.equal(done.cppCents + done.cpp2Cents + done.eiCents, 0, 'nothing more once the maximums are reached');
  assert.ok(done.federalTaxCents > r.federalTaxCents - 50_00, 'tax goes on');
});

test('Quebec: QPP, the lower EI rate, QPIP, the federal abatement and Quebec\'s own tax', () => {
  // QPP = 6.30% × (2,000 − 134.61) = 117.52; EI = 1.30% × 2,000 = 26.00; QPIP = 0.430% × 2,000 = 8.60.
  const r = computeCaPay({ year: 2026, province: 'QC', periods: 26, grossCents: 2_000_00, pensionableCents: 2_000_00, insurableCents: 2_000_00, ytd: none });
  assert.equal(r.cppCents, 117_52);
  assert.equal(r.eiCents, 26_00);
  assert.equal(r.qpipCents, 8_60);
  assert.equal(r.employerQpipCents, 12_04, '0.602% for the employer');
  // Quebec tax: I = 26 × (2,000 − 55.77 worker deduction − 18.65 additional QPP) = 50,064.99;
  // Y = 14% × 50,064.99 − 14% × 18,952 = 4,355.82 → 167.53 a pay.
  assert.equal(r.provincialTaxCents, 167_53);
  const on = computeCaPay({ year: 2026, province: 'ON', periods: 26, grossCents: 2_000_00, pensionableCents: 2_000_00, insurableCents: 2_000_00, ytd: none });
  assert.ok(r.federalTaxCents < on.federalTaxCents * 0.87, 'federal tax is abated by 16.5% in Quebec');
});

test('the provinces\' own steps: BC\'s reduction, Ontario\'s surtax, Alberta\'s and Yukon\'s credits', () => {
  const pay = (province: 'BC' | 'ON' | 'AB' | 'YT' | 'MB', gross: number, year = 2026) =>
    computeCaPay({ year, province, periods: 12, grossCents: gross, pensionableCents: gross, insurableCents: gross, ytd: none });
  assert.equal(pay('BC', 1_800_00).provincialTaxCents, 0, 'a low BC income is relieved of its tax by the reduction');
  assert.ok(pay('BC', 5_000_00).provincialTaxCents > 0);
  const high = pay('ON', 20_000_00);
  const mid = pay('ON', 6_000_00);
  assert.ok(high.provincialTaxCents / 20_000_00 > mid.provincialTaxCents / 6_000_00, 'the surtax bites at high Ontario incomes');
  assert.ok(pay('AB', 3_000_00).provincialTaxCents >= 0);
  assert.ok(pay('YT', 6_000_00).provincialTaxCents > 0);
  // Manitoba: no basic amount at all above $400,000.
  assert.ok(pay('MB', 40_000_00).provincialTaxCents > 0);
  // A claim amount from the TD1 replaces the basic one; extra tax is added.
  const claimed = computeCaPay({ year: 2026, province: 'ON', periods: 26, grossCents: 2_000_00, pensionableCents: 2_000_00, insurableCents: 2_000_00, ytd: none, td1FederalCents: 30_000_00, extraTaxCents: 25_00 });
  assert.equal(claimed.federalTaxCents, Math.round((4_243.91 - 0.14 * (30_000 - 16_452)) / 26 * 100) + 25_00);
  // CPP- and EI-exempt pay has neither.
  const exempt = computeCaPay({ year: 2026, province: 'ON', periods: 26, grossCents: 2_000_00, pensionableCents: 0, insurableCents: 0, ytd: none });
  assert.equal(exempt.cppCents + exempt.eiCents, 0);
  assert.equal(Math.round(federalBasicAmount(caYear(2026), 300_000)), 14_829, 'the federal basic amount is lower for a high income');
});

test('pay periods, remittance dates and the SIN check', () => {
  assert.deepEqual(nextPeriod('biweekly', '2026-11-14'), { start: '2026-11-15', end: '2026-11-28' });
  assert.deepEqual(nextPeriod('semimonthly', '2026-11-15'), { start: '2026-11-16', end: '2026-11-30' });
  assert.deepEqual(nextPeriod('monthly', '2026-11-30'), { start: '2026-12-01', end: '2026-12-31' });
  assert.deepEqual(periodContaining('semimonthly', '2026-02-20'), { start: '2026-02-16', end: '2026-02-28' });
  assert.equal(periodContaining('weekly', '2026-12-01').end, '2026-12-05', 'weeks end on Saturday');
  assert.equal(remittanceDueDate('2026-11'), '2026-12-15');
  assert.equal(remittanceDueDate('2026-12'), '2027-01-15');
  assert.equal(sinProblem('046 454 286'), null, 'the CRA\'s specimen SIN passes its check digit');
  assert.match(sinProblem('046 454 287')!, /check digit/);
  assert.match(sinProblem('12345')!, /nine digits/);
  assert.equal(maskSin('046454286'), '*** *** 286');
});

// ── A Canadian company's pay runs ───────────────────────────────────────────


interface PayFx { trx: Trx; orgId: number; branchId: number; bank: number; acc: Record<string, number> }

async function payrollCo(fn: (f: PayFx) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'Payroll Test Ltd', email: `pay-${stamp}@example.ca`, country: 'CA', gstRegistrationType: 'regular' },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: `${stamp.slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Admin', email: `pay-admin-${stamp}@example.ca`, password: 'Maple@2026Test' },
      });
      const bank = await createBankAccount(trx, created.orgId, null, { kind: 'bank', name: 'Payroll Chequing' });
      await fn({ trx, orgId: created.orgId, branchId: Object.values(created.branches)[0], bank: bank.id, acc: await accountIds(trx, created.orgId) as Record<string, number> });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const employee = (f: PayFx, code: string, extra: Partial<Parameters<typeof createCaEmployee>[2]> = {}) => createCaEmployee(f.trx, f.orgId, {
  branchId: f.branchId, code, name: `Employee ${code}`, dateOfJoining: '2026-01-01', sin: '046454286',
  payFrequency: 'biweekly', payType: 'salary', annualSalaryPaise: 52_000_00, ...extra,
});

test('a pay run is prepared, posted with a balanced entry, and paid', async () => {
  await payrollCo(async (f) => {
    const ann = await employee(f, 'E1');
    const quebec = await employee(f, 'E2', { province: 'QC' });
    const hourly = await employee(f, 'E3', { payType: 'hourly', annualSalaryPaise: null, hourlyRatePaise: 25_00, hoursPerPeriod: 80, vacationPct: 4 });
    await employee(f, 'E4', { payFrequency: 'monthly' });
    const { runId } = await prepareCaRun(f.trx, f.orgId, null, { frequency: 'biweekly', payDate: '2026-11-20', periodStart: '2026-11-01', periodEnd: '2026-11-14' });
    const d = await caRunDetail(f.trx, f.orgId, runId);
    assert.equal(d.lines.length, 3, 'only the biweekly employees');
    const on = d.lines.find((l) => l.employeeId === String(ann))!;
    assert.equal(on.grossPaise, 2_000_00);
    assert.equal(on.cppPaise, 110_99);
    assert.equal(on.eiPaise, 32_60);
    assert.equal(on.federalTaxPaise, 163_23);
    assert.equal(on.provincialTaxPaise, 91_60);
    assert.equal(on.netPaise, 2_000_00 - 110_99 - 32_60 - 163_23 - 91_60);
    const qc = d.lines.find((l) => l.employeeId === String(quebec))!;
    assert.equal(qc.province, 'QC');
    assert.equal(qc.qpipPaise, 8_60);
    const h = d.lines.find((l) => l.employeeId === String(hourly))!;
    assert.equal(h.regularPaise, 2_000_00, '80 hours at $25');
    assert.equal(h.vacationPaise, 80_00, '4% vacation pay');
    assert.equal(h.grossPaise, 2_080_00);

    // Hours typed on the line are kept when the run is worked out again.
    await prepareCaRun(f.trx, f.orgId, null, { frequency: 'biweekly', payDate: '2026-11-20', runId, inputs: { [hourly]: { hours: 84, overtimePaise: 150_00 } } });
    await prepareCaRun(f.trx, f.orgId, null, { frequency: 'biweekly', payDate: '2026-11-20', runId });
    const again = (await caRunDetail(f.trx, f.orgId, runId)).lines.find((l) => l.employeeId === String(hourly))!;
    assert.equal(again.hours, 84);
    assert.equal(again.grossPaise, 84 * 25_00 + 150_00 + Math.round((84 * 25_00 + 150_00) * 0.04));

    const entryId = await postCaRun(f.trx, f.orgId, null, runId);
    const lines = await f.trx.selectFrom('journal_lines').select(['account_id', 'debit', 'credit']).where('entry_id', '=', entryId).execute();
    const dr = lines.reduce((t, l) => t + Math.round(Number(l.debit) * 100), 0);
    const cr = lines.reduce((t, l) => t + Math.round(Number(l.credit) * 100), 0);
    assert.equal(dr, cr, 'the entry balances');
    const t = (await caRunDetail(f.trx, f.orgId, runId)).totals;
    const credit = (code: string) => lines.filter((l) => l.account_id === f.acc[code]).reduce((x, l) => x + Math.round(Number(l.credit) * 100), 0);
    assert.equal(credit(CODE.SALARIES_PAYABLE), t.netPaise);
    assert.equal(credit(CODE.TDS_PAYABLE), t.federalTaxPaise + t.provincialTaxPaise);
    assert.equal(dr, t.costPaise, "gross pay plus the employer's share");

    await payCaRun(f.trx, f.orgId, null, runId, { bankAccountId: f.bank, date: '2026-11-20' });
    assert.equal((await listCaRuns(f.trx, f.orgId))[0].status, 'paid');
    await assert.rejects(deleteCaRun(f.trx, f.orgId, runId), /Only a draft/);
    await reopenCaRun(f.trx, f.orgId, null, runId, 'A wrong hour count');
    assert.equal((await listCaRuns(f.trx, f.orgId))[0].status, 'draft');
  });
});

test("the year's maximums carry from one run to the next, and stop at a new year", async () => {
  await payrollCo(async (f) => {
    await employee(f, 'HI', { payFrequency: 'monthly', annualSalaryPaise: 120_000_00, province: 'AB' });
    let cpp = 0, ei = 0, cpp2 = 0;
    for (let m = 1; m <= 12; m++) {
      const end = new Date(Date.UTC(2026, m, 0)).toISOString().slice(0, 10);
      const { runId } = await prepareCaRun(f.trx, f.orgId, null, { frequency: 'monthly', payDate: end, periodStart: `2026-${String(m).padStart(2, '0')}-01`, periodEnd: end });
      await postCaRun(f.trx, f.orgId, null, runId);
      const l = (await caRunDetail(f.trx, f.orgId, runId)).lines[0];
      cpp += l.cppPaise; ei += l.eiPaise; cpp2 += l.cpp2Paise;
    }
    assert.equal(cpp, 4_230_45, 'CPP stops at the 2026 maximum');
    assert.equal(cpp2, 416_00, 'CPP2 stops at its maximum');
    assert.equal(ei, 1_123_07, 'EI stops at its maximum');
    // January 2027 starts again, at 2027's rates.
    const { runId } = await prepareCaRun(f.trx, f.orgId, null, { frequency: 'monthly', payDate: '2027-01-29', periodStart: '2027-01-01', periodEnd: '2027-01-31' });
    const jan = (await caRunDetail(f.trx, f.orgId, runId)).lines[0];
    assert.equal(jan.cppPaise, Math.round(0.0575 * (10_000 - Math.floor((3_500 / 12) * 100) / 100) * 100), 'CPP from zero, at 5.75%');
    const slips = await t4Slips(f.trx, f.orgId, 2026);
    assert.equal(slips.slips.length, 1);
    const s = slips.slips[0];
    assert.equal(s.box14, 120_000_00);
    assert.equal(s.box16, 4_230_45);
    assert.equal(s.box16A, 416_00);
    assert.equal(s.box18, 1_123_07);
    assert.equal(s.box24, 68_900_00, 'insurable earnings stop at the maximum');
    assert.equal(s.box26, 85_000_00, 'pensionable earnings stop at the additional maximum (YAMPE), as CPP2 is worked out up to it');
    assert.equal(s.sinMasked, '*** *** 286');
  });
});

test('remittances: CPP, EI and tax to the CRA; QPP, QPIP and Quebec tax to Revenu Québec', async () => {
  await payrollCo(async (f) => {
    await employee(f, 'ON1');
    await employee(f, 'QC1', { province: 'QC' });
    const { runId } = await prepareCaRun(f.trx, f.orgId, null, { frequency: 'biweekly', payDate: '2026-10-16', periodStart: '2026-09-27', periodEnd: '2026-10-10' });
    await postCaRun(f.trx, f.orgId, null, runId);
    const d = await caRunDetail(f.trx, f.orgId, runId);
    const on = d.lines.find((l) => l.province === 'ON')!, qc = d.lines.find((l) => l.province === 'QC')!;
    const due = await remittancesDue(f.trx, f.orgId, 2026);
    const cra = due.find((x) => x.authority === 'CRA')!, rq = due.find((x) => x.authority === 'RQ')!;
    assert.equal(cra.dueDate, '2026-11-15');
    assert.equal(cra.pensionPaise, 2 * on.cppPaise, 'CPP, both shares, Ontario only');
    assert.equal(cra.insurancePaise, on.eiPaise + on.employerEiPaise + qc.eiPaise + qc.employerEiPaise, 'EI for both');
    assert.equal(cra.incomeTaxPaise, on.federalTaxPaise + on.provincialTaxPaise + qc.federalTaxPaise, 'federal tax for both, Ontario tax');
    assert.equal(rq.pensionPaise, 2 * qc.cppPaise, 'QPP, both shares');
    assert.equal(rq.insurancePaise, qc.qpipPaise + qc.employerQpipPaise, 'QPIP, both shares');
    assert.equal(rq.incomeTaxPaise, qc.provincialTaxPaise, 'Quebec tax');
    await recordRemittance(f.trx, f.orgId, null, { authority: 'CRA', period: '2026-10', bankAccountId: f.bank, paidOn: '2026-11-10' });
    await recordRemittance(f.trx, f.orgId, null, { authority: 'RQ', period: '2026-10', bankAccountId: f.bank, paidOn: '2026-11-10' });
    await assert.rejects(recordRemittance(f.trx, f.orgId, null, { authority: 'CRA', period: '2026-10', bankAccountId: f.bank, paidOn: '2026-11-10' }), /already recorded/);
    const bal = async (code: string) => {
      const r = await f.trx.selectFrom('journal_lines').select((eb) => [eb.fn.sum<string>('credit').as('c'), eb.fn.sum<string>('debit').as('d')])
        .where('account_id', '=', f.acc[code]).executeTakeFirst();
      return Math.round((Number(r?.c ?? 0) - Number(r?.d ?? 0)) * 100);
    };
    for (const code of [CODE.PF_PAYABLE, CODE.ESI_PAYABLE, CODE.PT_PAYABLE, CODE.TDS_PAYABLE]) assert.equal(await bal(code), 0, `${code} cleared`);
    const t4 = await t4Slips(f.trx, f.orgId, 2026);
    const q = t4.slips.find((x) => x.province === 'QC')!;
    assert.equal(q.box16, 0, 'a Quebec employee has no CPP');
    assert.equal(q.box17, qc.cppPaise, 'QPP in box 17');
    assert.equal(q.box55, qc.qpipPaise, 'QPIP in box 55');
    assert.equal(t4.summary.difference, 0, 'the T4 Summary agrees with what was remitted to the CRA');
  });
});

test('the RL-1 gives the year of an employee in Quebec: QPP in B.A and B.B, Quebec tax in E, QPIP in H, the salaries capped', async () => {
  await payrollCo(async (f) => {
    await employee(f, 'QHI', { payFrequency: 'monthly', annualSalaryPaise: 120_000_00, province: 'QC' });
    await employee(f, 'ON2', { payFrequency: 'monthly', annualSalaryPaise: 60_000_00, province: 'ON' });
    let qpp = 0, qpp2 = 0, qpip = 0, qcTax = 0, ei = 0, gross = 0;
    for (let m = 1; m <= 12; m++) {
      const end = new Date(Date.UTC(2026, m, 0)).toISOString().slice(0, 10);
      const { runId } = await prepareCaRun(f.trx, f.orgId, null, { frequency: 'monthly', payDate: end, periodStart: `2026-${String(m).padStart(2, '0')}-01`, periodEnd: end });
      await postCaRun(f.trx, f.orgId, null, runId);
      const l = (await caRunDetail(f.trx, f.orgId, runId)).lines.find((x) => x.province === 'QC')!;
      qpp += l.cppPaise; qpp2 += l.cpp2Paise; qpip += l.qpipPaise; qcTax += l.provincialTaxPaise; ei += l.eiPaise; gross += l.grossPaise;
      if (m <= 11) await recordRemittance(f.trx, f.orgId, null, { authority: 'RQ', period: end.slice(0, 7), bankAccountId: f.bank, paidOn: `2026-${String(m + 1).padStart(2, '0')}-10` });
    }
    const rl1 = await rl1Slips(f.trx, f.orgId, 2026);
    assert.equal(rl1.slips.length, 1, 'only the employee working in Quebec');
    assert.equal(rl1.dueDate, '2027-02-28');
    const s = rl1.slips[0];
    assert.equal(s.boxA, gross);
    assert.equal(s.boxA, 120_000_00);
    assert.equal(s.boxBA, qpp);
    assert.equal(s.boxBA, 4_479_30, 'the QPP stops at its 2026 maximum');
    assert.equal(s.boxBB, qpp2);
    assert.equal(s.boxBB, 416_00, 'the second additional contribution at its maximum');
    assert.equal(s.boxC, ei);
    assert.equal(s.boxE, qcTax);
    assert.equal(s.boxH, qpip);
    assert.equal(s.boxG, 85_000_00, 'the QPP pensionable salary stops at the additional maximum');
    assert.equal(s.boxI, 103_000_00, 'the QPIP eligible salary stops at its maximum');
    // December not yet remitted: the summary shows it as owing.
    const dec = (await remittancesDue(f.trx, f.orgId, 2026)).find((x) => x.authority === 'RQ' && x.period === '2026-12')!;
    assert.equal(rl1.summary.deductions - rl1.summary.deductionsRemitted, dec.totalPaise, 'of the source deductions, what is left to remit is the last month');
    // The employer's contributions on the summary: a $180,000 payroll is under $1 million, so HSF at 1.65% of the
    // Quebec pay; CNT at 0.06% of it up to $103,000; no WSDRF under $2 million.
    const E = rl1.summary.employer;
    assert.equal(E.quebecPayroll, 120_000_00);
    assert.equal(E.hsfRatePct, 1.65);
    assert.equal(E.hsf, 1_980_00, '1.65% of $120,000');
    assert.equal(E.cntBase, 103_000_00, 'the CNT stops at the maximum insurable earnings');
    assert.equal(E.cnt, 61_80, '0.06% of $103,000');
    assert.equal(E.wsdrf, 0);
    assert.equal(E.total, 2_041_80);
    assert.equal(rl1.summary.total, rl1.summary.deductions + E.total);
    assert.equal(rl1.summary.difference, dec.totalPaise + 2_041_80, 'December’s remittance and the year’s employer contributions are still owed');
    // A payment of the Quebec contributions in the year counts toward it.
    await payEmployerTax(f.trx, f.orgId, null, { liability: 'quebec', amountPaise: 1_500_00, paidOn: '2026-12-15', bankAccountId: f.bank });
    const paid = await rl1Slips(f.trx, f.orgId, 2026);
    assert.equal(paid.summary.employer.paid, 1_500_00);
    assert.equal(paid.summary.difference, dec.totalPaise + 541_80);
    // More than the year owes is not counted to it: it goes to the next year.
    await payEmployerTax(f.trx, f.orgId, null, { liability: 'quebec', amountPaise: 1_000_00, paidOn: '2027-02-20', bankAccountId: f.bank });
    const over = await rl1Slips(f.trx, f.orgId, 2026);
    assert.equal(over.summary.employer.paid, 2_041_80, 'at most what the year owes');
    assert.equal(over.summary.difference, dec.totalPaise);
    const t4 = await t4Slips(f.trx, f.orgId, 2026);
    const q = t4.slips.find((x) => x.province === 'QC')!;
    assert.equal(q.box56, 103_000_00, 'T4 box 56 stops at the QPIP maximum too');
  });
});

test('the Record of Employment adds up the last periods, and says what is missing', async () => {
  await payrollCo(async (f) => {
    const id = await employee(f, 'LV', { payType: 'hourly', annualSalaryPaise: null, hourlyRatePaise: 20_00, hoursPerPeriod: 75, vacationPct: 4 });
    let end = '2026-08-08';
    for (let k = 0; k < 4; k++) {
      const start = new Date(Date.parse(`${end}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      const next = new Date(Date.parse(`${end}T00:00:00Z`) + 14 * 86_400_000).toISOString().slice(0, 10);
      const { runId } = await prepareCaRun(f.trx, f.orgId, null, { frequency: 'biweekly', payDate: next, periodStart: start, periodEnd: next });
      await postCaRun(f.trx, f.orgId, null, runId);
      end = next;
    }
    let roe = await recordOfEmployment(f.trx, f.orgId, id);
    assert.ok(roe.missing.some((m) => /last day worked/.test(m)));
    assert.ok(roe.missing.some((m) => /reason/.test(m)));
    const e = await f.trx.selectFrom('employees').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    await updateCaEmployee(f.trx, f.orgId, id, {
      branchId: e.branch_id, code: e.code, name: e.name, dateOfJoining: '2026-01-01', dateOfLeaving: end, payFrequency: 'biweekly',
      payType: 'hourly', hourlyRatePaise: 20_00, hoursPerPeriod: 75, vacationPct: 4, roeReason: 'E',
    });
    roe = await recordOfEmployment(f.trx, f.orgId, id);
    assert.deepEqual(roe.missing, []);
    assert.equal(roe.block6PayPeriodType, 'B');
    assert.equal(roe.block15ATotalInsurableHours, 300, 'four periods of 75 hours');
    assert.equal(roe.block15BTotalInsurableEarnings, 4 * (1_500_00 + 60_00), 'pay and vacation pay');
    assert.equal(roe.block15CEarningsByPeriod.length, 4);
    assert.equal(roe.block16Reason?.label, 'Quit');
    assert.equal(roe.block17AVacationPay, 60_00);
  });
});

test.after(async () => {
  await db.destroy();
});
