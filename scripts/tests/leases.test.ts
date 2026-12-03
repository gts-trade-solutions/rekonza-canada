// Leases and revenue recognition (migration 145): the schedules worked out by
// hand, the entries they post, the bills they raise (with the province's tax),
// the disclosures and the US GAAP statements they feed — the liability split
// into current and non-current, and cash flows that leave a new lease out and
// put finance-lease principal in financing — and an invoice's revenue spread
// over the months of its service.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/leases.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { createInvoice, voidInvoice } from '../../lib/server/services/sales';
import {
  activateLease, leaseDetail, leaseDisclosure, LEASE_ACCOUNTS, runLeases, saveLease, undoLeaseStart, type LeaseInput,
} from '../../lib/server/services/leases';
import {
  cancelRevenueSchedule, createRevenueSchedule, DEFERRED_REVENUE, recognizeRevenue, revenueSchedules,
} from '../../lib/server/services/revenue-recognition';
import { usGaapBalanceSheet, usGaapCashFlows } from '../../lib/server/reports/us-gaap';
import { addMonths, currentPortion, leaseProblem, leaseSchedule, maturity } from '../../lib/leases/schedule';
import { revenueLines } from '../../lib/revenue/schedule';

// ── The rules ───────────────────────────────────────────────────────────────

test('a lease liability is the payments discounted; it accrues interest and ends at nil', () => {
  // 60 payments of $4,500 in advance at 6% a year: 4,500 × (1 − 1.005^−60) / 0.005 × 1.005.
  const s = leaseSchedule({ standard: 'ifrs16', classification: 'finance', commencement: '2026-07-01', termMonths: 60, paymentCents: 450_000, frequency: 'monthly', timing: 'advance', ratePct: 6 });
  assert.equal(s.initialLiabilityCents, 233_928_85);
  assert.equal(s.rows[0].interestCents, Math.round((233_928_85 - 450_000) * 0.005), 'in advance: interest on what is left after the first payment');
  assert.equal(s.rows.at(-1)!.closingLiabilityCents, 0);
  assert.equal(s.totalPaymentsCents - s.totalInterestCents, s.initialLiabilityCents, 'the payments are the liability and its interest');
  assert.equal(s.rows.reduce((t, r) => t + r.rouChargeCents, 0), s.initialRouCents, 'the asset is depreciated to nil');
  // In arrears, the first payment is discounted too.
  const a = leaseSchedule({ standard: 'aspe', classification: 'finance', commencement: '2026-01-01', termMonths: 36, paymentCents: 100_000, frequency: 'quarterly', timing: 'arrears', ratePct: 8 });
  assert.equal(a.periods, 12);
  assert.equal(a.rows[0].paymentDate, '2026-03-31');
  assert.equal(a.initialLiabilityCents, Math.round(100_000 * (1 - 1.02 ** -12) / 0.02));
});

test('an ASC 842 operating lease has one straight-line cost: interest plus amortization', () => {
  const s = leaseSchedule({ standard: 'asc842', classification: 'operating', commencement: '2026-07-01', termMonths: 36, paymentCents: 200_000, frequency: 'monthly', timing: 'arrears', ratePct: 7 });
  assert.equal(s.treatment, 'single_cost');
  for (const r of s.rows) assert.equal(r.leaseCostCents, r.interestCents + r.rouChargeCents);
  assert.equal(s.rows.at(-1)!.closingRouCents, 0);
  assert.equal(s.rows.at(-1)!.closingLiabilityCents, 0);
  // Short-term and ASPE operating leases are rent: nothing on the balance sheet.
  const off = leaseSchedule({ standard: 'aspe', classification: 'operating', commencement: '2026-07-01', termMonths: 24, paymentCents: 50_000, frequency: 'monthly', timing: 'advance', ratePct: 5 });
  assert.equal(off.treatment, 'off');
  assert.equal(off.initialLiabilityCents, 0);
});

test('the terms a framework does not have are refused, in words', () => {
  const base = { commencement: '2026-07-01', termMonths: 24, paymentCents: 100_000, frequency: 'monthly' as const, timing: 'advance' as const, ratePct: 5 };
  assert.match(leaseProblem({ ...base, standard: 'aspe', classification: 'low_value' }) ?? '', /has no "low-value" lease/);
  assert.match(leaseProblem({ ...base, standard: 'ifrs16', classification: 'short_term' }) ?? '', /12 months or less/);
  assert.match(leaseProblem({ ...base, standard: 'ifrs16', classification: 'finance', termMonths: 25, frequency: 'quarterly' }) ?? '', /whole number of payment periods/);
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28', 'a day past the month end becomes its last day');
});

