// Employer payroll taxes in Canada (migration 150): the rates and levies
// (lib/payroll/canada-employer-taxes.ts), and the months worked out from the pay
// runs, posted, paid and taken back (lib/server/payroll/canada-employer-taxes.ts).
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/canada-employer-taxes.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { accountIds } from '../../lib/server/ledger/chart-of-accounts';
import { createBankAccount } from '../../lib/server/services/banking';
import { createCaEmployee, postCaRun, prepareCaRun } from '../../lib/server/payroll/canada-payroll';
import { employerTaxYear, payEmployerTax, postEmployerTaxMonth, setEmployerTaxSettings, unpostEmployerTaxMonth, DEFAULT_SETTINGS } from '../../lib/server/payroll/canada-employer-taxes';
import { EMPLOYER_TAX_TABLES, employerTaxTable, employerTaxesToDate, hsfRate, notchedLevy, ontarioRate } from '../../lib/payroll/canada-employer-taxes';

const T = EMPLOYER_TAX_TABLES[2026];
const M = 100_000_000;

test('the HSF rate: 1.65% to $1 million, the formula between, 4.26% from $7.8 million', () => {
  assert.equal(hsfRate(900_000_00, 'other', T), 1.65);
  assert.equal(hsfRate(3 * M, 'other', T), 2.42, '1.2662 + 0.3838 × 3 = 2.4176');
  assert.equal(hsfRate(3 * M, 'primary', T), 2.14, '0.8074 + 0.4426 × 3 = 2.1352');
  assert.equal(hsfRate(900_000_00, 'primary', T), 1.25);
  assert.equal(hsfRate(9 * M, 'other', T), 4.26);
  assert.ok(Math.abs(hsfRate(7.79 * M, 'other', T) - 4.26) <= 0.01, 'the formula meets 4.26% at the threshold');
});

test('Ontario EHT brackets, and the BC and Manitoba notches', () => {
  assert.equal(ontarioRate(150_000_00, T), 0.98);
  assert.equal(ontarioRate(210_000_00, T), 1.101);
  assert.equal(ontarioRate(400_000_00, T), 1.829);
  assert.equal(ontarioRate(500_000_00, T), 1.95);
  assert.equal(notchedLevy(900_000_00, T.bc), 0);
  assert.equal(notchedLevy(1.2 * M, T.bc), 11_700_00, '5.85% of the $200,000 over the exemption');
  assert.equal(notchedLevy(2 * M, T.bc), 39_000_00, '1.95% of all of it');
  assert.equal(notchedLevy(3 * M, T.manitoba), 21_500_00, '4.3% of the $500,000 over $2.5 million');
  assert.equal(notchedLevy(6 * M, T.manitoba), 129_000_00, '2.15% of all of it');
  assert.equal(employerTaxTable(2031).note, 'Employer tax figures for 2031 are not in yet: 2026\'s are used.');
});

test('the capped and threshold contributions: CNT to $103,000 each, WSDRF over $2 million, NL over $2 million', () => {
  const s = { ...DEFAULT_SETTINGS, wcb: { QC: { ratePct: 1.5 } } };
  const ytd = { totalCents: 2.5 * M, byProvince: { QC: 2.3 * M, NL: 200_000_00 }, employees: [{ province: 'QC', grossCents: 150_000_00 }, { province: 'QC', grossCents: 2.15 * M }, { province: 'NL', grossCents: 200_000_00 }] };
  const r = employerTaxesToDate(T, s, ytd, { totalCents: 2.5 * M, ontarioCents: 0 }, 2026);
  assert.equal(r.cnt, Math.round((103_000_00 * 2 * 0.06) / 100), 'each employee capped at $103,000');
  assert.equal(r.wsdrf, 23_000_00, '1% of Quebec payroll, the total being over $2 million');
  assert.equal(r.cnesst, Math.round((103_000_00 * 2 * 1.5) / 100), 'CNESST on insurable earnings to the maximum');
  assert.equal(r.hapset_nl, 0, 'NL payroll under its $2 million exemption');
  assert.equal(r.hsf, Math.round((2.3 * M * hsfRate(2.5 * M, 'other', T)) / 100));
  const trained = employerTaxesToDate(T, { ...s, wsdrfTraining: { 2026: 5_000_00 } }, ytd, { totalCents: 2.5 * M, ontarioCents: 0 }, 2026);
  assert.equal(trained.wsdrf, 18_000_00, 'less what was spent on training');
});

interface Fx { trx: Trx; orgId: number; branchId: number; bank: number; acc: Record<string, number> }

