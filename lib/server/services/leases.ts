import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Leases, as the lessee keeps them (migration 145; the rules are in
// lib/leases/schedule.ts).
//
//   * A lease is entered as a draft: its schedule is worked out and kept.
//   * Starting it posts the commencement entry when it is on the balance
//     sheet: the right-of-use asset against the lease liability.
//   * Running leases up to a date raises each payment that has fallen due as
//     a bill from the lessor — so its GST/HST, PST/QST or GST and any Part
//     XIII tax are worked out as on any bill — booked against the lease
//     liability (on the balance sheet) or to rent (off it); and posts each
//     period that has ended: interest and depreciation, or, for an ASC 842
//     operating lease, the straight-line lease cost.
//   * The disclosures — the liability split into current and non-current,
//     the maturity analysis, the year's lease costs — come from the kept
//     schedule, and are checked against the ledger.
//
// The rest (migration 152): initial direct costs, prepayments and incentives
// moved from Lease Commencement Clearing into the asset at commencement;
// variable payments billed and expensed; modifications that remeasure the
// liability from a period's start; and the lessor's side — an operating lease
// invoiced as lease income, a finance lease as a net investment that earns
// interest, the asset leased out taken off at its carrying amount.
// ─────────────────────────────────────────────────────────────────────────────

import { sql } from 'kysely';
import type { Executor, Trx } from '../db';
import type { Paise } from '../../types';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { badRequest, conflict, notFound } from '../http';
import { postEntry, reverseEntry, type DraftLine } from '../ledger/posting';
import { CODE, accountIds } from '../ledger/chart-of-accounts';
import { createBill } from './purchases';
import { createInvoice } from './sales';
import {
  PERIOD_MONTHS, addDays, addMonths, leaseProblem, leaseSchedule, leaseTreatment, liabilityOn, maturity, remainingSchedule, rouOn,
  type LeaseClass, type LeaseFrequency, type LeasePeriodRow, type LeaseRole, type LeaseStandard, type LeaseTiming,
} from '../../leases/schedule';

const p = toPaiseFromSql;
const ymd = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10);

/** The accounts leases post to, made the first time they are needed. */
export const LEASE_ACCOUNTS = {
  rou: { code: '1660', name: 'Right-of-Use Assets', type: 'asset', subtype: 'right_of_use', description: 'Leased assets the company has the right to use, recognized at the present value of the lease payments.' },
  rouAccum: { code: '1665', name: 'Accumulated Depreciation – Right-of-Use Assets', type: 'asset', subtype: 'right_of_use', description: 'Depreciation and amortization of the right-of-use assets so far; a credit balance that nets against them.' },
  liability: { code: '2660', name: 'Lease Liabilities', type: 'liability', subtype: 'lease', description: 'The present value of the lease payments still to make. The part paid off within twelve months is current.' },
  interest: { code: '6962', name: 'Interest on Lease Liabilities', type: 'expense', subtype: null, description: 'The interest the lease liabilities accrue at the discount rate.' },
  depreciation: { code: '6972', name: 'Depreciation – Right-of-Use Assets', type: 'expense', subtype: 'depreciation', description: 'Straight-line depreciation of right-of-use assets over the lease term.' },
  operatingCost: { code: '6110', name: 'Operating Lease Cost', type: 'expense', subtype: null, description: 'The straight-line cost of operating leases under ASC 842.' },
  // Migration 152: the lessee's commencement costs and variable payments, and the lessor's side.
  clearing: { code: '1667', name: 'Lease Commencement Clearing', type: 'asset', subtype: null, description: 'Initial direct costs and lease payments made before a lease starts, less incentives received: moved into the right-of-use asset when it starts.' },
  variableCost: { code: '6112', name: 'Variable Lease Costs', type: 'expense', subtype: null, description: 'Lease payments that depend on sales or use, not in the lease liability: expensed as they fall due.' },
  netInvestment: { code: '1668', name: 'Net Investment in Leases', type: 'asset', subtype: 'lease_receivable', description: 'As lessor: the present value of the payments still to receive on finance leases, and of any unguaranteed residual value.' },
  leaseIncome: { code: '4810', name: 'Lease Income', type: 'income', subtype: null, description: 'As lessor: operating lease payments, income as they fall due.' },
  interestIncome: { code: '4811', name: 'Interest Income on Leases', type: 'income', subtype: null, description: 'As lessor: the interest a finance lease\'s net investment earns.' },
  variableIncome: { code: '4812', name: 'Variable Lease Income', type: 'income', subtype: null, description: 'As lessor: lease payments that depend on the lessee\'s sales or use.' },
  sellingProfit: { code: '4815', name: 'Selling Profit on Leases', type: 'income', subtype: null, description: 'As lessor: what a finance lease\'s net investment came to above (or below) the carrying amount of the asset leased out.' },
  remeasureGain: { code: '4816', name: 'Gain on Lease Remeasurement', type: 'income', subtype: null, description: 'A lease liability cut by more than its right-of-use asset was carried at.' },
} as const;
type LeaseAccount = keyof typeof LEASE_ACCOUNTS;

async function leaseAccount(trx: Trx, orgId: number, key: LeaseAccount): Promise<number> {
  const a = LEASE_ACCOUNTS[key];
  const acc = await accountIds(trx, orgId);
  if (acc[a.code]) return acc[a.code];
  const r = await trx.insertInto('accounts').values({
    org_id: orgId, code: a.code, name: a.name, type: a.type, subtype: a.subtype, is_system: 1, is_active: 1, description: a.description,
  }).executeTakeFirstOrThrow();
  return Number(r.insertId);
}

export interface LeaseInput {
  branchId: number;
  name: string;
  lessorId: number;
  standard: LeaseStandard;
  classification: LeaseClass;
  commencement: string;
  termMonths: number;
  paymentPaise: Paise;
  frequency: LeaseFrequency;
  timing: LeaseTiming;
  ratePct: number;
  /** The sales tax rate on each payment's bill; null or left out, the province's (Canada) or none. */
  taxRatePct?: number | null;
  notes?: string | null;
  /** Lessee or lessor (migration 152); the counterparty (lessorId) is then the lessor, a vendor, or the lessee, a customer. */
  role?: LeaseRole;
  idcPaise?: Paise; prepaidPaise?: Paise; incentivePaise?: Paise;
  /** A lessor's finance lease: the unguaranteed residual, the account the asset leased out is taken from, and its carrying amount. */
  residualPaise?: Paise; derecognizeAccountId?: number | null; carryingAmountPaise?: Paise;
}

const termsOf = (i: LeaseInput) => ({
  standard: i.standard, classification: i.classification, commencement: i.commencement, termMonths: i.termMonths,
  paymentCents: i.paymentPaise, frequency: i.frequency, timing: i.timing, ratePct: i.ratePct,
  role: i.role ?? 'lessee', idcCents: i.idcPaise ?? 0, prepaidCents: i.prepaidPaise ?? 0, incentiveCents: i.incentivePaise ?? 0, residualCents: i.residualPaise ?? 0,
});

