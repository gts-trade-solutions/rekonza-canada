import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Revenue recognized over time (migration 145; the split by days is in
// lib/revenue/schedule.ts). An invoice line for a service given over months —
// a maintenance contract, a subscription, a support plan — earns its revenue
// as the service is given (ASC 606, IFRS 15, ASPE 3400), not on the invoice
// date.
//
//   * Scheduling a posted invoice line moves its revenue (before tax) to
//     Deferred Revenue on the invoice date. The invoice itself is untouched:
//     what the customer owes, and its tax, stay as invoiced.
//   * Recognizing up to a date posts each month's share, by the days of the
//     service in it, from Deferred Revenue back to the line's revenue account.
//   * Cancelling a schedule reverses everything it posted. An invoice with a
//     schedule cannot be edited, voided or deleted until its schedule is
//     cancelled (services/sales.ts).
// ─────────────────────────────────────────────────────────────────────────────

import { sql } from 'kysely';
import type { Executor, Trx } from '../db';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { badRequest, conflict, notFound } from '../http';
import { postEntry, reverseEntry } from '../ledger/posting';
import { CODE, accountIds, requireAccount } from '../ledger/chart-of-accounts';
import { revenueLinesBy, revenuePeriodProblem, type RevenueMethod } from '../../revenue/schedule';
import { addMonths } from '../../leases/schedule';

const p = toPaiseFromSql;
const ymd = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10);

export const DEFERRED_REVENUE = {
  code: '2405', name: 'Deferred Revenue', type: 'liability', subtype: 'deferred_revenue',
  description: 'Invoiced revenue for services not yet given, recognized month by month as they are (Accountant → Revenue Recognition).',
} as const;

async function deferredAccount(trx: Trx, orgId: number): Promise<number> {
  const acc = await accountIds(trx, orgId);
  if (acc[DEFERRED_REVENUE.code]) return acc[DEFERRED_REVENUE.code];
  const d = DEFERRED_REVENUE;
  const r = await trx.insertInto('accounts').values({
    org_id: orgId, code: d.code, name: d.name, type: d.type, subtype: d.subtype, is_system: 1, is_active: 1, description: d.description,
  }).executeTakeFirstOrThrow();
  return Number(r.insertId);
}

export interface RevenueScheduleInput {
  invoiceLineId: number;
  startDate: string;
  endDate: string;
  /** By the days of service (the default), or in equal monthly amounts (migration 162). */
  method?: RevenueMethod;
}

