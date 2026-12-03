import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Franchise accounting, as the franchisor (migration 146). A franchisee's
// agreement carries its royalty rate and marketing-fund rate on the gross
// sales it reports, a minimum royalty a period owes whatever the sales, and
// the initial fee. Each sales report raises the royalty invoice (royalty and
// marketing fund as two lines, so each has its own income account), with the
// sales tax the invoice works out. The initial fee is invoiced when the
// agreement is entered and recognized over the term (revenue-recognition.ts),
// as ASC 606 and IFRS 15 treat a franchise right granted over time.
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor, Trx } from '../db';
import type { Paise } from '../../types';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { badRequest, conflict, notFound } from '../http';
import { accountIds } from '../ledger/chart-of-accounts';
import { createInvoice } from './sales';
import { createRevenueSchedule } from './revenue-recognition';
import { addDays, addMonths } from '../../leases/schedule';

const p = toPaiseFromSql;
const ymd = (v: unknown) => (v === null || v === undefined ? null : (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10));

/** The income accounts, made the first time they are needed. */
export const FRANCHISE_ACCOUNTS = {
  royalty: { code: '4410', name: 'Franchise Royalties', description: 'Royalties on franchisees\' sales, by their agreements.' },
  marketing: { code: '4420', name: 'Franchise Marketing Fund', description: 'Franchisees\' contributions to the marketing fund, by their agreements.' },
  initialFee: { code: '4430', name: 'Franchise Fees', description: 'Initial franchise fees, recognized over the term of the agreement.' },
} as const;

async function franchiseAccount(trx: Trx, orgId: number, key: keyof typeof FRANCHISE_ACCOUNTS): Promise<number> {
  const a = FRANCHISE_ACCOUNTS[key];
  const acc = await accountIds(trx, orgId);
  if (acc[a.code]) return acc[a.code];
  const r = await trx.insertInto('accounts').values({ org_id: orgId, code: a.code, name: a.name, type: 'income', subtype: null, is_system: 1, is_active: 1, description: a.description }).executeTakeFirstOrThrow();
  return Number(r.insertId);
}

export interface AgreementInput {
  franchiseeId: number;
  branchId: number;
  unitName: string;
  territory?: string | null;
  startDate: string;
  endDate: string;
  royaltyPct: number;
  marketingPct?: number;
  minimumRoyaltyPaise?: Paise | null;
  frequency?: 'monthly' | 'quarterly';
  taxRatePct?: number | null;
  initialFeePaise?: Paise | null;
  notes?: string | null;
}