test('the maturity analysis and the current portion come from the schedule', () => {
  const s = leaseSchedule({ standard: 'ifrs16', classification: 'finance', commencement: '2026-07-01', termMonths: 60, paymentCents: 450_000, frequency: 'monthly', timing: 'advance', ratePct: 6 });
  const m = maturity(s.initialLiabilityCents, s.rows, '2026-12-31');
  assert.deepEqual(m.years, [54_000_00, 54_000_00, 54_000_00, 54_000_00, 27_000_00]);
  assert.equal(m.total - m.interest, m.liability, 'the payments less their interest are the liability');
  const cp = currentPortion(s.initialLiabilityCents, s.rows, '2026-12-31');
  assert.ok(cp > 40_000_00 && cp < 54_000_00, 'twelve payments less a year of interest');
});

test('revenue over a service is split by its days, and adds up to the cent', () => {
  const ls = revenueLines(1_200_00, '2026-09-15', '2027-09-14');
  assert.equal(ls.length, 13);
  assert.equal(ls[0].days, 16);
  assert.equal(ls.reduce((t, l) => t + l.amountCents, 0), 1_200_00);
  assert.equal(ls.at(-1)!.recognizeOn, '2027-09-14');
});

// ── In the books ────────────────────────────────────────────────────────────

interface Fx { trx: Trx; orgId: number; on: number; bc: number; acc: Record<string, number>; lessorOn: number; lessorBc: number; customer: number }