/** Enter a lease, or change one not yet started: its schedule is worked out and kept. */
export async function saveLease(trx: Trx, orgId: number, userId: number | null, input: LeaseInput, id?: number): Promise<number> {
  const name = input.name?.trim();
  if (!name) throw badRequest('Give the lease a name: what is leased, and where.');
  const problem = leaseProblem(termsOf(input));
  if (problem) throw badRequest(problem);
  if (input.taxRatePct != null && !(input.taxRatePct >= 0 && input.taxRatePct <= 40)) throw badRequest('Give the sales tax rate as a per cent, 0 to 40, or leave it to the province.');
  const branch = await trx.selectFrom('branches').select('id').where('id', '=', input.branchId).where('org_id', '=', orgId).executeTakeFirst();
  if (!branch) throw notFound('That branch does not exist.');
  const role = input.role ?? 'lessee';
  const party = await trx.selectFrom('contacts').select(['id', 'kind']).where('id', '=', input.lessorId).where('org_id', '=', orgId).executeTakeFirst();
  if (role === 'lessee') {
    if (!party) throw badRequest('Choose the lessor: the vendor the payments are made to.');
    if (party.kind === 'customer') throw badRequest('The lessor has to be a vendor: the lease payments are bills from them.');
  } else {
    if (!party) throw badRequest('Choose the lessee: the customer the payments are invoiced to.');
    if (party.kind === 'vendor') throw badRequest('The lessee has to be a customer: the lease payments are invoiced to them.');
  }
  const lessorFinance = role === 'lessor' && input.classification === 'finance';
  if (lessorFinance) {
    if (!input.derecognizeAccountId) throw badRequest('Say which account the asset leased out is taken from (equipment, inventory…).');
    const a = await trx.selectFrom('accounts').select(['id', 'type']).where('id', '=', input.derecognizeAccountId).where('org_id', '=', orgId).executeTakeFirst();
    if (!a || a.type !== 'asset') throw badRequest('The asset leased out is taken from an asset account.');
    if (!((input.carryingAmountPaise ?? 0) >= 0)) throw badRequest('The carrying amount cannot be negative.');
  }

  let s;
  try { s = leaseSchedule(termsOf(input)); } catch (e) { throw badRequest(e instanceof Error ? e.message : String(e)); }
  const values = {
    branch_id: input.branchId, name, lessor_id: input.lessorId, standard: input.standard, classification: input.classification,
    commencement: input.commencement, term_months: input.termMonths, payment: toSqlFromPaise(input.paymentPaise),
    frequency: input.frequency, timing: input.timing, rate_pct: String(input.ratePct),
    tax_rate_pct: input.taxRatePct == null ? null : String(input.taxRatePct),
    initial_liability: toSqlFromPaise(s.initialLiabilityCents), initial_rou: toSqlFromPaise(s.initialRouCents),
    notes: input.notes?.trim() || null,
    role, initial_direct_costs: toSqlFromPaise(role === 'lessee' ? input.idcPaise ?? 0 : 0), prepaid: toSqlFromPaise(role === 'lessee' ? input.prepaidPaise ?? 0 : 0),
    incentives: toSqlFromPaise(role === 'lessee' ? input.incentivePaise ?? 0 : 0), residual_value: toSqlFromPaise(lessorFinance ? input.residualPaise ?? 0 : 0),
    derecognize_account_id: lessorFinance ? input.derecognizeAccountId ?? null : null, carrying_amount: toSqlFromPaise(lessorFinance ? input.carryingAmountPaise ?? 0 : 0),
  };
  let leaseId: number;
  if (id) {
    const l = await trx.selectFrom('leases').select(['id', 'status']).where('id', '=', id).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
    if (!l) throw notFound('That lease does not exist.');
    if (l.status !== 'draft') throw conflict('Only a lease not yet started can be changed. Undo its start first, if nothing has been billed or posted.');
    await trx.updateTable('leases').set(values).where('id', '=', id).execute();
    await trx.deleteFrom('lease_periods').where('lease_id', '=', id).execute();
    leaseId = id;
  } else {
    leaseId = Number((await trx.insertInto('leases').values({ ...values, org_id: orgId, status: 'draft', created_by_user_id: userId }).executeTakeFirstOrThrow()).insertId);
  }
  await trx.insertInto('lease_periods').values(s.rows.map((r) => ({
    org_id: orgId, lease_id: leaseId, period: r.period, start_date: r.start, end_date: r.end, payment_date: r.paymentDate,
    payment: toSqlFromPaise(r.paymentCents), interest: toSqlFromPaise(r.interestCents), rou_charge: toSqlFromPaise(r.rouChargeCents),
    lease_cost: toSqlFromPaise(r.leaseCostCents), closing_liability: toSqlFromPaise(r.closingLiabilityCents), closing_rou: toSqlFromPaise(r.closingRouCents),
  }))).execute();
  return leaseId;
}

export async function deleteLease(trx: Trx, orgId: number, id: number): Promise<{ name: string }> {
  const l = await trx.selectFrom('leases').select(['id', 'name', 'status']).where('id', '=', id).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
  if (!l) throw notFound('That lease does not exist.');
  if (l.status !== 'draft') throw conflict('A started lease cannot be deleted. Undo its start first, if nothing has been billed or posted.');
  await trx.deleteFrom('leases').where('id', '=', id).execute();
  return { name: l.name };
}

async function loadLease(trx: Executor, orgId: number, id: number) {
  const l = await trx.selectFrom('leases').selectAll().where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!l) throw notFound('That lease does not exist.');
  return l;
}

/** Start a lease: on the balance sheet, the right-of-use asset and the lease liability, on the commencement date. */
export async function activateLease(trx: Trx, orgId: number, userId: number | null, id: number): Promise<{ entryId: number | null }> {
  const l = await loadLease(trx, orgId, id);
  if (l.status !== 'draft') throw conflict(`${l.name} has already started.`);
  let entryId: number | null = null;
  if (l.role === 'lessor' && l.classification === 'finance') {
    // The asset leased out leaves at its carrying amount; the net investment comes in; the difference is the selling profit or loss.
    const ni = p(l.initial_liability), carrying = p(l.carrying_amount), profit = ni - carrying;
    const entry = await postEntry(trx, {
      orgId, branchId: l.branch_id, date: ymd(l.commencement), userId, module: 'accountant', sourceType: 'lease', sourceId: l.id,
      memo: `Lease commencement (lessor, finance): ${l.name}`,
      lines: [
        { accountId: await leaseAccount(trx, orgId, 'netInvestment'), debit: ni, contactId: l.lessor_id, description: `Net investment in the lease: ${l.name}` },
        { accountId: Number(l.derecognize_account_id), credit: carrying, description: `Asset leased out: ${l.name}` },
        { accountId: await leaseAccount(trx, orgId, 'sellingProfit'), credit: profit > 0 ? profit : 0, debit: profit < 0 ? -profit : 0, description: `Selling ${profit >= 0 ? 'profit' : 'loss'}: ${l.name}` },
      ],
    });
    entryId = entry.id;
  } else if (l.role !== 'lessor' && leaseTreatment(l.standard, l.classification) !== 'off') {
    const amount = p(l.initial_liability);
    const rou = p(l.initial_rou);
    // Initial direct costs and prepayments, less incentives, were booked to the clearing account when paid or received.
    const extras = rou - amount;
    const entry = await postEntry(trx, {
      orgId, branchId: l.branch_id, date: ymd(l.commencement), userId, module: 'accountant', sourceType: 'lease', sourceId: l.id,
      memo: `Lease commencement: ${l.name}`,
      lines: [
        { accountId: await leaseAccount(trx, orgId, 'rou'), debit: rou, description: `Right-of-use asset: ${l.name}` },
        { accountId: await leaseAccount(trx, orgId, 'liability'), credit: amount, contactId: l.lessor_id, description: `Lease liability: ${l.name}` },
        ...(extras ? [{ accountId: await leaseAccount(trx, orgId, 'clearing'), credit: extras > 0 ? extras : 0, debit: extras < 0 ? -extras : 0, description: `Initial direct costs and prepayments, less incentives: ${l.name}` }] : []),
      ],
    });
    entryId = entry.id;
  }
  await trx.updateTable('leases').set({ status: 'active', commencement_entry_id: entryId }).where('id', '=', id).execute();
  return { entryId };
}

