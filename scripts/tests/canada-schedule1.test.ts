// The T2's Schedule 1 and the tax estimate (2026-12-03): the corporate rates
// (lib/tax/canada-corporate.ts) and net income to taxable income from the
// books (lib/server/reports/canada-t2.ts).
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/canada-schedule1.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { postEntry } from '../../lib/server/ledger/posting';
import { schedule1, setT2Settings } from '../../lib/server/reports/canada-t2';
import { PROVINCE_RATES, estimateTax, rateForYear } from '../../lib/tax/canada-corporate';

const Y2026 = { from: '2026-01-01', to: '2026-12-31' };

test('a rate that changes mid-year is weighted by the days; Quebec\'s by when the year begins', () => {
  assert.equal(rateForYear(PROVINCE_RATES.ON.lower, Y2026), 2.6959, '181 days at 3.2%, 184 at 2.2%');
  assert.equal(rateForYear(PROVINCE_RATES.ON.lower, { from: '2027-01-01', to: '2027-12-31' }), 2.2);
  assert.equal(rateForYear(PROVINCE_RATES.QC.lower, Y2026, true), 3.2, 'a year that began before 30 April 2026 keeps 3.2%');
  assert.equal(rateForYear(PROVINCE_RATES.QC.lower, { from: '2026-05-01', to: '2027-04-30' }, true), 2.2);
  assert.equal(rateForYear(PROVINCE_RATES.NL.lower, { from: '2027-01-01', to: '2027-12-31' }), 1.5);
});

test('the estimate: the small business deduction to the limit, the general rates above, and when it is due', () => {
  const ccpc = estimateTax({ taxableIncomeCents: 600_000_00, province: 'BC', period: Y2026, ccpc: true, businessLimitSharePct: 100 });
  assert.equal(ccpc.federal.smallBusinessCents, 45_000_00, '9% of $500,000');
  assert.equal(ccpc.federal.generalCents, 15_000_00, '15% of $100,000');
  assert.equal(ccpc.provincial.smallBusinessCents, 10_000_00, 'BC 2% of $500,000');
  assert.equal(ccpc.provincial.generalCents, 12_000_00, 'BC 12% of $100,000');
  assert.equal(ccpc.totalCents, 82_000_00);
  assert.equal(ccpc.balanceDue, '2027-02-28', 'over the business limit: two months after the year end');
  const shared = estimateTax({ taxableIncomeCents: 300_000_00, province: 'SK', period: Y2026, ccpc: true, businessLimitSharePct: 50 });
  assert.equal(shared.federal.smallBusinessCents, 22_500_00, 'half the limit: $250,000 at 9%');
  assert.equal(shared.provincial.limitCents, 300_000_00, 'half of Saskatchewan\'s $600,000');
  assert.equal(shared.provincial.smallBusinessCents, 3_000_00, 'SK 1% of $300,000');
  const small = estimateTax({ taxableIncomeCents: 20_000_00, province: 'MB', period: Y2026, ccpc: true, businessLimitSharePct: 100 });
  assert.equal(small.totalCents, 1_800_00, 'Manitoba\'s small business rate is nil');
  assert.equal(small.instalmentsNeeded, false);
  assert.equal(small.balanceDue, '2027-03-31', 'a CCPC within its limit: three months');
  const big = estimateTax({ taxableIncomeCents: 100_000_00, province: 'ON', period: Y2026, ccpc: false, businessLimitSharePct: 100 });
  assert.equal(big.totalCents, 15_000_00 + 11_500_00, 'not a CCPC: 15% and 11.5%');
});

interface Fx { trx: Trx; orgId: number; branchId: number; acc: Record<string, number> }

async function company(fn: (f: Fx) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'Schedule One Ltd', email: `s1-${stamp}@example.ca`, country: 'CA', gstRegistrationType: 'regular' },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: `${stamp.slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Admin', email: `s1-admin-${stamp}@example.ca`, password: 'Maple@2026Test' },
      });
      await fn({ trx, orgId: created.orgId, branchId: Object.values(created.branches)[0], acc: (await accountIds(trx, created.orgId)) as Record<string, number> });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

test('Schedule 1 from the books: tax interest, amortization, half the meals and the donations added back; taxable income and its tax', async () => {
  await company(async (f) => {
    const account = async (code: string, name: string) => Number((await f.trx.insertInto('accounts').values({ org_id: f.orgId, code, name, type: 'expense', is_active: 1 }).executeTakeFirstOrThrow()).insertId);
    const meals = await account('6610', 'Meals and Entertainment');
    const donations = await account('6620', 'Charitable Donations');
    const bank = f.acc[CODE.BANK_DEFAULT] ?? f.acc[CODE.CASH];
    const post = (date: string, lines: { accountId: number; debit?: number; credit?: number }[]) =>
      postEntry(f.trx, { orgId: f.orgId, branchId: f.branchId, date, memo: 'Schedule 1 test', sourceType: 'manual', userId: null, lines });
    await post('2026-03-31', [{ accountId: bank, debit: 200_000_00 }, { accountId: f.acc[CODE.SALES], credit: 200_000_00 }]);
    await post('2026-06-30', [{ accountId: meals, debit: 2_000_00 }, { accountId: donations, debit: 1_000_00 }, { accountId: f.acc[CODE.TAX_INTEREST], debit: 300_00 }, { accountId: bank, credit: 3_300_00 }]);
    await post('2026-12-31', [{ accountId: f.acc[CODE.DEPRECIATION], debit: 5_000_00 }, { accountId: f.acc[CODE.ACCUMULATED_DEPRECIATION], credit: 5_000_00 }]);

    const s = await schedule1(f.trx, f.orgId, 2026);
    assert.equal(s.netIncomePaise, 200_000_00 - 2_000_00 - 1_000_00 - 300_00 - 5_000_00);
    const add = (line: string) => s.additions.find((l) => l.line === line)?.amountPaise ?? 0;
    assert.equal(add('103'), 300_00, 'interest and penalties on taxes');
    assert.equal(add('104'), 5_000_00, 'amortization');
    assert.equal(add('112'), 1_000_00, 'donations');
    assert.equal(add('121'), 1_000_00, 'half the meals');
    assert.equal(s.netIncomeForTaxPaise, 191_700_00 + 7_300_00);
    assert.equal(s.taxable.donationsPaise, 1_000_00, 'donations taken off again on the T2, within 75%');
    assert.equal(s.taxable.taxableIncomePaise, 198_000_00);
    assert.equal(s.estimate.federal.totalCents, 17_820_00, '9% of $198,000');
    assert.equal(s.estimate.provincial.smallBusinessCents, Math.round(198_000_00 * 2.6959 / 100), 'Ontario weighted for its 1 July cut');

    // Losses brought forward and entered amounts; then not a CCPC.
    await setT2Settings(f.trx, f.orgId, null, { ccpc: false, businessLimitSharePct: 100, years: { 2026: { lossesAppliedPaise: 50_000_00, otherAdditionsPaise: 700_00 } } });
    const again = await schedule1(f.trx, f.orgId, 2026);
    assert.equal(again.netIncomeForTaxPaise, 199_000_00 + 700_00);
    assert.equal(again.taxable.taxableIncomePaise, 199_700_00 - 1_000_00 - 50_000_00);
    assert.equal(again.estimate.federal.totalCents, Math.round(148_700_00 * 0.15));
    await assert.rejects(setT2Settings(f.trx, f.orgId, null, { ccpc: true, businessLimitSharePct: 120, years: {} }), /0 to 100/);
  });
});

test.after(async () => {
  await db.destroy();
});
