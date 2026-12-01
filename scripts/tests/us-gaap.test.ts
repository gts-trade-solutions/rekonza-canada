// The US GAAP statements tell the same story as the ordinary ones, in the US
// layout, and the cash flow and equity statements tie to the balance sheet.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/us-gaap.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db, type Trx } from '../../lib/server/db';
import { installChartOfAccounts, accountIds, CODE, STANDARD_ACCOUNTS } from '../../lib/server/ledger/chart-of-accounts';
import { postEntry } from '../../lib/server/ledger/posting';
import { createInvoice } from '../../lib/server/services/sales';
import { createBill } from '../../lib/server/services/purchases';
import { balanceSheet, profitAndLoss } from '../../lib/server/reports/statements';
import { scheduleIIIBalanceSheet } from '../../lib/server/reports/schedule-iii';
import {
  defaultGaapLine, usGaapBalanceSheet, usGaapCashFlows, usGaapEquity, usGaapIncomeStatement,
} from '../../lib/server/reports/us-gaap';

interface Fixture { trx: Trx; orgId: number; branchId: number; customerId: number; vendor: number; itemId: number; acc: Record<string, number> }

async function withFixture(fn: (f: Fixture) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const orgId = Number((await trx.insertInto('organizations').values({ name: 'GAAP Co' }).executeTakeFirstOrThrow()).insertId);
      const branchId = Number((await trx.insertInto('branches')
        .values({ org_id: orgId, name: 'HQ', state_code: '33', is_primary: 1 }).executeTakeFirstOrThrow()).insertId);
      await installChartOfAccounts(trx, orgId);
      const acc = await accountIds(trx, orgId);
      const mk = async (v: Record<string, unknown>) =>
        Number((await trx.insertInto('contacts').values({ org_id: orgId, state_code: '33', ...v } as never).executeTakeFirstOrThrow()).insertId);
      await trx.insertInto('hsn_codes').values({ org_id: orgId, code: '8708', kind: 'hsn', description: 'Parts', gst_rate_pct: 18, is_active: 1 }).execute();
      const itemId = Number((await trx.insertInto('items').values({
        org_id: orgId, kind: 'goods', name: 'Pad', hsn_sac: '8708', uqc: 'NOS', sale_price: '200.0000',
        purchase_price: '100.0000', gst_rate_pct: 18, track_inventory: 1, opening_stock_qty: '5', opening_stock_rate: '100.0000',
        sale_account_id: acc[CODE.SALES], purchase_account_id: acc[CODE.PURCHASES],
      }).executeTakeFirstOrThrow()).insertId);
      await fn({
        trx, orgId, branchId, itemId, acc: acc as Record<string, number>,
        customerId: await mk({ kind: 'customer', display_name: 'Buyer', gst_treatment: 'registered' }),
        vendor: await mk({ kind: 'vendor', display_name: 'Big Supplier', gst_treatment: 'registered' }),
      });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

/** A year of trading with capital, a loan, an overdraft, an asset, depreciation, interest and drawings. */
async function aYear(f: Fixture) {
  const { trx, orgId, branchId, acc } = f;
  const je = (date: string, memo: string, dr: number, cr: number, amount: number) => postEntry(trx, {
    orgId, branchId, date, memo, sourceType: 'manual', userId: null,
    lines: [{ accountId: dr, debit: amount }, { accountId: cr, credit: amount }],
  });
  const interest = Number((await trx.insertInto('accounts').values({
    org_id: orgId, code: '6961', name: 'Interest on Term Loan', type: 'expense',
  }).executeTakeFirstOrThrow()).insertId);

  // Last year: a purchase still owed.
  await createBill(trx, orgId, null, {
    branchId, vendorId: f.vendor, vendorInvoiceNo: 'BS-0', date: '2025-06-01', dueDate: '2025-07-01',
    lines: [{ itemId: f.itemId, qty: 10, ratePaise: 10_000 }],
  });
  await je('2025-07-01', 'Capital brought in', acc[CODE.BANK_DEFAULT], acc[CODE.CAPITAL], 2_00_000_00);
  // This year.
  await je('2026-04-05', 'More capital', acc[CODE.BANK_DEFAULT], acc[CODE.CAPITAL], 10_00_000_00);
  await je('2026-05-01', 'Term loan', acc[CODE.BANK_DEFAULT], acc[CODE.SECURED_LOANS], 5_00_000_00);
  await je('2026-05-10', 'Machine bought', acc[CODE.PLANT_MACHINERY], acc[CODE.BANK_DEFAULT], 3_00_000_00);
  await je('2026-06-01', 'Overdraft drawn', acc[CODE.BANK_DEFAULT], acc[CODE.BANK_OD], 1_00_000_00);
  await createBill(trx, orgId, null, {
    branchId, vendorId: f.vendor, vendorInvoiceNo: 'BS-1', date: '2026-05-01', dueDate: '2026-06-01',
    lines: [{ itemId: f.itemId, qty: 10, ratePaise: 10_000 }],
  });
  await createInvoice(trx, orgId, null, {
    branchId, customerId: f.customerId, date: '2026-06-10', dueDate: '2026-07-10', status: 'approved',
    lines: [{ itemId: f.itemId, qty: 8, ratePaise: 20_000 }],
  });
  await je('2026-09-01', 'Loan interest', interest, acc[CODE.BANK_DEFAULT], 20_000_00);
  await je('2026-10-01', 'Drawings', acc[CODE.DRAWINGS], acc[CODE.BANK_DEFAULT], 50_000_00);
  await je('2026-11-01', 'Rent', acc[CODE.RENT], acc[CODE.BANK_DEFAULT], 60_000_00);
  await je('2027-03-31', 'Depreciation', acc[CODE.DEPRECIATION], acc[CODE.ACCUMULATED_DEPRECIATION], 30_000_00);
}

const FROM = '2026-04-01';
const TO = '2027-03-31';

test('the US GAAP balance sheet balances, in order of liquidity, and agrees with the ordinary one', async () => {
  await withFixture(async (f) => {
    await aYear(f);
    const g = await usGaapBalanceSheet(f.trx, f.orgId, TO);
    const bs = await balanceSheet(f.trx, f.orgId, TO);
    assert.ok(g.balanced, 'both years balance');
    assert.equal(g.totals.totalAssets[0], bs.totalAssets);
    assert.equal(g.totals.liabilitiesAndEquity[0], bs.totalLiabilities + bs.totalEquity);
    assert.equal(g.totals.equity[0], bs.totalEquity);
    assert.equal(g.fyStart, bs.fyStart);
    assert.equal(g.previousAsOf, '2026-03-31');

    // Current assets come first, stockholders' equity last.
    const sections = [...new Set(g.lines.map((l) => l.section))];
    assert.deepEqual(sections, ['current_assets', 'noncurrent_assets', 'current_liabilities', 'noncurrent_liabilities', 'equity']);

    const line = (k: string) => g.lines.find((l) => l.key === k)!;
    assert.equal(line('inventories').currentPaise, bs.closingStockPaise, 'closing stock is the inventory line');
    assert.equal(line('accounts_payable').currentPaise, 2 * 1_180_00);
    assert.equal(line('short_term_debt').currentPaise, 1_00_000_00, 'the overdraft is a borrowing, not negative cash');
    assert.equal(line('long_term_debt').currentPaise, 5_00_000_00);
    assert.equal(line('ppe_net').currentPaise, 2_70_000_00, 'net of accumulated depreciation');
    assert.equal(line('paid_in_capital').currentPaise, 12_00_000_00 - 50_000_00, 'drawings reduce the capital');
    assert.equal(line('paid_in_capital').previousPaise, 2_00_000_00);
    // Output GST on the sale is a tax payable, not an accrual.
    assert.ok(line('taxes_payable').currentPaise > 0);
    // Every line's accounts add up to it, in both years (earnings included).
    for (const l of g.lines) {
      for (const k of ['currentPaise', 'previousPaise'] as const) {
        assert.equal(l.accounts.reduce((t, a) => t + a[k], 0), l[k], `${l.label}: its accounts add up (${k})`);
      }
    }
  });
});

test('net income is the profit and loss profit, laid out multi-step', async () => {
  await withFixture(async (f) => {
    await aYear(f);
    const s = await usGaapIncomeStatement(f.trx, f.orgId, FROM, TO);
    const pl = await profitAndLoss(f.trx, f.orgId, FROM, TO);
    const prev = await profitAndLoss(f.trx, f.orgId, '2025-04-01', '2026-03-31');
    assert.ok(s.ties);
    assert.equal(s.totals.netIncome[0], pl.netProfit);
    assert.equal(s.totals.netIncome[1], prev.netProfit);
    assert.equal(s.totals.revenue[0], 8 * 20_000, 'revenue is the sale before GST');
    assert.equal(s.totals.grossProfit[0], s.totals.revenue[0] - s.totals.costOfRevenue[0]);
    assert.equal(s.totals.costOfRevenue[0], pl.costOfGoodsSoldPaise, 'cost of revenue is the cost of goods sold');

    const line = (k: string) => s.lines.find((l) => l.key === k)!;
    assert.equal(line('depreciation').currentPaise, 30_000_00);
    assert.equal(line('general_admin').currentPaise, 60_000_00);
    // Interest is below operating income, as a deduction.
    assert.equal(line('interest_expense').currentPaise, -20_000_00);
    assert.equal(s.totals.operatingIncome[0], s.totals.grossProfit[0] - 90_000_00);
    assert.equal(s.totals.incomeBeforeTax[0], s.totals.operatingIncome[0] - 20_000_00);
    assert.ok(s.noTaxPosted);
    const cost = line('cost_of_revenue');
    assert.ok(cost.accounts.some((a) => a.name === 'Less: closing inventory'));
    for (const l of s.lines) {
      assert.equal(l.accounts.reduce((t, a) => t + a.currentPaise, 0), l.currentPaise, `${l.label}: its accounts add up`);
    }
  });
});

test('cash flows (indirect) reach the balance sheet cash, with each activity where US GAAP puts it', async () => {
  await withFixture(async (f) => {
    await aYear(f);
    const cf = await usGaapCashFlows(f.trx, f.orgId, FROM, TO);
    const g = await usGaapBalanceSheet(f.trx, f.orgId, TO);
    assert.ok(cf.ties, 'net change equals the change in cash, both years');
    const cash = g.lines.find((l) => l.key === 'cash')!;
    assert.equal(cf.totals.cashAtEnd[0], cash.currentPaise);
    assert.equal(cf.totals.cashAtBeginning[0], cash.previousPaise, 'the day before the period is the last year-end');

    const at = (list: typeof cf.operating, k: string) => list.find((l) => l.key === k)!.currentPaise;
    assert.equal(at(cf.investing, 'capex'), -3_00_000_00, 'what the machine cost, depreciation put back');
    assert.equal(at(cf.operating, 'depreciation'), 30_000_00);
    assert.equal(at(cf.financing, 'long_term_debt'), 5_00_000_00);
    assert.equal(at(cf.financing, 'short_term_debt'), 1_00_000_00, 'the overdraft is financing');
    assert.equal(at(cf.financing, 'paid_in_capital'), 10_00_000_00 - 50_000_00);
    assert.equal(at(cf.operating, 'net_income'), (await profitAndLoss(f.trx, f.orgId, FROM, TO)).netProfit);
  });
});

test("stockholders' equity: opening plus movements is the balance sheet's equity", async () => {
  await withFixture(async (f) => {
    await aYear(f);
    const e = await usGaapEquity(f.trx, f.orgId, FROM, TO);
    const g = await usGaapBalanceSheet(f.trx, f.orgId, TO);
    assert.ok(e.current.ties && e.previous.ties);
    assert.equal(e.current.closing[3], g.totals.equity[0]);
    assert.equal(e.current.opening[3], g.totals.equity[1], 'opens at the last year-end');
    assert.equal(e.previous.to, e.current.openingAsOf, 'a continuous statement for a full year');
    const row = (k: string) => e.current.rows.find((r) => r.key === k)!;
    assert.equal(row('capital').amounts[0], 10_00_000_00 - 50_000_00);
    assert.equal(row('net_income').amounts[1], (await profitAndLoss(f.trx, f.orgId, FROM, TO)).netProfit);
  });
});

test('every standard ledger has its US GAAP line', () => {
  const line = (code: string) => {
    const a = STANDARD_ACCOUNTS.find((x) => x.code === code)!;
    return defaultGaapLine({ code, name: a.name, type: a.type, subtype: a.subtype ?? null });
  };
  assert.equal(line(CODE.AR), 'accounts_receivable');
  assert.equal(line(CODE.DOUBTFUL_DEBTS_PROVISION), 'accounts_receivable', 'the allowance nets against receivables');
  assert.equal(line(CODE.BANK_DEFAULT), 'cash');
  assert.equal(line(CODE.CASH), 'cash');
  assert.equal(line(CODE.ITC_IGST), 'prepaid_other_current');
  assert.equal(line(CODE.ACCUMULATED_DEPRECIATION), 'ppe_net');
  assert.equal(line(CODE.CWIP), 'construction_in_progress');
  assert.equal(line(CODE.SECURITY_DEPOSITS), 'other_noncurrent_assets');
  assert.equal(line(CODE.BANK_OD), 'short_term_debt');
  assert.equal(line(CODE.CREDIT_CARD), 'short_term_debt');
  assert.equal(line(CODE.GST_IGST), 'taxes_payable');
  assert.equal(line(CODE.TDS_PAYABLE), 'taxes_payable');
  assert.equal(line(CODE.INCOME_TAX_PROVISION), 'taxes_payable');
  assert.equal(line(CODE.UNEARNED), 'deferred_revenue');
  assert.equal(line(CODE.SALARIES_PAYABLE), 'accrued_liabilities');
  assert.equal(line(CODE.PROVISIONS), 'accrued_liabilities');
  assert.equal(line(CODE.SECURED_LOANS), 'long_term_debt');
  assert.equal(line(CODE.DEPOSITS_RECEIVED), 'other_long_term_liabilities');
  assert.equal(line(CODE.DRAWINGS), 'paid_in_capital');
  assert.equal(line(CODE.OPENING_BALANCE_EQUITY), 'retained_earnings');
  assert.equal(line(CODE.DISCOUNT_ALLOWED), 'revenue', 'contra-revenue');
  assert.equal(line(CODE.DISCOUNT_RECEIVED), 'cost_of_revenue', 'a purchase discount reduces cost');
  assert.equal(line(CODE.PROFIT_ON_ASSET_SALE), 'disposal_loss', 'inside operating income (ASC 360-10-45-5)');
  assert.equal(line(CODE.LOSS_ON_ASSET_SALE), 'disposal_loss');
  assert.equal(line(CODE.SALARIES), 'employee_compensation');
  assert.equal(line(CODE.MARKETING), 'selling_marketing');
  assert.equal(line(CODE.DOUBTFUL_DEBTS_EXPENSE), 'credit_losses');
  assert.equal(line(CODE.TAX_INTEREST), 'interest_expense');
  assert.equal(line(CODE.FX_GAIN), 'fx_net');
  assert.equal(line(CODE.FX_LOSS), 'fx_net');
  assert.equal(line(CODE.RENT), 'general_admin');
  // Named accounts the standard chart has no subtype for.
  assert.equal(defaultGaapLine({ code: '6999', name: 'Income Tax Expense', type: 'expense', subtype: null }), 'income_tax');
  assert.equal(defaultGaapLine({ code: '4910', name: 'Interest Received on FD', type: 'income', subtype: null }), 'interest_income');
  assert.equal(defaultGaapLine({ code: '2730', name: 'Deferred Tax Liability', type: 'liability', subtype: null }), 'deferred_tax_liabilities');
});

test('an account the CA moved in Schedule III moves to the matching US GAAP line; Schedule III is unchanged', async () => {
  await withFixture(async (f) => {
    const loan = Number((await f.trx.insertInto('accounts').values({
      org_id: f.orgId, code: '2690', name: 'Loan from director', type: 'liability', schedule_iii_line: 'long_term_borrowings',
    }).executeTakeFirstOrThrow()).insertId);
    await postEntry(f.trx, {
      orgId: f.orgId, branchId: f.branchId, date: '2026-05-01', memo: 'Loan received', sourceType: 'manual', userId: null,
      lines: [{ accountId: f.acc[CODE.BANK_DEFAULT], debit: 5_00_000_00 }, { accountId: loan, credit: 5_00_000_00 }],
    });
    const before = await scheduleIIIBalanceSheet(f.trx, f.orgId, '2026-06-30');
    const g = await usGaapBalanceSheet(f.trx, f.orgId, '2026-06-30');
    assert.equal(g.lines.find((l) => l.key === 'long_term_debt')!.currentPaise, 5_00_000_00);
    assert.equal(g.lines.find((l) => l.key === 'accrued_liabilities')!.currentPaise, 0);
    assert.ok(g.balanced);
    assert.deepEqual(await scheduleIIIBalanceSheet(f.trx, f.orgId, '2026-06-30'), before, 'Schedule III reads the same');
  });
});

test.after(async () => {
  await db.destroy();
});