/** Undo a start that was a mistake: only while nothing has been billed or posted from it. */
export async function undoLeaseStart(trx: Trx, orgId: number, userId: number | null, id: number, reason?: string | null): Promise<void> {
  const l = await loadLease(trx, orgId, id);
  if (l.status === 'draft') throw conflict(`${l.name} has not started.`);
  const used = await trx.selectFrom('lease_periods as lp').leftJoin('bills as b', 'b.id', 'lp.bill_id').leftJoin('invoices as i', 'i.id', 'lp.invoice_id')
    .select('lp.period').where('lp.lease_id', '=', id)
    .where((eb) => eb.or([
      eb('lp.entry_id', 'is not', null), eb.and([eb('lp.bill_id', 'is not', null), eb('b.status', '<>', 'void')]),
      eb.and([eb('lp.invoice_id', 'is not', null), eb('i.status', '<>', 'void')]),
    ]))
    .executeTakeFirst();
  if (used) throw conflict(`Payments or periods of ${l.name} are already in the books. Void those bills and reverse those entries first.`);
  if (l.commencement_entry_id) {
    await reverseEntry(trx, orgId, Number(l.commencement_entry_id), { userId, module: 'accountant', reason: reason ?? `Start of lease ${l.name} undone` });
  }
  const mods = await trx.selectFrom('lease_modifications').select('id').where('lease_id', '=', id).executeTakeFirst();
  if (mods) throw conflict(`${l.name} has been modified since it started; its start cannot be undone.`);
  await trx.updateTable('lease_periods').set({ bill_id: null, invoice_id: null, entry_id: null }).where('lease_id', '=', id).execute();
  await trx.updateTable('leases').set({ status: 'draft', commencement_entry_id: null }).where('id', '=', id).execute();
}

export interface LeaseRunResult { bills: { lease: string; period: number; number: string }[]; entries: number; ended: string[] }

/**
 * Bring the leases up to a date: each payment fallen due by then is raised as
 * a bill from the lessor, and each period ended by then is posted.
 */
export async function runLeases(trx: Trx, orgId: number, userId: number | null, through: string, onlyLeaseId?: number): Promise<LeaseRunResult> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(through)) throw badRequest('Say the date to bring the leases up to.');
  const out: LeaseRunResult = { bills: [], entries: 0, ended: [] };
  const leases = await trx.selectFrom('leases').selectAll().where('org_id', '=', orgId).where('status', '=', 'active')
    .$if(!!onlyLeaseId, (q) => q.where('id', '=', onlyLeaseId!)).orderBy('commencement').forUpdate().execute();
  for (const l of leases) {
    if (l.role === 'lessor') { await runLessorLease(trx, orgId, userId, l, through, out); continue; }
    const treatment = leaseTreatment(l.standard, l.classification);
    const periods = await trx.selectFrom('lease_periods as lp').leftJoin('bills as b', 'b.id', 'lp.bill_id')
      .select(['lp.id', 'lp.period', 'lp.start_date', 'lp.end_date', 'lp.payment_date', 'lp.payment', 'lp.interest', 'lp.rou_charge', 'lp.lease_cost', 'lp.bill_id', 'lp.entry_id', 'b.status as bill_status'])
      .where('lp.lease_id', '=', l.id).orderBy('lp.period').execute();
    const n = periods.length;
    for (const x of periods) {
      // The payment: a bill from the lessor, against the liability or to rent.
      const billed = x.bill_id && x.bill_status !== 'void';
      if (!billed && ymd(x.payment_date) <= through) {
        const accountId = treatment === 'off' ? (await accountIds(trx, orgId))[CODE.RENT] ?? null : await leaseAccount(trx, orgId, 'liability');
        const bill = await createBill(trx, orgId, userId, {
          branchId: l.branch_id, vendorId: l.lessor_id, vendorInvoiceNo: `LEASE-${l.id}-${x.period}`,
          date: ymd(x.payment_date), dueDate: ymd(x.payment_date), status: 'open',
          notes: `Lease payment ${x.period} of ${n}: ${l.name}`,
          duplicateReason: 'A scheduled lease payment (Accountant → Leases).',
          lines: [{
            accountId, description: `${l.name}: payment ${x.period} of ${n} (${ymd(x.start_date)} to ${ymd(x.end_date)})`, qty: 1,
            ratePaise: p(x.payment), ...(l.tax_rate_pct != null ? { gstRatePct: Number(l.tax_rate_pct) } : {}),
          }],
        });
        await trx.updateTable('lease_periods').set({ bill_id: bill.id }).where('id', '=', x.id).execute();
        out.bills.push({ lease: l.name, period: x.period, number: bill.internalNo });
      }
      // The period: interest and depreciation, or the straight-line cost.
      if (!x.entry_id && treatment !== 'off' && ymd(x.end_date) <= through) {
        const interest = p(x.interest), charge = p(x.rou_charge), cost = p(x.lease_cost);
        const lines: DraftLine[] = treatment === 'finance'
          ? [
              { accountId: await leaseAccount(trx, orgId, 'interest'), debit: interest, description: `Interest, period ${x.period}: ${l.name}` },
              { accountId: await leaseAccount(trx, orgId, 'liability'), credit: interest, contactId: l.lessor_id },
              { accountId: await leaseAccount(trx, orgId, 'depreciation'), debit: charge, description: `Depreciation, period ${x.period}: ${l.name}` },
              { accountId: await leaseAccount(trx, orgId, 'rouAccum'), credit: charge },
            ]
          : [
              { accountId: await leaseAccount(trx, orgId, 'operatingCost'), debit: cost, description: `Operating lease cost, period ${x.period}: ${l.name}` },
              { accountId: await leaseAccount(trx, orgId, 'liability'), credit: interest, contactId: l.lessor_id, description: 'Accretion of the lease liability' },
              { accountId: await leaseAccount(trx, orgId, 'rouAccum'), credit: charge, description: 'Amortization of the right-of-use asset' },
            ];
        const entry = await postEntry(trx, {
          orgId, branchId: l.branch_id, date: ymd(x.end_date), userId, module: 'accountant', sourceType: 'lease', sourceId: l.id,
          memo: `Lease period ${x.period} of ${n} (${ymd(x.start_date)} to ${ymd(x.end_date)}): ${l.name}`, lines,
        });
        await trx.updateTable('lease_periods').set({ entry_id: entry.id }).where('id', '=', x.id).execute();
        out.entries++;
      }
    }
    // Every payment billed and every period posted: the lease has run its course.
    const left = await trx.selectFrom('lease_periods as lp').leftJoin('bills as b', 'b.id', 'lp.bill_id').select('lp.id')
      .where('lp.lease_id', '=', l.id)
      .where((eb) => eb.or([
        eb('lp.bill_id', 'is', null), eb('b.status', '=', 'void'),
        ...(treatment !== 'off' ? [eb('lp.entry_id', 'is', null)] : []),
      ])).executeTakeFirst();
    if (!left) {
      await trx.updateTable('leases').set({ status: 'ended' }).where('id', '=', l.id).execute();
      out.ended.push(l.name);
    }
  }
  return out;
}

