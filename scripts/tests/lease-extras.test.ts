// Leases, the rest (migration 152): initial direct costs, prepayments and
// incentives in the right-of-use asset; variable payments; modifications that
// remeasure the liability; and the lessor's operating and finance leases.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/lease-extras.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import {
  LEASE_ACCOUNTS, activateLease, leaseDetail, leaseDisclosure, modifyLease, recordVariablePayment, runLeases, saveLease, type LeaseInput,
} from '../../lib/server/services/leases';
import { leaseSchedule, presentValue, remainingSchedule } from '../../lib/leases/schedule';

const base = { standard: 'ifrs16' as const, classification: 'finance' as const, commencement: '2026-01-01', termMonths: 24, paymentCents: 1_000_00, frequency: 'monthly' as const, timing: 'advance' as const, ratePct: 6 };

test('initial direct costs and prepayments go into the asset, incentives come off it; the asset is depreciated from there', () => {
  const plain = leaseSchedule(base);
  const s = leaseSchedule({ ...base, idcCents: 1_200_00, prepaidCents: 500_00, incentiveCents: 2_000_00 });
  assert.equal(s.initialLiabilityCents, plain.initialLiabilityCents, 'the liability holds only the payments');
  assert.equal(s.initialRouCents, plain.initialLiabilityCents + 1_200_00 + 500_00 - 2_000_00);
  assert.equal(s.rows.reduce((t, r) => t + r.rouChargeCents, 0), s.initialRouCents, 'depreciated to nil over the term');
  assert.equal(s.rows.at(-1)!.closingLiabilityCents, 0);
  assert.throws(() => leaseSchedule({ ...base, incentiveCents: 100_000_00 }), /more than the right-of-use asset/);
});

test('ASC 842 operating: the single cost spreads the costs and incentives over the term', () => {
  const s = leaseSchedule({ ...base, standard: 'asc842', classification: 'operating', idcCents: 2_400_00, incentiveCents: 0 });
  const total = s.rows.reduce((t, r) => t + r.leaseCostCents, 0);
  assert.equal(total, 24 * 1_000_00 + 2_400_00, 'payments plus the initial direct costs');
  assert.equal(s.rows[0].leaseCostCents, 1_100_00, 'level: $1,100 a month');
  assert.equal(s.rows.at(-1)!.closingRouCents, 0);
});