async function company(fn: (f: Fx) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'Lease Test Ltd.', email: `lease-${Date.now()}@example.ca`, country: 'CA', gstRegistrationType: 'regular', provincialRegistrations: { BC: 'PST-1234-5678' }, filingFrequency: 'quarterly' },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: `${String(Date.now()).slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Test Admin', email: `lease-admin-${Date.now()}@example.ca`, password: 'Lease@2026Test' },
      });
      const orgId = created.orgId;
      const on = Object.values(created.branches)[0];
      const bc = Number((await trx.insertInto('branches').values({ org_id: orgId, name: 'Vancouver', state_code: 'BC', is_primary: 0, is_active: 1 }).executeTakeFirstOrThrow()).insertId);
      const contact = async (kind: 'customer' | 'vendor', name: string, state: string) => Number((await trx.insertInto('contacts').values({
        org_id: orgId, kind, display_name: name, state_code: state, gst_treatment: 'registered', currency: 'CAD',
      }).executeTakeFirstOrThrow()).insertId);
      await fn({
        trx, orgId, on, bc, acc: (await accountIds(trx, orgId)) as Record<string, number>,
        lessorOn: await contact('vendor', 'King Street Properties', 'ON'), lessorBc: await contact('vendor', 'Coastal Equipment Leasing', 'BC'),
        customer: await contact('customer', 'Toronto Fleet Services', 'ON'),
      });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

async function balance(f: Fx, code: string, upTo = '2099-12-31') {
  const r = await f.trx.selectFrom('journal_lines as jl').innerJoin('accounts as a', 'a.id', 'jl.account_id')
    .select((eb) => [eb.fn.sum<string>('jl.debit').as('d'), eb.fn.sum<string>('jl.credit').as('c')])
    .where('jl.org_id', '=', f.orgId).where('a.code', '=', code).where('jl.entry_date', '<=', upTo).executeTakeFirst();
  return Math.round((Number(r?.d ?? 0) - Number(r?.c ?? 0)) * 100);
}

const warehouse = (f: Fx, over: Partial<LeaseInput> = {}): LeaseInput => ({
  branchId: f.on, name: 'Warehouse, Toronto', lessorId: f.lessorOn, standard: 'ifrs16', classification: 'finance', commencement: '2026-07-01',
  termMonths: 36, paymentPaise: 3_000_00, frequency: 'monthly', timing: 'advance', ratePct: 6, ...over,
});

test('a lease starts on the balance sheet, raises its payments as bills with HST, and posts its periods', async () => {
  await company(async (f) => {
    const id = await saveLease(f.trx, f.orgId, null, warehouse(f));
    const d0 = await leaseDetail(f.trx, f.orgId, id);
    assert.equal(d0.periods.length, 36);
    await activateLease(f.trx, f.orgId, null, id);
    assert.equal(await balance(f, LEASE_ACCOUNTS.rou.code), d0.initialLiabilityPaise, 'the right-of-use asset');
    assert.equal(await balance(f, LEASE_ACCOUNTS.liability.code), -d0.initialLiabilityPaise, 'and the lease liability');

    const r = await runLeases(f.trx, f.orgId, null, '2026-09-30');
    assert.equal(r.bills.length, 3, 'July, August and September paid in advance');
    assert.equal(r.entries, 3, 'and three periods ended');
    const bill = await f.trx.selectFrom('bills').select(['igst', 'total', 'supply_type']).where('vendor_invoice_no', '=', `LEASE-${id}-1`).executeTakeFirstOrThrow();
    assert.equal(bill.supply_type, 'ca_domestic');
    assert.equal(Math.round(Number(bill.igst) * 100), 390_00, 'HST 13% on the $3,000 payment');
    const periods = d0.periods.slice(0, 3);
    const expected = d0.initialLiabilityPaise - 3 * 3_000_00 + periods.reduce((t, x) => t + x.interestPaise, 0);
    assert.equal(-(await balance(f, LEASE_ACCOUNTS.liability.code)), expected, 'less three payments, plus three months of interest');
    assert.equal(await balance(f, LEASE_ACCOUNTS.depreciation.code), periods.reduce((t, x) => t + x.rouChargePaise, 0));
    assert.equal(await balance(f, CODE.ITC_IGST), 3 * 390_00, 'the HST claimed back');
    // Running again posts nothing twice.
    const again = await runLeases(f.trx, f.orgId, null, '2026-09-30');
    assert.equal(again.bills.length + again.entries, 0);

    const disc = await leaseDisclosure(f.trx, f.orgId, '2026-09-30');
    assert.ok(disc.checks.every((c) => c.ok), JSON.stringify(disc.checks));
    assert.equal(disc.liability, expected);
    assert.equal(disc.current + disc.nonCurrent, disc.liability);
    assert.deepEqual(disc.behind, { unbilled: 0, unposted: 0 });
    await assert.rejects(undoLeaseStart(f.trx, f.orgId, null, id), /already in the books/);
  });
});

test('on the US GAAP statements: the liability split by the schedule, and cash flows that tie', async () => {
  await company(async (f) => {
    const id = await saveLease(f.trx, f.orgId, null, warehouse(f));
    await activateLease(f.trx, f.orgId, null, id);
    await runLeases(f.trx, f.orgId, null, '2026-12-31');
    const disc = await leaseDisclosure(f.trx, f.orgId, '2026-12-31');
    const bs = await usGaapBalanceSheet(f.trx, f.orgId, '2026-12-31');
    const line = (k: string) => bs.lines.find((l) => l.key === k)!.currentPaise;
    assert.equal(line('lease_liabilities_current'), disc.current, 'the part paid off within twelve months is current');
    assert.equal(line('lease_liabilities'), disc.nonCurrent);
    assert.equal(line('rou_assets'), disc.rou, 'right-of-use assets on a line of their own');
    assert.ok(bs.balanced);
    const cf = await usGaapCashFlows(f.trx, f.orgId, '2026-01-01', '2026-12-31');
    assert.ok(cf.ties, 'the cash flows add up to the change in cash');
    const fin = cf.financing.find((l) => l.key === 'finance_lease_principal')!;
    const d = await leaseDetail(f.trx, f.orgId, id);
    const six = d.periods.slice(0, 6);
    assert.equal(fin.currentPaise, six.reduce((t, x) => t + x.interestPaise, 0) - 6 * 3_000_00, 'principal paid is financing; the new lease moved no cash');
    const capex = cf.investing.find((l) => l.key === 'capex')!;
    assert.equal(capex.currentPaise, 0, 'and the right-of-use asset is not capital spending');
  });
});

test('an ASC 842 operating lease keeps its payments in operating activities', async () => {
  await company(async (f) => {
    const id = await saveLease(f.trx, f.orgId, null, warehouse(f, { standard: 'asc842', classification: 'operating', timing: 'arrears' }));
    await activateLease(f.trx, f.orgId, null, id);
    await runLeases(f.trx, f.orgId, null, '2026-12-31');
    assert.equal(await balance(f, LEASE_ACCOUNTS.operatingCost.code), 6 * 3_000_00, 'six months of straight-line cost');
    const cf = await usGaapCashFlows(f.trx, f.orgId, '2026-01-01', '2026-12-31');
    assert.ok(cf.ties);
    assert.equal(cf.financing.find((l) => l.key === 'finance_lease_principal')!.currentPaise, 0);
    const amort = cf.operating.find((l) => l.key === 'operating_lease_amortization')!.currentPaise;
    const liab = cf.operating.find((l) => l.key === 'operating_lease_liabilities')!.currentPaise;
    // Net income carries the straight-line cost; with level payments the amortization added back and
    // the liability's change cancel, so operating cash out is the payments themselves.
    assert.ok(amort > 0, 'the amortization is added back');
    assert.equal(amort + liab, 0);
    const disc = await leaseDisclosure(f.trx, f.orgId, '2026-12-31');
    assert.ok(disc.checks.every((c) => c.ok));
    assert.equal(disc.costs.operatingCost, 6 * 3_000_00);
  });
});

test('a PST on an equipment lease, never claimed back, is rent: it does not pay down the liability', async () => {
  await company(async (f) => {
    const id = await saveLease(f.trx, f.orgId, null, warehouse(f, { branchId: f.bc, lessorId: f.lessorBc, name: 'Forklift, Vancouver', paymentPaise: 1_000_00, termMonths: 24 }));
    await activateLease(f.trx, f.orgId, null, id);
    const d = await leaseDetail(f.trx, f.orgId, id);
    await runLeases(f.trx, f.orgId, null, '2026-07-01');
    const bill = await f.trx.selectFrom('bills').select(['cgst', 'sgst']).where('vendor_invoice_no', '=', `LEASE-${id}-1`).executeTakeFirstOrThrow();
    assert.equal(Math.round(Number(bill.cgst) * 100), 50_00, 'GST 5%, claimed back');
    assert.equal(Math.round(Number(bill.sgst) * 100), 70_00, 'PST 7%, a cost');
    assert.equal(-(await balance(f, LEASE_ACCOUNTS.liability.code)), d.initialLiabilityPaise - 1_000_00, 'the payment alone reduces the liability');
    assert.equal(await balance(f, CODE.RENT), 70_00, 'the PST goes to rent');
  });
});

test('an invoice line spread over its service: deferred, recognized month by month, guarded and cancelled', async () => {
  await company(async (f) => {
    const inv = await createInvoice(f.trx, f.orgId, null, {
      branchId: f.on, customerId: f.customer, date: '2026-09-01', dueDate: '2026-09-30', status: 'approved',
      lines: [{ description: 'Annual maintenance contract', qty: 1, ratePaise: 1_200_00, gstRatePct: 13 }],
    });
    const line = await f.trx.selectFrom('invoice_lines').select('id').where('invoice_id', '=', inv.id).executeTakeFirstOrThrow();
    const s = await createRevenueSchedule(f.trx, f.orgId, null, { invoiceLineId: Number(line.id), startDate: '2026-09-01', endDate: '2027-08-31' });
    assert.equal(s.months, 12);
    assert.equal(await balance(f, CODE.SALES), 0, 'the revenue left Sales on the invoice date');
    assert.equal(await balance(f, DEFERRED_REVENUE.code), -1_200_00, 'and waits in Deferred Revenue');
    assert.equal(await balance(f, CODE.GST_IGST), -156_00, 'the HST stays as invoiced');
    await assert.rejects(createRevenueSchedule(f.trx, f.orgId, null, { invoiceLineId: Number(line.id), startDate: '2026-09-01', endDate: '2027-08-31' }), /already being recognized/);

    const r = await recognizeRevenue(f.trx, f.orgId, null, '2026-11-30');
    assert.equal(r.entries, 3, 'September, October, November');
    const expected = revenueLines(1_200_00, '2026-09-01', '2027-08-31').slice(0, 3).reduce((t, l) => t + l.amountCents, 0);
    assert.equal(-(await balance(f, CODE.SALES)), expected);
    const list = await revenueSchedules(f.trx, f.orgId, '2026-11-30');
    assert.ok(list.check.ok, JSON.stringify(list.check));
    assert.equal(list.summary.deferred, 1_200_00 - expected);
    assert.equal(list.summary.nonCurrent, 0, 'all of it within twelve months');
    const bs = await usGaapBalanceSheet(f.trx, f.orgId, '2026-11-30');
    assert.equal(bs.lines.find((l) => l.key === 'deferred_revenue')!.currentPaise, 1_200_00 - expected);

    await assert.rejects(voidInvoice(f.trx, f.orgId, null, inv.id, 'test'), /recognized over time/);
    await cancelRevenueSchedule(f.trx, f.orgId, null, s.id, 'Contract withdrawn');
    assert.equal(await balance(f, DEFERRED_REVENUE.code), 0, 'cancelled: everything reversed');
    assert.equal(-(await balance(f, CODE.SALES)), 1_200_00, 'and the revenue is back on the invoice date');
    await voidInvoice(f.trx, f.orgId, null, inv.id, 'Contract withdrawn');
  });
});

test.after(async () => {
  await db.destroy();
});