type LeaseRecord = Awaited<ReturnType<typeof loadLease>>;

/**
 * A lessor's lease brought up to a date: each payment fallen due invoiced to
 * the lessee (as lease income, or against the net investment), and, for a
 * finance lease, each period's interest income posted; at the end, any
 * residual value comes back into the books as the asset returned.
 */
async function runLessorLease(trx: Trx, orgId: number, userId: number | null, l: LeaseRecord, through: string, out: LeaseRunResult) {
  const finance = l.classification === 'finance';
  const periods = await trx.selectFrom('lease_periods as lp').leftJoin('invoices as i', 'i.id', 'lp.invoice_id')
    .select(['lp.id', 'lp.period', 'lp.start_date', 'lp.end_date', 'lp.payment_date', 'lp.payment', 'lp.interest', 'lp.invoice_id', 'lp.entry_id', 'i.status as invoice_status'])
    .where('lp.lease_id', '=', l.id).orderBy('lp.period').execute();
  const n = periods.length;
  for (const x of periods) {
    const invoiced = x.invoice_id && x.invoice_status !== 'void';
    if (!invoiced && ymd(x.payment_date) <= through) {
      const inv = await createInvoice(trx, orgId, userId, {
        branchId: l.branch_id, customerId: l.lessor_id, date: ymd(x.payment_date), dueDate: ymd(x.payment_date), status: 'approved',
        notes: `Lease payment ${x.period} of ${n}: ${l.name}`,
        lines: [{
          description: `${l.name}: payment ${x.period} of ${n} (${ymd(x.start_date)} to ${ymd(x.end_date)})`, qty: 1, ratePaise: p(x.payment),
          accountId: await leaseAccount(trx, orgId, finance ? 'netInvestment' : 'leaseIncome'),
          ...(l.tax_rate_pct != null ? { gstRatePct: Number(l.tax_rate_pct) } : {}),
        }],
      });
      await trx.updateTable('lease_periods').set({ invoice_id: inv.id }).where('id', '=', x.id).execute();
      out.bills.push({ lease: l.name, period: x.period, number: inv.number });
    }
    if (finance && !x.entry_id && ymd(x.end_date) <= through) {
      const interest = p(x.interest);
      const entry = await postEntry(trx, {
        orgId, branchId: l.branch_id, date: ymd(x.end_date), userId, module: 'accountant', sourceType: 'lease', sourceId: l.id,
        memo: `Lease period ${x.period} of ${n}, interest income: ${l.name}`,
        lines: [
          { accountId: await leaseAccount(trx, orgId, 'netInvestment'), debit: interest, contactId: l.lessor_id, description: `Interest, period ${x.period}: ${l.name}` },
          { accountId: await leaseAccount(trx, orgId, 'interestIncome'), credit: interest },
        ],
      });
      await trx.updateTable('lease_periods').set({ entry_id: entry.id }).where('id', '=', x.id).execute();
      out.entries++;
    }
  }
  const after = await trx.selectFrom('lease_periods as lp').leftJoin('invoices as i', 'i.id', 'lp.invoice_id').select('lp.id')
    .where('lp.lease_id', '=', l.id)
    .where((eb) => eb.or([eb('lp.invoice_id', 'is', null), eb('i.status', '=', 'void'), ...(finance ? [eb('lp.entry_id', 'is', null)] : [])]))
    .executeTakeFirst();
  if (!after) {
    const residual = p(l.residual_value);
    if (finance && residual && !l.end_entry_id) {
      const last = periods.at(-1)!;
      const entry = await postEntry(trx, {
        orgId, branchId: l.branch_id, date: ymd(last.end_date), userId, module: 'accountant', sourceType: 'lease', sourceId: l.id,
        memo: `Lease ended, asset returned at its residual value: ${l.name}`,
        lines: [
          { accountId: Number(l.derecognize_account_id), debit: residual, description: `Asset returned: ${l.name}` },
          { accountId: await leaseAccount(trx, orgId, 'netInvestment'), credit: residual, contactId: l.lessor_id },
        ],
      });
      await trx.updateTable('leases').set({ end_entry_id: entry.id }).where('id', '=', l.id).execute();
      out.entries++;
    }
    await trx.updateTable('leases').set({ status: 'ended' }).where('id', '=', l.id).execute();
    out.ended.push(l.name);
  }
}

// ── Variable payments and modifications (migration 152) ──────────────────────