test('a lessor\'s finance lease: the net investment holds the residual, and ends at it', () => {
  const s = leaseSchedule({ ...base, role: 'lessor', classification: 'finance', residualCents: 5_000_00 });
  const r = 0.06 / 12;
  assert.equal(s.initialLiabilityCents, Math.round(presentValue(1_000_00, 24, r, 'advance') + 5_000_00 / (1 + r) ** 24));
  assert.equal(s.rows.at(-1)!.closingLiabilityCents, 5_000_00);
  assert.equal(s.initialRouCents, 0, 'no right-of-use asset on the lessor\'s side');
  assert.throws(() => leaseSchedule({ ...base, role: 'lessor', idcCents: 100 }), /lessee's/);
  assert.equal(leaseSchedule({ ...base, role: 'lessor', classification: 'operating' }).treatment, 'off');
});

test('a remeasurement: the liability measured again, the asset by the same amount, any excess a gain', () => {
  const up = remainingSchedule({ treatment: 'finance', fromPeriod: 13, start: '2027-01-01', monthsLeft: 24, paymentCents: 1_100_00, ratePct: 6, frequency: 'monthly', timing: 'advance', liabilityCents: 11_000_00, rouCents: 11_500_00 });
  assert.equal(up.liabilityAfterCents, Math.round(presentValue(1_100_00, 24, 0.005, 'advance')));
  assert.equal(up.rouAdjustmentCents, up.liabilityDeltaCents, 'the asset moves with the liability');
  assert.equal(up.gainCents, 0);
  assert.equal(up.rows[0].period, 13);
  assert.equal(up.rows.at(-1)!.closingLiabilityCents, 0);
  const down = remainingSchedule({ treatment: 'finance', fromPeriod: 13, start: '2027-01-01', monthsLeft: 1, paymentCents: 100_00, ratePct: 6, frequency: 'monthly', timing: 'advance', liabilityCents: 11_000_00, rouCents: 2_000_00 });
  assert.equal(down.rouAfterCents, 0, 'the asset to nil');
  assert.equal(down.gainCents, 11_000_00 - 100_00 - 2_000_00, 'the cut beyond the asset is a gain');
});

// ── In the books ────────────────────────────────────────────────────────────

interface Fx { trx: Trx; orgId: number; on: number; acc: Record<string, number>; landlord: number; tenant: number }

async function company(fn: (f: Fx) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'Lease Extras Ltd.', email: `lx-${stamp}@example.ca`, country: 'CA', gstRegistrationType: 'regular', filingFrequency: 'quarterly' },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: `${stamp.slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Admin', email: `lx-admin-${stamp}@example.ca`, password: 'Lease@2026Test' },
      });
      const contact = async (kind: 'customer' | 'vendor', name: string) => Number((await trx.insertInto('contacts').values({
        org_id: created.orgId, kind, display_name: name, state_code: 'ON', gst_treatment: 'registered', currency: 'CAD',
      }).executeTakeFirstOrThrow()).insertId);
      await fn({ trx, orgId: created.orgId, on: Object.values(created.branches)[0], acc: (await accountIds(trx, created.orgId)) as Record<string, number>, landlord: await contact('vendor', 'Bay Landlord Inc.'), tenant: await contact('customer', 'Lakeshore Logistics') });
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

const shop = (f: Fx, over: Partial<LeaseInput> = {}): LeaseInput => ({
  branchId: f.on, name: 'Shop, Queen Street', lessorId: f.landlord, standard: 'ifrs16', classification: 'finance', commencement: '2026-01-01',
  termMonths: 24, paymentPaise: 1_000_00, frequency: 'monthly', timing: 'advance', ratePct: 6, taxRatePct: 0, ...over,
});

test('as lessee: commencement moves the clearing into the asset; a modification remeasures; a variable payment is a cost; the ledger agrees', async () => {
  await company(async (f) => {
    const id = await saveLease(f.trx, f.orgId, null, shop(f, { idcPaise: 1_200_00, incentivePaise: 600_00 }));
    const d = await leaseDetail(f.trx, f.orgId, id);
    await activateLease(f.trx, f.orgId, null, id);
    assert.equal(await balance(f, LEASE_ACCOUNTS.rou.code), d.initialLiabilityPaise + 600_00);
    assert.equal(await balance(f, LEASE_ACCOUNTS.clearing.code), -600_00, 'the costs less the incentives leave the clearing account');

    await runLeases(f.trx, f.orgId, null, '2026-12-31');
    await assert.rejects(modifyLease(f.trx, f.orgId, null, id, { effectiveDate: '2027-01-15', paymentPaise: 1_100_00, termMonths: 36, ratePct: 6, reason: 'Extended' }), /start of a payment period/);
    await assert.rejects(modifyLease(f.trx, f.orgId, null, id, { effectiveDate: '2026-12-01', paymentPaise: 1_100_00, termMonths: 36, ratePct: 6, reason: 'Extended' }), /already in the books/);
    const r = await modifyLease(f.trx, f.orgId, null, id, { effectiveDate: '2027-01-01', paymentPaise: 1_100_00, termMonths: 36, ratePct: 7, reason: 'Extended a year at a higher rent' });
    assert.ok(r.liabilityAfterPaise > r.liabilityBeforePaise, 'more and longer payments: a larger liability');
    assert.equal(r.rouAdjustmentPaise, r.liabilityAfterPaise - r.liabilityBeforePaise);
    const after = await leaseDetail(f.trx, f.orgId, id);
    assert.equal(after.periods.length, 36, 'twelve periods kept, twenty-four planned again');
    assert.equal(after.periods[12].paymentPaise, 1_100_00);
    assert.equal(after.termMonths, 36);
    assert.equal(after.modifications.length, 1);

    await runLeases(f.trx, f.orgId, null, '2027-03-31');
    const v = await recordVariablePayment(f.trx, f.orgId, null, id, { date: '2027-03-31', amountPaise: 250_00, description: '1% of Q1 sales over $100,000' });
    assert.ok(v.number);
    const disc = await leaseDisclosure(f.trx, f.orgId, '2027-03-31', '2027-01-01');
    assert.equal(disc.costs.variable, 250_00);
    for (const c of disc.checks) assert.ok(c.ok, `${c.label}: books ${c.books}, schedule ${c.schedule}`);
    assert.equal(await balance(f, LEASE_ACCOUNTS.variableCost.code), 250_00);
  });
});

test('as lessor: an operating lease invoices lease income; a finance lease books a net investment, interest income and the residual returned', async () => {
  await company(async (f) => {
    await assert.rejects(saveLease(f.trx, f.orgId, null, shop(f, { role: 'lessor', classification: 'operating' })), /lessee has to be a customer/);
    const op = await saveLease(f.trx, f.orgId, null, shop(f, { role: 'lessor', lessorId: f.tenant, classification: 'operating', name: 'Forklift to Lakeshore' }));
    const opStart = await activateLease(f.trx, f.orgId, null, op);
    assert.equal(opStart.entryId, null, 'an operating lease puts nothing on the balance sheet');
    const r1 = await runLeases(f.trx, f.orgId, null, '2026-03-31', op);
    assert.equal(r1.bills.length, 3, 'three invoices');
    assert.equal(await balance(f, LEASE_ACCOUNTS.leaseIncome.code), -3_000_00, 'lease income');

    await assert.rejects(saveLease(f.trx, f.orgId, null, shop(f, { role: 'lessor', lessorId: f.tenant, classification: 'finance' })), /which account the asset leased out/);
    const equipment = f.acc[CODE.PLANT_MACHINERY];
    const fin = await saveLease(f.trx, f.orgId, null, shop(f, {
      role: 'lessor', lessorId: f.tenant, classification: 'finance', name: 'Racking sold on lease', residualPaise: 2_000_00,
      derecognizeAccountId: equipment, carryingAmountPaise: 20_000_00, termMonths: 12,
    }));
    const d = await leaseDetail(f.trx, f.orgId, fin);
    await activateLease(f.trx, f.orgId, null, fin);
    assert.equal(await balance(f, LEASE_ACCOUNTS.netInvestment.code), d.initialLiabilityPaise);
    assert.equal(await balance(f, LEASE_ACCOUNTS.sellingProfit.code), -(d.initialLiabilityPaise - 20_000_00), 'the selling profit');
    await assert.rejects(modifyLease(f.trx, f.orgId, null, fin, { effectiveDate: '2026-02-01', paymentPaise: 900_00, termMonths: 12, ratePct: 6, reason: 'x' }), /ending it and entering the new lease/);
    const r2 = await runLeases(f.trx, f.orgId, null, '2026-12-31', fin);
    assert.equal(r2.ended.length, 1, 'all twelve invoiced and posted: ended');
    assert.equal(await balance(f, LEASE_ACCOUNTS.netInvestment.code), 0, 'paid down to the residual, and the residual returned');
    assert.equal(await balance(f, CODE.PLANT_MACHINERY), -20_000_00 + 2_000_00, 'the asset out at its carrying amount, back at its residual');
    const interest = d.periods.reduce((t, x) => t + x.interestPaise, 0);
    assert.equal(await balance(f, LEASE_ACCOUNTS.interestIncome.code), -interest);
    const disc = await leaseDisclosure(f.trx, f.orgId, '2026-12-31', '2026-01-01');
    assert.ok(disc.lessor);
    assert.equal(disc.lessor!.interestIncome, interest);
    assert.equal(disc.lessor!.operatingIncome, 3_000_00 + 9 * 1_000_00, 'the operating lease\'s twelve payments are scheduled; nine more fell in the year');
    for (const c of disc.checks) assert.ok(c.ok, `${c.label}: books ${c.books}, schedule ${c.schedule}`);
  });
});

test.after(async () => {
  await db.destroy();
});