/** Spread a posted invoice line's revenue over the days of its service. */
export async function createRevenueSchedule(trx: Trx, orgId: number, userId: number | null, input: RevenueScheduleInput): Promise<{ id: number; months: number }> {
  const problem = revenuePeriodProblem(input.startDate, input.endDate);
  if (problem) throw badRequest(problem);
  const line = await trx.selectFrom('invoice_lines as l').innerJoin('invoices as i', 'i.id', 'l.invoice_id')
    .leftJoin('items as it', 'it.id', 'l.item_id')
    .select(['l.id', 'l.invoice_id', 'l.line_no', 'l.account_id', 'l.taxable', 'l.description', 'it.name as item_name',
      'i.number', 'i.status', 'i.invoice_date', 'i.branch_id', 'i.customer_id', 'i.journal_entry_id', 'i.doc_kind'])
    .where('l.id', '=', input.invoiceLineId).where('i.org_id', '=', orgId).forUpdate().executeTakeFirst();
  if (!line) throw notFound('That invoice line does not exist.');
  if (line.status === 'void') throw conflict(`${line.number} is void.`);
  if (!line.journal_entry_id) throw conflict(`${line.number} is not in the books yet. Approve it first; its revenue is then spread from there.`);
  const amount = p(line.taxable);
  if (amount <= 0) throw badRequest('That line carries no revenue to spread.');
  const taken = await trx.selectFrom('revenue_schedules').select('id').where('invoice_line_id', '=', line.id).where('status', '=', 'active').executeTakeFirst();
  if (taken) throw conflict(`Line ${line.line_no} of ${line.number} is already being recognized over time.`);

  const acc = await accountIds(trx, orgId);
  const revenueAccount = line.account_id ?? requireAccount(acc, CODE.SALES);
  const deferred = await deferredAccount(trx, orgId);
  const description = line.description?.trim() || line.item_name || `Line ${line.line_no}`;
  const invoiceDate = ymd(line.invoice_date);
  const entry = await postEntry(trx, {
    orgId, branchId: line.branch_id, date: invoiceDate, userId, module: 'accountant', sourceType: 'revenue_schedule', sourceId: line.invoice_id,
    memo: `Revenue deferred: ${line.number}, ${description} (${input.startDate} to ${input.endDate})`,
    lines: [
      { accountId: revenueAccount, debit: amount, description },
      { accountId: deferred, credit: amount, contactId: line.customer_id, description: `${line.number}: ${description}` },
    ],
  });
  const method: RevenueMethod = input.method === 'months' ? 'months' : 'days';
  const id = Number((await trx.insertInto('revenue_schedules').values({
    org_id: orgId, invoice_id: line.invoice_id, invoice_line_id: line.id, branch_id: line.branch_id, customer_id: line.customer_id,
    description: description.slice(0, 300), revenue_account_id: revenueAccount, amount: toSqlFromPaise(amount),
    start_date: input.startDate, end_date: input.endDate, status: 'active', deferral_entry_id: entry.id, created_by_user_id: userId, method,
  }).executeTakeFirstOrThrow()).insertId);
  const months = revenueLinesBy(method, amount, input.startDate, input.endDate);
  await trx.insertInto('revenue_schedule_lines').values(months.map((m) => ({
    org_id: orgId, schedule_id: id, period: m.period, recognize_on: m.recognizeOn, days: m.days, amount: toSqlFromPaise(m.amountCents),
  }))).execute();
  return { id, months: months.length };
}

/** Post each month's share that is due by a date. */
export async function recognizeRevenue(trx: Trx, orgId: number, userId: number | null, through: string, onlyScheduleId?: number): Promise<{ entries: number; amountPaise: number }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(through)) throw badRequest('Say the date to recognize revenue up to.');
  const due = await trx.selectFrom('revenue_schedule_lines as rl').innerJoin('revenue_schedules as s', 's.id', 'rl.schedule_id')
    .innerJoin('invoices as i', 'i.id', 's.invoice_id')
    .select(['rl.id', 'rl.period', 'rl.recognize_on', 'rl.amount', 's.id as schedule_id', 's.branch_id', 's.customer_id', 's.revenue_account_id', 's.description', 'i.number'])
    .where('s.org_id', '=', orgId).where('s.status', '=', 'active').where('rl.entry_id', 'is', null).where('rl.recognize_on', '<=', through)
    .$if(!!onlyScheduleId, (q) => q.where('s.id', '=', onlyScheduleId!))
    .orderBy('rl.recognize_on').forUpdate().execute();
  if (!due.length) return { entries: 0, amountPaise: 0 };
  const deferred = await deferredAccount(trx, orgId);
  let total = 0;
  for (const d of due) {
    const amount = p(d.amount);
    const entry = await postEntry(trx, {
      orgId, branchId: d.branch_id, date: ymd(d.recognize_on), userId, module: 'accountant', sourceType: 'revenue_schedule', sourceId: d.schedule_id,
      memo: `Revenue recognized for ${d.period}: ${d.number}, ${d.description ?? ''}`.trim(),
      lines: [
        { accountId: deferred, debit: amount, contactId: d.customer_id, description: `${d.number}: ${d.period}` },
        { accountId: d.revenue_account_id, credit: amount, description: d.description },
      ],
    });
    await trx.updateTable('revenue_schedule_lines').set({ entry_id: entry.id }).where('id', '=', d.id).execute();
    total += amount;
  }
  return { entries: due.length, amountPaise: total };
}