async function company(fn: (f: Fx) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'Employer Tax Ltd', email: `et-${stamp}@example.ca`, country: 'CA', gstRegistrationType: 'regular' },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: `${stamp.slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Admin', email: `et-admin-${stamp}@example.ca`, password: 'Maple@2026Test' },
      });
      const bank = await createBankAccount(trx, created.orgId, null, { kind: 'bank', name: 'Chequing' });
      await fn({ trx, orgId: created.orgId, branchId: Object.values(created.branches)[0], bank: bank.id, acc: (await accountIds(trx, created.orgId)) as Record<string, number> });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

test('the months: worked out from posted pay runs, posted in order, paid, and taken back', async () => {
  await company(async (f) => {
    await createCaEmployee(f.trx, f.orgId, { branchId: f.branchId, code: 'ON1', name: 'Ontario One', dateOfJoining: '2026-01-01', sin: '046454286', payFrequency: 'monthly', payType: 'salary', annualSalaryPaise: 60_000_00 });
    await createCaEmployee(f.trx, f.orgId, { branchId: f.branchId, code: 'QC1', name: 'Quebec One', dateOfJoining: '2026-01-01', sin: '046454286', payFrequency: 'monthly', payType: 'salary', annualSalaryPaise: 48_000_00, province: 'QC' });
    // Not eligible for Ontario's exemption here, so the tax shows on a small payroll; CNESST at 1.2%.
    await setEmployerTaxSettings(f.trx, f.orgId, null, { ...DEFAULT_SETTINGS, exemptions: { on: 0 }, wcb: { QC: { ratePct: 1.2 } } });
    for (const [m, end] of [['01', '2026-01-31'], ['02', '2026-02-28']] as const) {
      const { runId } = await prepareCaRun(f.trx, f.orgId, null, { frequency: 'monthly', payDate: end, periodStart: `2026-${m}-01`, periodEnd: end });
      await postCaRun(f.trx, f.orgId, null, runId);
    }
    const y = await employerTaxYear(f.trx, f.orgId, 2026, '2026-03-05');
    const jan = y.months.find((m) => m.period === '2026-01')!;
    assert.equal(jan.payrollPaise, 5_000_00 + 4_000_00);
    assert.equal(jan.amounts.eht_on, 49_00, '0.98% of $5,000 of Ontario pay');
    assert.equal(jan.amounts.hsf, 66_00, '1.65% of $4,000 of Quebec pay');
    assert.equal(jan.amounts.cnt, 2_40, '0.06% of $4,000');
    assert.equal(jan.amounts.cnesst, 48_00, '1.2% of $4,000');
    assert.equal(jan.totalPaise, 49_00 + 66_00 + 2_40 + 48_00);

    await assert.rejects(postEmployerTaxMonth(f.trx, f.orgId, null, '2026-02'), /Post 2026-01 first/);
    const posted = await postEmployerTaxMonth(f.trx, f.orgId, null, '2026-01');
    const lines = await f.trx.selectFrom('journal_lines').select(['account_id', 'debit', 'credit']).where('entry_id', '=', posted.entryId).execute();
    const acc = await accountIds(f.trx, f.orgId);
    const cr = (code: string) => lines.filter((l) => l.account_id === acc[code]).reduce((t, l) => t + Math.round(Number(l.credit) * 100), 0);
    assert.equal(cr('2360'), 49_00, 'Ontario EHT payable');
    assert.equal(cr('2365'), 66_00 + 2_40, 'HSF and CNT payable to Revenu Québec');
    assert.equal(cr('2370'), 48_00, 'CNESST payable');
    await assert.rejects(postEmployerTaxMonth(f.trx, f.orgId, null, '2026-01'), /already posted/);
    await postEmployerTaxMonth(f.trx, f.orgId, null, '2026-02');
    await assert.rejects(unpostEmployerTaxMonth(f.trx, f.orgId, null, '2026-01'), /from the last/);

    await payEmployerTax(f.trx, f.orgId, null, { liability: 'quebec', amountPaise: 68_40, paidOn: '2026-02-15', bankAccountId: f.bank, reference: 'RQ-01' });
    const after = await employerTaxYear(f.trx, f.orgId, 2026, '2026-03-05');
    const quebec = after.liabilities.find((l) => l.liability === 'quebec')!;
    assert.equal(quebec.accruedPaise, 2 * (66_00 + 2_40));
    assert.equal(quebec.balancePaise, 66_00 + 2_40, 'January paid, February owed');
    assert.equal(after.taxes.find((t) => t.key === 'eht_on')?.owedPaise, 98_00);

    await unpostEmployerTaxMonth(f.trx, f.orgId, null, '2026-02');
    assert.equal((await employerTaxYear(f.trx, f.orgId, 2026, '2026-03-05')).months.find((m) => m.period === '2026-02')!.posted, null);
  });
});

test.after(async () => {
  await db.destroy();
});