/** A payment the liability does not hold (a share of sales, a usage charge): billed (or, as lessor, invoiced) and taken to income or expense. */
export async function recordVariablePayment(trx: Trx, orgId: number, userId: number | null, id: number, input: { date: string; amountPaise: Paise; description: string }) {
  const l = await loadLease(trx, orgId, id);
  if (l.status === 'draft') throw conflict(`${l.name} has not started.`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw badRequest('Give the date the payment fell due.');
  if (!(input.amountPaise > 0)) throw badRequest('Give the amount, above nil.');
  if (!input.description.trim()) throw badRequest('Say what the payment is for: the sales it is a share of, the usage it charges.');
  const tax = l.tax_rate_pct != null ? { gstRatePct: Number(l.tax_rate_pct) } : {};
  let billId: number | null = null, invoiceId: number | null = null, number: string;
  if (l.role === 'lessor') {
    const inv = await createInvoice(trx, orgId, userId, {
      branchId: l.branch_id, customerId: l.lessor_id, date: input.date, dueDate: input.date, status: 'approved', notes: `Variable lease payment: ${l.name}`,
      lines: [{ description: `${l.name}: ${input.description.trim()}`, qty: 1, ratePaise: input.amountPaise, accountId: await leaseAccount(trx, orgId, 'variableIncome'), ...tax }],
    });
    invoiceId = inv.id; number = inv.number;
  } else {
    const bill = await createBill(trx, orgId, userId, {
      branchId: l.branch_id, vendorId: l.lessor_id, vendorInvoiceNo: `LEASE-${l.id}-V${Date.now().toString().slice(-6)}`, date: input.date, dueDate: input.date, status: 'open',
      notes: `Variable lease payment: ${l.name}`, duplicateReason: 'A variable lease payment (Accountant → Leases).',
      lines: [{ accountId: await leaseAccount(trx, orgId, 'variableCost'), description: `${l.name}: ${input.description.trim()}`, qty: 1, ratePaise: input.amountPaise, ...tax }],
    });
    billId = bill.id; number = bill.internalNo;
  }
  const row = Number((await trx.insertInto('lease_variable_payments').values({
    org_id: orgId, lease_id: id, payment_date: input.date, amount: toSqlFromPaise(input.amountPaise), description: input.description.trim().slice(0, 300),
    bill_id: billId, invoice_id: invoiceId, created_by_user_id: userId,
  }).executeTakeFirstOrThrow()).insertId);
  return { id: row, number };
}

type ModRow = { effective_date: unknown; liability_after: string; liability_before: string; rou_adjustment: string; entry_id: number | null };
/** The liability and asset bases on a date: what was recognized at commencement, moved by each modification effective by then. */
function bases(l: { initial_liability: string; initial_rou: string }, mods: ModRow[], date: string) {
  let L = p(l.initial_liability), R = p(l.initial_rou);
  for (const m of mods) if (ymd(m.effective_date) <= date) { L += p(m.liability_after) - p(m.liability_before); R += p(m.rou_adjustment); }
  return { L, R };
}
/** The liability on a date, modifications included. */
function liabilityAt(l: { initial_liability: string; initial_rou: string }, mods: ModRow[], rows: LeasePeriodRow[], date: string) {
  return liabilityOn(bases(l, mods, date).L, rows, date);
}
function rouAt(l: { initial_liability: string; initial_rou: string }, mods: ModRow[], rows: LeasePeriodRow[], date: string) {
  return rouOn(bases(l, mods, date).R, rows, date);
}
function currentAt(l: { initial_liability: string; initial_rou: string }, mods: ModRow[], rows: LeasePeriodRow[], date: string) {
  return liabilityAt(l, mods, rows, date) - liabilityAt(l, mods, rows, addMonths(date, 12));
}

export interface ModificationInput { effectiveDate: string; paymentPaise: Paise; termMonths: number; ratePct: number; reason: string }

/**
 * A modification or remeasurement from a period's start (IFRS 16.39–46, ASC
 * 842-10-35-4, 842-20-35-5): every period before it must be in the books
 * and none from it yet. The liability is measured again at the present value
 * of the payments left at the revised rate, the right-of-use asset adjusted by
 * the same amount (to nil at most, any excess a gain), and the periods left
 * planned again. Off the balance sheet (short-term, low-value, a lessor's
 * operating lease) only the payments change. A lessor's finance lease is
 * modified by ending it and entering the new one.
 */
export async function modifyLease(trx: Trx, orgId: number, userId: number | null, id: number, input: ModificationInput) {
  const l = await loadLease(trx, orgId, id);
  if (l.status !== 'active') throw conflict(`${l.name} is ${l.status}: only a running lease is modified.`);
  if (l.role === 'lessor' && l.classification === 'finance') throw conflict('A lessor\'s finance lease is modified by ending it and entering the new lease.');
  if (!input.reason.trim()) throw badRequest('Say why: a new payment, an extension, an index change, a shorter term.');
  const treatment = leaseTreatment(l.standard, l.classification, l.role);
  const periods = await trx.selectFrom('lease_periods as lp').leftJoin('bills as b', 'b.id', 'lp.bill_id').leftJoin('invoices as i', 'i.id', 'lp.invoice_id')
    .selectAll('lp').select(['b.status as bill_status', 'i.status as invoice_status'])
    .where('lp.lease_id', '=', id).orderBy('lp.period').execute();
  const k = periods.find((x) => ymd(x.start_date) === input.effectiveDate);
  if (!k) throw badRequest(`A modification takes effect at the start of a payment period: ${periods.slice(0, 6).map((x) => ymd(x.start_date)).join(', ')}…`);
  const docOf = (x: (typeof periods)[number]) => (l.role === 'lessor' ? x.invoice_id && x.invoice_status !== 'void' : x.bill_id && x.bill_status !== 'void');
  const before = periods.filter((x) => x.period < k.period);
  const fromK = periods.filter((x) => x.period >= k.period);
  if (before.some((x) => !docOf(x) || (treatment !== 'off' && !x.entry_id))) throw conflict('Bring the lease up to date first: every period before the change is billed and posted.');
  if (fromK.some((x) => docOf(x) || x.entry_id)) throw conflict('A payment or period from the effective date is already in the books. Void it first, or choose a later date.');
  const m = PERIOD_MONTHS[l.frequency];
  const elapsed = (k.period - 1) * m;
  const monthsLeft = input.termMonths - elapsed;
  if (monthsLeft < m) throw badRequest(`The revised term has to run past the effective date: more than ${elapsed} months.`);
  const mods = await trx.selectFrom('lease_modifications').selectAll().where('lease_id', '=', id).orderBy('effective_date').execute();
  const rows = rowsOf(periods as unknown as PeriodRow[]);
  const dayBefore = addDays(input.effectiveDate, -1);
  const onBalance = treatment !== 'off';
  const carrying = onBalance ? liabilityAt(l, mods, rows, dayBefore) : 0;
  const rouCarrying = onBalance ? rouAt(l, mods, rows, dayBefore) : 0;
  let plan;
  try {
    plan = remainingSchedule({ treatment, fromPeriod: k.period, start: input.effectiveDate, monthsLeft, paymentCents: input.paymentPaise, ratePct: input.ratePct, frequency: l.frequency, timing: l.timing, liabilityCents: carrying, rouCents: rouCarrying });
  } catch (e) { throw badRequest(e instanceof Error ? e.message : String(e)); }
  let entryId: number | null = null;
  if (onBalance && (plan.liabilityDeltaCents || plan.gainCents)) {
    const d = plan.liabilityDeltaCents, adj = plan.rouAdjustmentCents;
    const entry = await postEntry(trx, {
      orgId, branchId: l.branch_id, date: input.effectiveDate, userId, module: 'accountant', sourceType: 'lease', sourceId: l.id,
      memo: `Lease remeasured from ${input.effectiveDate}: ${l.name} (${input.reason.trim().slice(0, 120)})`,
      lines: [
        { accountId: await leaseAccount(trx, orgId, 'liability'), credit: d > 0 ? d : 0, debit: d < 0 ? -d : 0, contactId: l.lessor_id, description: `Lease liability remeasured: ${l.name}` },
        { accountId: await leaseAccount(trx, orgId, 'rou'), debit: adj > 0 ? adj : 0, credit: adj < 0 ? -adj : 0, description: `Right-of-use asset adjusted: ${l.name}` },
        ...(plan.gainCents ? [{ accountId: await leaseAccount(trx, orgId, 'remeasureGain'), credit: plan.gainCents, description: 'The liability\'s cut beyond the asset' }] : []),
      ],
    });
    entryId = entry.id;
  }
  await trx.deleteFrom('lease_periods').where('lease_id', '=', id).where('period', '>=', k.period).execute();
  await trx.insertInto('lease_periods').values(plan.rows.map((r) => ({
    org_id: orgId, lease_id: id, period: r.period, start_date: r.start, end_date: r.end, payment_date: r.paymentDate,
    payment: toSqlFromPaise(r.paymentCents), interest: toSqlFromPaise(r.interestCents), rou_charge: toSqlFromPaise(r.rouChargeCents),
    lease_cost: toSqlFromPaise(r.leaseCostCents), closing_liability: toSqlFromPaise(r.closingLiabilityCents), closing_rou: toSqlFromPaise(r.closingRouCents),
  }))).execute();
  await trx.insertInto('lease_modifications').values({
    org_id: orgId, lease_id: id, effective_date: input.effectiveDate, from_period: k.period, reason: input.reason.trim().slice(0, 300),
    old_payment: l.payment, new_payment: toSqlFromPaise(input.paymentPaise), old_term_months: l.term_months, new_term_months: input.termMonths,
    old_rate_pct: l.rate_pct, new_rate_pct: String(input.ratePct),
    liability_before: toSqlFromPaise(carrying), liability_after: toSqlFromPaise(onBalance ? plan.liabilityAfterCents : 0),
    rou_adjustment: toSqlFromPaise(plan.rouAdjustmentCents), gain: toSqlFromPaise(plan.gainCents), entry_id: entryId, created_by_user_id: userId,
  }).execute();
  await trx.updateTable('leases').set({ payment: toSqlFromPaise(input.paymentPaise), term_months: input.termMonths, rate_pct: String(input.ratePct) }).where('id', '=', id).execute();
  return { entryId, liabilityBeforePaise: carrying, liabilityAfterPaise: onBalance ? plan.liabilityAfterCents : 0, rouAdjustmentPaise: plan.rouAdjustmentCents, gainPaise: plan.gainCents, periods: plan.periods };
}

type PeriodRow = { period: number; start_date: unknown; end_date: unknown; payment_date: unknown; payment: string; interest: string; rou_charge: string; lease_cost: string; closing_liability: string; closing_rou: string; bill_id: number | null; entry_id: number | null };
const rowsOf = (ps: PeriodRow[]): LeasePeriodRow[] => ps.map((x) => ({
  period: x.period, start: ymd(x.start_date), end: ymd(x.end_date), paymentDate: ymd(x.payment_date), paymentCents: p(x.payment),
  interestCents: p(x.interest), rouChargeCents: p(x.rou_charge), leaseCostCents: p(x.lease_cost),
  closingLiabilityCents: p(x.closing_liability), closingRouCents: p(x.closing_rou),
}));

async function modsOf(ex: Executor, ids: number[]) {
  if (!ids.length) return new Map<number, ModRow[]>();
  const rows = await ex.selectFrom('lease_modifications').select(['lease_id', 'effective_date', 'liability_after', 'liability_before', 'rou_adjustment', 'entry_id'])
    .where('lease_id', 'in', ids).orderBy('effective_date').execute();
  const by = new Map<number, ModRow[]>();
  for (const r of rows) by.set(Number(r.lease_id), [...(by.get(Number(r.lease_id)) ?? []), r]);
  return by;
}

export async function listLeases(ex: Executor, orgId: number, asOf: string, role: LeaseRole = 'lessee') {
  const leases = await ex.selectFrom('leases as l').innerJoin('contacts as c', 'c.id', 'l.lessor_id').innerJoin('branches as b', 'b.id', 'l.branch_id')
    .select(['l.id', 'l.name', 'l.role', 'l.standard', 'l.classification', 'l.commencement', 'l.term_months', 'l.payment', 'l.frequency', 'l.timing', 'l.rate_pct',
      'l.initial_liability', 'l.initial_rou', 'l.status', 'c.display_name as lessor', 'b.name as branch'])
    .where('l.org_id', '=', orgId).where('l.role', '=', role).orderBy('l.commencement', 'desc').execute();
  const periods = leases.length
    ? await ex.selectFrom('lease_periods').selectAll().where('org_id', '=', orgId).where('lease_id', 'in', leases.map((l) => l.id)).orderBy('period').execute()
    : [];
  const mods = await modsOf(ex, leases.map((l) => Number(l.id)));
  return leases.map((l) => {
    const mine = periods.filter((x) => x.lease_id === l.id) as unknown as PeriodRow[];
    const rows = rowsOf(mine);
    const treatment = leaseTreatment(l.standard, l.classification, l.role);
    const onBalance = treatment !== 'off' && l.status !== 'draft';
    const m = mods.get(Number(l.id)) ?? [];
    const next = rows.find((x) => x.paymentDate > asOf);
    return {
      id: String(l.id), name: l.name, role: l.role, lessor: l.lessor, branch: l.branch, standard: l.standard, classification: l.classification, treatment,
      commencement: ymd(l.commencement), termMonths: l.term_months, paymentPaise: p(l.payment), frequency: l.frequency, timing: l.timing,
      ratePct: Number(l.rate_pct), status: l.status, initialLiabilityPaise: p(l.initial_liability),
      // As lessor, "liability" is the net investment receivable.
      liabilityPaise: onBalance ? liabilityAt(l, m, rows, asOf) : 0,
      currentPaise: onBalance ? currentAt(l, m, rows, asOf) : 0,
      rouPaise: onBalance && l.role === 'lessee' ? rouAt(l, m, rows, asOf) : 0,
      nextPayment: next ? { date: next.paymentDate, paise: next.paymentCents } : null,
      billed: mine.filter((x) => (x as unknown as { bill_id: number | null; invoice_id: number | null }).bill_id || (x as unknown as { invoice_id: number | null }).invoice_id).length,
      posted: mine.filter((x) => x.entry_id).length, periods: rows.length, modifications: m.length,
    };
  });
}

export async function leaseDetail(ex: Executor, orgId: number, id: number) {
  const l = await loadLease(ex, orgId, id);
  const party = await ex.selectFrom('contacts').select('display_name').where('id', '=', l.lessor_id).executeTakeFirst();
  const periods = await ex.selectFrom('lease_periods as lp').leftJoin('bills as b', 'b.id', 'lp.bill_id').leftJoin('invoices as i', 'i.id', 'lp.invoice_id')
    .leftJoin('journal_entries as je', 'je.id', 'lp.entry_id')
    .select(['lp.period', 'lp.start_date', 'lp.end_date', 'lp.payment_date', 'lp.payment', 'lp.interest', 'lp.rou_charge', 'lp.lease_cost',
      'lp.closing_liability', 'lp.closing_rou', 'lp.bill_id', 'lp.invoice_id', 'lp.entry_id', 'b.internal_no as bill_no', 'b.status as bill_status',
      'i.number as invoice_no', 'i.status as invoice_status', 'je.entry_no'])
    .where('lp.lease_id', '=', id).orderBy('lp.period').execute();
  const [modifications, variable] = await Promise.all([
    ex.selectFrom('lease_modifications').selectAll().where('lease_id', '=', id).orderBy('effective_date').execute(),
    ex.selectFrom('lease_variable_payments').selectAll().where('lease_id', '=', id).orderBy('payment_date').execute(),
  ]);
  return {
    id: String(l.id), name: l.name, role: l.role, lessorId: String(l.lessor_id), lessor: party?.display_name ?? '', branchId: String(l.branch_id),
    standard: l.standard, classification: l.classification, treatment: leaseTreatment(l.standard, l.classification, l.role),
    commencement: ymd(l.commencement), termMonths: l.term_months, paymentPaise: p(l.payment), frequency: l.frequency, timing: l.timing,
    ratePct: Number(l.rate_pct), taxRatePct: l.tax_rate_pct == null ? null : Number(l.tax_rate_pct), status: l.status, notes: l.notes,
    initialLiabilityPaise: p(l.initial_liability), initialRouPaise: p(l.initial_rou),
    idcPaise: p(l.initial_direct_costs), prepaidPaise: p(l.prepaid), incentivePaise: p(l.incentives),
    residualPaise: p(l.residual_value), derecognizeAccountId: l.derecognize_account_id ? String(l.derecognize_account_id) : null, carryingAmountPaise: p(l.carrying_amount),
    periods: periods.map((x) => ({
      period: x.period, start: ymd(x.start_date), end: ymd(x.end_date), paymentDate: ymd(x.payment_date), paymentPaise: p(x.payment),
      interestPaise: p(x.interest), rouChargePaise: p(x.rou_charge), leaseCostPaise: p(x.lease_cost),
      closingLiabilityPaise: p(x.closing_liability), closingRouPaise: p(x.closing_rou),
      bill: x.bill_id && x.bill_status !== 'void' ? { id: String(x.bill_id), number: x.bill_no } : null,
      invoice: x.invoice_id && x.invoice_status !== 'void' ? { id: String(x.invoice_id), number: x.invoice_no } : null,
      entryNo: x.entry_id ? x.entry_no : null,
    })),
    modifications: modifications.map((m) => ({
      effectiveDate: ymd(m.effective_date), fromPeriod: m.from_period, reason: m.reason, oldPaymentPaise: p(m.old_payment), newPaymentPaise: p(m.new_payment),
      oldTermMonths: m.old_term_months, newTermMonths: m.new_term_months, oldRatePct: Number(m.old_rate_pct), newRatePct: Number(m.new_rate_pct),
      liabilityBeforePaise: p(m.liability_before), liabilityAfterPaise: p(m.liability_after), rouAdjustmentPaise: p(m.rou_adjustment), gainPaise: p(m.gain),
    })),
    variablePayments: variable.map((v) => ({ id: String(v.id), date: ymd(v.payment_date), amountPaise: p(v.amount), description: v.description, billId: v.bill_id ? String(v.bill_id) : null, invoiceId: v.invoice_id ? String(v.invoice_id) : null })),
  };
}

/** What an account holds on a date: debits less credits. */
async function balanceOn(ex: Executor, orgId: number, code: string, date: string): Promise<number> {
  const { rows } = await sql<{ b: string | null }>`
    SELECT SUM(jl.debit - jl.credit) AS b FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
     WHERE jl.org_id = ${orgId} AND a.code = ${code} AND jl.entry_date <= ${date}`.execute(ex);
  return p(rows[0]?.b ?? '0');
}

/**
 * The lessee's disclosures on a date (IFRS 16.47–60, ASC 842-20-45 and -50,
 * ASPE 3065.23–.27): the liability, current and non-current; the right-of-use
 * assets; the maturity analysis of the payments still to come; and, for the
 * year to the date, the interest, depreciation, operating lease cost, variable
 * payments and the short-term and other leases kept as rent. Checked against
 * the ledger. The lessor's (IFRS 16.89–97, ASC 842-30-50): the net investment
 * in finance leases and its interest income, the selling profit, operating
 * lease income and the receipts still to come, year by year.
 */
export async function leaseDisclosure(ex: Executor, orgId: number, asOf: string, from?: string) {
  // The year to the date: the twelve months ending on it, unless a start is named.
  const yearFrom = from ?? addDays(addMonths(asOf, -12), 1);
  const inYear = (d: string) => d >= yearFrom && d <= asOf;
  const leases = await ex.selectFrom('leases').selectAll().where('org_id', '=', orgId).where('status', '<>', 'draft').execute();
  const periods = leases.length
    ? await ex.selectFrom('lease_periods as lp').leftJoin('bills as b', 'b.id', 'lp.bill_id').leftJoin('invoices as i', 'i.id', 'lp.invoice_id')
      .selectAll('lp').select(['b.status as bill_status', 'i.status as invoice_status'])
      .where('lp.org_id', '=', orgId).where('lp.lease_id', 'in', leases.map((l) => l.id)).orderBy('lp.period').execute()
    : [];
  const mods = await modsOf(ex, leases.map((l) => Number(l.id)));
  const variable = leases.length
    ? await ex.selectFrom('lease_variable_payments').select(['lease_id', 'payment_date', 'amount']).where('org_id', '=', orgId).where('lease_id', 'in', leases.map((l) => l.id)).execute()
    : [];
  let liability = 0, current = 0, rou = 0, interest = 0, depreciation = 0, operatingCost = 0, rent = 0, variableCost = 0;
  // What the books should hold from what has been billed and posted so far, and what is still to do.
  let booksLiability = 0, booksRou = 0, unbilled = 0, unposted = 0;
  const years = [0, 0, 0, 0, 0];
  let later = 0, undiscounted = 0;
  // The lessor's side.
  const lessor = { netInvestment: 0, current: 0, interestIncome: 0, sellingProfit: 0, operatingIncome: 0, variableIncome: 0, receipts: [0, 0, 0, 0, 0], laterReceipts: 0, booksNetInvestment: 0, leases: 0 };
  for (const l of leases) {
    const rows = rowsOf(periods.filter((x) => x.lease_id === l.id) as unknown as PeriodRow[]);
    const treatment = leaseTreatment(l.standard, l.classification, l.role);
    const m = mods.get(Number(l.id)) ?? [];
    const varIn = variable.filter((v) => v.lease_id === l.id && inYear(ymd(v.payment_date))).reduce((t, v) => t + p(v.amount), 0);
    if (l.role === 'lessor') {
      lessor.leases++;
      lessor.variableIncome += varIn;
      for (const x of rows.filter((r) => r.paymentDate > asOf)) {
        let y = 0;
        while (y < 5 && x.paymentDate > addMonths(asOf, 12 * (y + 1))) y++;
        if (y < 5) lessor.receipts[y] += x.paymentCents; else lessor.laterReceipts += x.paymentCents;
      }
      if (treatment === 'off') { lessor.operatingIncome += rows.filter((x) => inYear(x.paymentDate)).reduce((t, x) => t + x.paymentCents, 0); continue; }
      if (ymd(l.commencement) > asOf) continue;
      lessor.netInvestment += liabilityAt(l, m, rows, asOf);
      lessor.current += currentAt(l, m, rows, asOf);
      lessor.interestIncome += rows.filter((x) => inYear(x.end)).reduce((t, x) => t + x.interestCents, 0);
      if (inYear(ymd(l.commencement))) lessor.sellingProfit += p(l.initial_liability) - p(l.carrying_amount);
      lessor.booksNetInvestment += p(l.initial_liability);
      for (const x of periods.filter((y) => y.lease_id === l.id)) {
        if (x.invoice_id && x.invoice_status !== 'void' && x.invoice_status !== 'draft' && ymd(x.payment_date) <= asOf) lessor.booksNetInvestment -= p(x.payment);
        if (x.entry_id && ymd(x.end_date) <= asOf) lessor.booksNetInvestment += p(x.interest);
      }
      if (l.end_entry_id && ymd(rows.at(-1)!.end) <= asOf) lessor.booksNetInvestment -= p(l.residual_value);
      continue;
    }
    variableCost += varIn;
    if (treatment === 'off') {
      rent += rows.filter((x) => inYear(x.paymentDate)).reduce((s, x) => s + x.paymentCents, 0);
      continue;
    }
    if (ymd(l.commencement) > asOf) continue;
    const mine = periods.filter((x) => x.lease_id === l.id);
    const b = bases(l, m.filter((x) => x.entry_id), asOf);
    booksLiability += b.L;
    booksRou += b.R;
    for (const x of mine) {
      const billed = !!x.bill_id && x.bill_status !== 'void';
      if (billed && x.bill_status !== 'draft' && ymd(x.payment_date) <= asOf) booksLiability -= p(x.payment);
      if (x.entry_id && ymd(x.end_date) <= asOf) { booksLiability += p(x.interest); booksRou -= p(x.rou_charge); }
      if (!billed && ymd(x.payment_date) <= asOf) unbilled++;
      if (!x.entry_id && ymd(x.end_date) <= asOf) unposted++;
    }
    liability += liabilityAt(l, m, rows, asOf);
    current += currentAt(l, m, rows, asOf);
    rou += rouAt(l, m, rows, asOf);
    const mt = maturity(bases(l, m, asOf).L, rows, asOf);
    mt.years.forEach((v, i) => { years[i] += v; });
    later += mt.later; undiscounted += mt.total;
    for (const x of rows.filter((r) => inYear(r.end))) {
      if (treatment === 'finance') { interest += x.interestCents; depreciation += x.rouChargeCents; } else operatingCost += x.leaseCostCents;
    }
  }
  const ledger = {
    liability: -(await balanceOn(ex, orgId, LEASE_ACCOUNTS.liability.code, asOf)),
    rou: (await balanceOn(ex, orgId, LEASE_ACCOUNTS.rou.code, asOf)) + (await balanceOn(ex, orgId, LEASE_ACCOUNTS.rouAccum.code, asOf)),
    netInvestment: await balanceOn(ex, orgId, LEASE_ACCOUNTS.netInvestment.code, asOf),
  };
  return {
    asOf, from: yearFrom,
    liability, current, nonCurrent: liability - current, rou,
    maturity: { years, later, total: undiscounted, interest: undiscounted - liability },
    costs: { interest, depreciation, operatingCost, rent, variable: variableCost },
    lessor: lessor.leases ? {
      netInvestment: lessor.netInvestment, current: lessor.current, nonCurrent: lessor.netInvestment - lessor.current,
      interestIncome: lessor.interestIncome, sellingProfit: lessor.sellingProfit, operatingIncome: lessor.operatingIncome, variableIncome: lessor.variableIncome,
      receipts: { years: lessor.receipts, later: lessor.laterReceipts, total: lessor.receipts.reduce((t, v) => t + v, 0) + lessor.laterReceipts },
    } : null,
    ledger,
    // Payments fallen due but not yet billed, and periods ended but not yet posted: "Bring leases up to date" posts them.
    behind: { unbilled, unposted },
    checks: [
      { label: 'Lease liabilities agree with the ledger', ok: ledger.liability === booksLiability, books: ledger.liability, schedule: booksLiability },
      { label: 'Right-of-use assets agree with the ledger', ok: ledger.rou === booksRou, books: ledger.rou, schedule: booksRou },
      ...(lessor.leases ? [{ label: 'Net investment in leases agrees with the ledger', ok: ledger.netInvestment === lessor.booksNetInvestment, books: ledger.netInvestment, schedule: lessor.booksNetInvestment }] : []),
    ],
  };
}

/** The current portion of the lessee's lease liabilities on a date, for the balance sheet (reports/us-gaap.ts). */
export async function leaseCurrentPortion(ex: Executor, orgId: number, asOf: string, branchId?: number): Promise<number> {
  const leases = await ex.selectFrom('leases').select(['id', 'standard', 'classification', 'initial_liability', 'initial_rou', 'commencement'])
    .where('org_id', '=', orgId).where('role', '=', 'lessee').where('status', '<>', 'draft').$if(!!branchId, (q) => q.where('branch_id', '=', branchId!)).execute();
  const on = leases.filter((l) => leaseTreatment(l.standard, l.classification) !== 'off' && ymd(l.commencement) <= asOf);
  if (!on.length) return 0;
  const periods = await ex.selectFrom('lease_periods').selectAll().where('org_id', '=', orgId).where('lease_id', 'in', on.map((l) => l.id)).execute();
  const mods = await modsOf(ex, on.map((l) => Number(l.id)));
  return on.reduce((s, l) => s + currentAt(l, mods.get(Number(l.id)) ?? [], rowsOf(periods.filter((x) => x.lease_id === l.id).sort((a, b) => a.period - b.period) as unknown as PeriodRow[]), asOf), 0);
}

/**
 * What the lessee's leases did to cash in a period, for the cash flow
 * statement (reports/us-gaap.ts): the lease liabilities recognized for new
 * leases, which moved no cash (shown as a non-cash transaction), and the
 * principal paid on finance leases (financing activities, ASC 842-20-45-5;
 * under IFRS 16 every lease on the balance sheet is kept this way). Only what
 * is in the books counts: payments billed and periods posted. A
 * remeasurement moves no cash either.
 */
export async function leaseCashFlows(ex: Executor, orgId: number, from: string, to: string, branchId?: number): Promise<{ newLeasesPaise: number; financePrincipalPaise: number }> {
  const leases = await ex.selectFrom('leases').select(['id', 'standard', 'classification', 'initial_liability', 'commencement', 'commencement_entry_id'])
    .where('org_id', '=', orgId).where('role', '=', 'lessee').where('status', '<>', 'draft').$if(!!branchId, (q) => q.where('branch_id', '=', branchId!)).execute();
  const on = leases.filter((l) => leaseTreatment(l.standard, l.classification) !== 'off');
  if (!on.length) return { newLeasesPaise: 0, financePrincipalPaise: 0 };
  const inPeriod = (d: unknown) => ymd(d) >= from && ymd(d) <= to;
  const mods = await modsOf(ex, on.map((l) => Number(l.id)));
  const newLeasesPaise = on.filter((l) => l.commencement_entry_id && inPeriod(l.commencement)).reduce((t, l) => t + p(l.initial_liability), 0)
    // A remeasurement that raised the liability is a non-cash addition like a new lease; one that cut it, the reverse.
    + on.flatMap((l) => mods.get(Number(l.id)) ?? []).filter((m) => m.entry_id && inPeriod(m.effective_date)).reduce((t, m) => t + p(m.liability_after) - p(m.liability_before), 0);
  const finance = on.filter((l) => leaseTreatment(l.standard, l.classification) === 'finance').map((l) => l.id);
  let financePrincipalPaise = 0;
  if (finance.length) {
    const ps = await ex.selectFrom('lease_periods as lp').leftJoin('bills as b', 'b.id', 'lp.bill_id')
      .select(['lp.payment_date', 'lp.end_date', 'lp.payment', 'lp.interest', 'lp.bill_id', 'lp.entry_id', 'b.status as bill_status'])
      .where('lp.lease_id', 'in', finance).execute();
    for (const x of ps) {
      if (x.bill_id && x.bill_status !== 'void' && x.bill_status !== 'draft' && inPeriod(x.payment_date)) financePrincipalPaise -= p(x.payment);
      if (x.entry_id && inPeriod(x.end_date)) financePrincipalPaise += p(x.interest);
    }
  }
  return { newLeasesPaise, financePrincipalPaise };
}