/** Take a schedule back: every entry it posted is reversed, and the invoice can change again. */
export async function cancelRevenueSchedule(trx: Trx, orgId: number, userId: number | null, id: number, reason?: string | null): Promise<void> {
  const s = await trx.selectFrom('revenue_schedules').selectAll().where('id', '=', id).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
  if (!s) throw notFound('That revenue schedule does not exist.');
  if (s.status === 'cancelled') throw conflict('That schedule is already cancelled.');
  const why = reason?.trim() || 'Revenue schedule cancelled';
  const posted = await trx.selectFrom('revenue_schedule_lines').select(['id', 'entry_id']).where('schedule_id', '=', id).where('entry_id', 'is not', null).execute();
  for (const l of posted) await reverseEntry(trx, orgId, Number(l.entry_id), { userId, module: 'accountant', reason: why });
  if (s.deferral_entry_id) await reverseEntry(trx, orgId, Number(s.deferral_entry_id), { userId, module: 'accountant', reason: why });
  await trx.updateTable('revenue_schedules').set({ status: 'cancelled', cancel_reason: why.slice(0, 300) }).where('id', '=', id).execute();
}

/** An invoice's revenue schedule still standing, which stops it changing: its message, or null. */
export async function revenueScheduleBlocker(trx: Executor, orgId: number, invoice: { id: number; number: string }): Promise<string | null> {
  const s = await trx.selectFrom('revenue_schedules').select('id').where('org_id', '=', orgId).where('invoice_id', '=', invoice.id).where('status', '=', 'active').executeTakeFirst();
  return s ? `${invoice.number} has revenue being recognized over time (Accountant → Revenue Recognition). Cancel that schedule first.` : null;
}

/** The posted invoice lines that can be spread, for the form: the invoices matching a search, newest first. */
export async function schedulableLines(ex: Executor, orgId: number, search: string) {
  const q = search.trim();
  const rows = await ex.selectFrom('invoice_lines as l').innerJoin('invoices as i', 'i.id', 'l.invoice_id').innerJoin('contacts as c', 'c.id', 'i.customer_id')
    .leftJoin('items as it', 'it.id', 'l.item_id')
    .leftJoin('revenue_schedules as s', (j) => j.onRef('s.invoice_line_id', '=', 'l.id').on('s.status', '=', 'active'))
    .select(['l.id', 'l.line_no', 'l.description', 'l.taxable', 'it.name as item_name', 'i.id as invoice_id', 'i.number', 'i.invoice_date', 'c.display_name as customer', 's.id as schedule_id'])
    .where('i.org_id', '=', orgId).where('i.status', 'not in', ['draft', 'void']).where('i.journal_entry_id', 'is not', null)
    .$if(!!q, (w) => w.where((eb) => eb.or([eb('i.number', 'like', `%${q}%`), eb('c.display_name', 'like', `%${q}%`)])))
    .orderBy('i.invoice_date', 'desc').orderBy('l.line_no').limit(60).execute();
  return rows.map((r) => ({
    lineId: String(r.id), lineNo: r.line_no, invoiceId: String(r.invoice_id), number: r.number, date: ymd(r.invoice_date), customer: r.customer,
    description: r.description?.trim() || r.item_name || `Line ${r.line_no}`, amountPaise: p(r.taxable), scheduled: !!r.schedule_id,
  }));
}

/**
 * The schedules on a date: each one's revenue recognized and still deferred,
 * the deferred revenue due within twelve months (current) and after, the next
 * twelve months' recognition, and a check against the ledger.
 */