export async function saveAgreement(trx: Trx, orgId: number, userId: number | null, input: AgreementInput): Promise<{ id: number; initialFeeInvoice: string | null }> {
  if (!input.unitName?.trim()) throw badRequest('Name the franchised unit: the store, the territory.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(input.endDate) || input.endDate <= input.startDate) throw badRequest('Give the term: a start and a later end.');
  if (!(input.royaltyPct >= 0 && input.royaltyPct <= 50)) throw badRequest('The royalty is a per cent of sales, 0 to 50.');
  if (!((input.marketingPct ?? 0) >= 0 && (input.marketingPct ?? 0) <= 50)) throw badRequest('The marketing fund is a per cent of sales, 0 to 50.');
  if ((input.minimumRoyaltyPaise ?? 0) < 0 || (input.initialFeePaise ?? 0) < 0) throw badRequest('An amount cannot be negative.');
  const f = await trx.selectFrom('contacts').select(['id', 'kind', 'display_name']).where('id', '=', input.franchiseeId).where('org_id', '=', orgId).executeTakeFirst();
  if (!f) throw badRequest('Choose the franchisee.');
  if (f.kind === 'vendor') throw badRequest(`${f.display_name} is a vendor; a franchisee is a customer, invoiced for royalties.`);
  const id = Number((await trx.insertInto('franchise_agreements').values({
    org_id: orgId, franchisee_id: input.franchiseeId, branch_id: input.branchId, unit_name: input.unitName.trim(), territory: input.territory?.trim() || null,
    start_date: input.startDate, end_date: input.endDate, royalty_pct: String(input.royaltyPct), marketing_pct: String(input.marketingPct ?? 0),
    minimum_royalty: input.minimumRoyaltyPaise == null ? null : toSqlFromPaise(input.minimumRoyaltyPaise), frequency: input.frequency ?? 'monthly',
    tax_rate_pct: input.taxRatePct == null ? null : String(input.taxRatePct), initial_fee: input.initialFeePaise == null ? null : toSqlFromPaise(input.initialFeePaise),
    status: 'active', notes: input.notes?.trim() || null, created_by_user_id: userId,
  }).executeTakeFirstOrThrow()).insertId);
  let initialFeeInvoice: string | null = null;
  if (input.initialFeePaise) {
    // The initial fee: invoiced now, earned over the term of the agreement.
    const inv = await createInvoice(trx, orgId, userId, {
      branchId: input.branchId, customerId: input.franchiseeId, date: input.startDate, dueDate: addDays(input.startDate, 30), status: 'approved',
      lines: [{ description: `Initial franchise fee: ${input.unitName.trim()} (${input.startDate} to ${input.endDate})`, qty: 1, ratePaise: input.initialFeePaise,
        accountId: await franchiseAccount(trx, orgId, 'initialFee'), ...(input.taxRatePct != null ? { gstRatePct: input.taxRatePct } : {}) }],
      notes: 'Initial franchise fee, recognized over the term of the agreement.',
    });
    const line = await trx.selectFrom('invoice_lines').select('id').where('invoice_id', '=', inv.id).executeTakeFirstOrThrow();
    const s = await createRevenueSchedule(trx, orgId, userId, { invoiceLineId: Number(line.id), startDate: input.startDate, endDate: input.endDate });
    await trx.updateTable('franchise_agreements').set({ initial_fee_invoice_id: inv.id, revenue_schedule_id: s.id }).where('id', '=', id).execute();
    initialFeeInvoice = inv.number;
  }
  return { id, initialFeeInvoice };
}

export async function endAgreement(trx: Trx, orgId: number, id: number, how: 'ended' | 'terminated'): Promise<void> {
  const r = await trx.updateTable('franchise_agreements').set({ status: how }).where('id', '=', id).where('org_id', '=', orgId).where('status', '=', 'active').executeTakeFirst();
  if (!Number(r.numUpdatedRows)) throw conflict('That agreement is not active.');
}

/** The periods an agreement reports: each month or quarter of its term, up to a date. */
export function reportingPeriods(start: string, end: string, frequency: 'monthly' | 'quarterly', through: string): { start: string; end: string }[] {
  const out: { start: string; end: string }[] = [];
  const m = frequency === 'monthly' ? 1 : 3;
  let s = `${start.slice(0, 7)}-01`;
  while (s <= through && s <= end) {
    const e = addDays(addMonths(s, m), -1);
    out.push({ start: s < start ? start : s, end: e > end ? end : e });
    s = addMonths(s, m);
  }
  return out;
}

export interface SalesReportInput {
  agreementId: number;
  periodStart: string;
  grossSalesPaise: Paise;
  reportedOn?: string;
  notes?: string | null;
}

/** A period's sales reported: the royalty and marketing fund worked out and invoiced. */
export async function reportSales(trx: Trx, orgId: number, userId: number | null, input: SalesReportInput): Promise<{ id: number; invoice: string; royaltyPaise: Paise; marketingPaise: Paise }> {
  const a = await trx.selectFrom('franchise_agreements').selectAll().where('id', '=', input.agreementId).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
  if (!a) throw notFound('That agreement does not exist.');
  if (a.status !== 'active') throw conflict('That agreement has ended.');
  if (!(input.grossSalesPaise >= 0)) throw badRequest('Gross sales are nil or more.');
  const periods = reportingPeriods(ymd(a.start_date)!, ymd(a.end_date)!, a.frequency, '2999-12-31');
  const period = periods.find((x) => x.start === input.periodStart);
  if (!period) throw badRequest(`${input.periodStart} is not the start of one of this agreement's ${a.frequency} periods.`);
  const twice = await trx.selectFrom('franchise_sales_reports').select('id').where('agreement_id', '=', a.id).where('period_start', '=', period.start).executeTakeFirst();
  if (twice) throw conflict(`Sales for the period from ${period.start} are already reported.`);
  const pct = (v: string) => Number(v);
  const royaltyOnSales = Math.round((input.grossSalesPaise * pct(a.royalty_pct)) / 100);
  const minimum = a.minimum_royalty == null ? 0 : p(a.minimum_royalty);
  const royalty = Math.max(royaltyOnSales, minimum);
  const marketing = Math.round((input.grossSalesPaise * pct(a.marketing_pct)) / 100);
  const reportedOn = input.reportedOn ?? new Date().toISOString().slice(0, 10);
  const tax = a.tax_rate_pct == null ? {} : { gstRatePct: Number(a.tax_rate_pct) };
  const label = `${period.start} to ${period.end}`;
  const inv = await createInvoice(trx, orgId, userId, {
    branchId: a.branch_id, customerId: a.franchisee_id, date: period.end < reportedOn ? reportedOn : period.end, dueDate: addDays(reportedOn, 15), status: 'approved',
    lines: [
      { description: `Royalty, ${a.unit_name}, ${label}: ${pct(a.royalty_pct)}% of ${(input.grossSalesPaise / 100).toFixed(2)}${royalty > royaltyOnSales ? ' (minimum royalty)' : ''}`, qty: 1, ratePaise: royalty, accountId: await franchiseAccount(trx, orgId, 'royalty'), ...tax },
      ...(marketing ? [{ description: `Marketing fund, ${a.unit_name}, ${label}: ${pct(a.marketing_pct)}% of sales`, qty: 1, ratePaise: marketing, accountId: await franchiseAccount(trx, orgId, 'marketing'), ...tax }] : []),
    ],
    notes: input.notes?.trim() || null,
  });
  const id = Number((await trx.insertInto('franchise_sales_reports').values({
    org_id: orgId, agreement_id: a.id, period_start: period.start, period_end: period.end, gross_sales: toSqlFromPaise(input.grossSalesPaise),
    royalty: toSqlFromPaise(royalty), marketing: toSqlFromPaise(marketing), invoice_id: inv.id, reported_on: reportedOn, notes: input.notes?.trim() || null, created_by_user_id: userId,
  }).executeTakeFirstOrThrow()).insertId);
  return { id, invoice: inv.number, royaltyPaise: royalty, marketingPaise: marketing };
}

export async function listAgreements(ex: Executor, orgId: number, asOf: string) {
  const rows = await ex.selectFrom('franchise_agreements as a').innerJoin('contacts as c', 'c.id', 'a.franchisee_id').innerJoin('branches as b', 'b.id', 'a.branch_id')
    .leftJoin('invoices as i', 'i.id', 'a.initial_fee_invoice_id')
    .select(['a.id', 'a.franchisee_id', 'c.display_name as franchisee', 'a.branch_id', 'b.name as branch', 'a.unit_name', 'a.territory', 'a.start_date', 'a.end_date', 'a.royalty_pct', 'a.marketing_pct',
      'a.minimum_royalty', 'a.frequency', 'a.tax_rate_pct', 'a.initial_fee', 'i.number as fee_invoice', 'a.status', 'a.notes'])
    .where('a.org_id', '=', orgId).orderBy('a.status').orderBy('a.unit_name').execute();
  const reports = rows.length
    ? await ex.selectFrom('franchise_sales_reports as r').leftJoin('invoices as i', 'i.id', 'r.invoice_id')
      .select(['r.agreement_id', 'r.period_start', 'r.period_end', 'r.gross_sales', 'r.royalty', 'r.marketing', 'r.reported_on', 'i.number', 'i.id as invoice_id', 'i.status as invoice_status', 'i.amount_paid', 'i.total'])
      .where('r.org_id', '=', orgId).where('r.agreement_id', 'in', rows.map((r) => r.id)).orderBy('r.period_start').execute()
    : [];
  return rows.map((a) => {
    const mine = reports.filter((r) => r.agreement_id === a.id);
    const start = ymd(a.start_date)!, end = ymd(a.end_date)!;
    const due = a.status === 'active' ? reportingPeriods(start, end, a.frequency, asOf).filter((x) => x.end < asOf && !mine.some((r) => ymd(r.period_start) === x.start)) : [];
    const year = asOf.slice(0, 4);
    const inYear = mine.filter((r) => ymd(r.period_start)!.startsWith(year));
    return {
      id: String(a.id), franchiseeId: String(a.franchisee_id), franchisee: a.franchisee, branchId: String(a.branch_id), branch: a.branch, unitName: a.unit_name, territory: a.territory,
      startDate: start, endDate: end, royaltyPct: Number(a.royalty_pct), marketingPct: Number(a.marketing_pct), minimumRoyaltyPaise: a.minimum_royalty == null ? null : p(a.minimum_royalty),
      frequency: a.frequency, taxRatePct: a.tax_rate_pct == null ? null : Number(a.tax_rate_pct), initialFeePaise: a.initial_fee == null ? null : p(a.initial_fee), feeInvoice: a.fee_invoice,
      status: a.status, notes: a.notes,
      reports: mine.map((r) => ({
        periodStart: ymd(r.period_start)!, periodEnd: ymd(r.period_end)!, grossSalesPaise: p(r.gross_sales), royaltyPaise: p(r.royalty), marketingPaise: p(r.marketing),
        reportedOn: ymd(r.reported_on)!, invoice: r.number ? { id: String(r.invoice_id), number: r.number, status: r.invoice_status, paidPaise: p(r.amount_paid), totalPaise: p(r.total) } : null,
      })),
      /** Periods ended without a sales report. */
      unreported: due,
      yearToDate: { salesPaise: inYear.reduce((t, r) => t + p(r.gross_sales), 0), royaltyPaise: inYear.reduce((t, r) => t + p(r.royalty), 0), marketingPaise: inYear.reduce((t, r) => t + p(r.marketing), 0) },
      outstandingPaise: mine.reduce((t, r) => t + (r.number && r.invoice_status !== 'void' ? p(r.total) - p(r.amount_paid) : 0), 0),
    };
  });
}