export async function revenueSchedules(ex: Executor, orgId: number, asOf: string) {
  const schedules = await ex.selectFrom('revenue_schedules as s').innerJoin('invoices as i', 'i.id', 's.invoice_id').innerJoin('contacts as c', 'c.id', 's.customer_id')
    .innerJoin('accounts as a', 'a.id', 's.revenue_account_id')
    .select(['s.id', 's.invoice_id', 's.description', 's.amount', 's.start_date', 's.end_date', 's.status', 's.cancel_reason', 's.method', 'i.number', 'i.invoice_date', 'c.display_name as customer', 'a.name as account'])
    .where('s.org_id', '=', orgId).orderBy('s.start_date', 'desc').execute();
  const lines = schedules.length
    ? await ex.selectFrom('revenue_schedule_lines').selectAll().where('org_id', '=', orgId).where('schedule_id', 'in', schedules.map((s) => s.id)).orderBy('recognize_on').execute()
    : [];
  const in12 = addMonths(asOf, 12);
  const months = Array.from({ length: 12 }, (_, k) => addMonths(`${asOf.slice(0, 7)}-01`, k + 1).slice(0, 7));
  const waterfall = months.map((m) => ({ period: m, amountPaise: 0 }));
  let deferred = 0, current = 0, recognizedToDate = 0;
  const rows = schedules.map((s) => {
    const mine = lines.filter((l) => l.schedule_id === s.id);
    const active = s.status === 'active';
    // Deferred on the date once the invoice is in the books; what is due by the date is recognized.
    const started = ymd(s.invoice_date) <= asOf;
    const recognized = mine.filter((l) => ymd(l.recognize_on) <= asOf).reduce((t, l) => t + p(l.amount), 0);
    const left = active && started ? p(s.amount) - recognized : 0;
    if (active && started) {
      deferred += left;
      recognizedToDate += recognized;
      current += mine.filter((l) => ymd(l.recognize_on) > asOf && ymd(l.recognize_on) <= in12).reduce((t, l) => t + p(l.amount), 0);
    }
    if (active) for (const l of mine) { const w = waterfall.find((x) => x.period === l.period); if (w && ymd(l.recognize_on) > asOf) w.amountPaise += p(l.amount); }
    return {
      id: String(s.id), invoiceId: String(s.invoice_id), number: s.number, customer: s.customer, description: s.description, account: s.account,
      amountPaise: p(s.amount), start: ymd(s.start_date), end: ymd(s.end_date), status: s.status, cancelReason: s.cancel_reason, method: s.method as RevenueMethod,
      recognizedPaise: active ? recognized : 0, deferredPaise: left,
      posted: mine.filter((l) => l.entry_id).length, months: mine.length,
      due: active ? mine.filter((l) => !l.entry_id && ymd(l.recognize_on) <= asOf).length : 0,
      duePaise: active && started ? mine.filter((l) => !l.entry_id && ymd(l.recognize_on) <= asOf).reduce((t, l) => t + p(l.amount), 0) : 0,
      lines: mine.map((l) => ({ period: l.period, recognizeOn: ymd(l.recognize_on), days: l.days, amountPaise: p(l.amount), posted: !!l.entry_id })),
    };
  });
  const { rows: bal } = await sql<{ b: string | null }>`
    SELECT SUM(jl.credit - jl.debit) AS b FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
     WHERE jl.org_id = ${orgId} AND a.code = ${DEFERRED_REVENUE.code} AND jl.entry_date <= ${asOf}`.execute(ex);
  const ledger = p(bal[0]?.b ?? '0');
  // Months due but not yet recognized are still in Deferred Revenue in the books.
  const unposted = rows.reduce((t, r) => t + r.due, 0);
  const unpostedPaise = rows.reduce((t, r) => t + r.duePaise, 0);
  return {
    asOf, schedules: rows, waterfall,
    summary: { deferred, current, nonCurrent: deferred - current, recognizedToDate, ledger, unposted, unpostedPaise },
    check: { label: 'Deferred revenue agrees with the ledger', ok: ledger === deferred + unpostedPaise, books: ledger, schedule: deferred + unpostedPaise, unposted },
  };
}
