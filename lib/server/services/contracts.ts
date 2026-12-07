import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Contract management (migration 146). A contract with a customer or a vendor:
// its term, its value and how it is billed, how it renews and the notice it
// needs; the documents raised under it — so what has been billed or bought
// against its value is known — and its history (made, started, amended,
// renewed, ended). A contract past its end date expires on its own, or renews
// on its own when it says so; one within its notice period is flagged.
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor, Trx } from '../db';
import type { Paise } from '../../types';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { badRequest, conflict, notFound } from '../http';
import { allocateOrgNumber } from '../ledger/posting';
import { fyLabelFor } from './sales';
import { addDays, addMonths } from '../../leases/schedule';
import { notify, usersWhoCan } from './notifications';

const p = toPaiseFromSql;
const ymd = (v: unknown) => (v === null || v === undefined ? null : (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10));

export type ContractKind = 'customer' | 'vendor';
export type ContractBilling = 'none' | 'monthly' | 'quarterly' | 'annual' | 'milestones';
export type ContractDoc = 'invoice' | 'credit_note' | 'estimate' | 'sales_order' | 'bill' | 'vendor_credit' | 'purchase_order';

/** The documents each kind of contract can carry: a customer's sales documents, a vendor's purchase documents. */
export const CONTRACT_DOCS: Record<ContractKind, ContractDoc[]> = {
  customer: ['estimate', 'sales_order', 'invoice', 'credit_note'],
  vendor: ['purchase_order', 'bill', 'vendor_credit'],
};

export interface ContractInput {
  title: string;
  kind: ContractKind;
  partyId: number;
  branchId?: number | null;
  startDate: string;
  endDate?: string | null;
  valuePaise?: Paise | null;
  billing?: ContractBilling;
  autoRenew?: boolean;
  renewalMonths?: number | null;
  noticeDays?: number;
  ownerUserId?: number | null;
  terms?: string | null;
}

function check(i: ContractInput) {
  if (!i.title?.trim()) throw badRequest('Give the contract a title.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(i.startDate)) throw badRequest('Give the start date.');
  if (i.endDate && i.endDate < i.startDate) throw badRequest('The contract cannot end before it starts.');
  if (i.valuePaise != null && i.valuePaise < 0) throw badRequest('The value cannot be negative.');
  if (i.autoRenew && !(i.renewalMonths && i.renewalMonths > 0)) throw badRequest('Say how many months a renewal adds.');
  if (i.autoRenew && !i.endDate) throw badRequest('An open-ended contract has no end to renew from.');
  if (i.noticeDays != null && (i.noticeDays < 0 || i.noticeDays > 365)) throw badRequest('The notice period is 0 to 365 days.');
}

async function partyOf(trx: Executor, orgId: number, id: number, kind: ContractKind) {
  const c = await trx.selectFrom('contacts').select(['id', 'kind', 'display_name']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!c) throw badRequest(`Choose the ${kind}.`);
  if (kind === 'customer' && c.kind === 'vendor') throw badRequest(`${c.display_name} is a vendor; a customer contract needs a customer.`);
  if (kind === 'vendor' && c.kind === 'customer') throw badRequest(`${c.display_name} is a customer; a vendor contract needs a vendor.`);
  return c;
}

async function event(trx: Trx, orgId: number, contractId: number, e: 'created' | 'activated' | 'amended' | 'renewed' | 'terminated' | 'expired', detail: string | null, userId: number | null, dates?: { from?: string | null; to?: string | null }) {
  await trx.insertInto('contract_events').values({ org_id: orgId, contract_id: contractId, event: e, detail, from_date: dates?.from ?? null, to_date: dates?.to ?? null, user_id: userId }).execute();
}

export async function saveContract(trx: Trx, orgId: number, userId: number | null, input: ContractInput, id?: number): Promise<{ id: number; number: string }> {
  check(input);
  await partyOf(trx, orgId, input.partyId, input.kind);
  const values = {
    title: input.title.trim(), kind: input.kind, party_id: input.partyId, branch_id: input.branchId ?? null,
    start_date: input.startDate, end_date: input.endDate ?? null, value: input.valuePaise == null ? null : toSqlFromPaise(input.valuePaise),
    billing: input.billing ?? 'none', auto_renew: input.autoRenew ? 1 : 0, renewal_months: input.autoRenew ? input.renewalMonths ?? null : null,
    notice_days: input.noticeDays ?? 30, owner_user_id: input.ownerUserId ?? null, terms: input.terms?.trim() || null,
  };
  if (id) {
    const c = await trx.selectFrom('contracts').select(['id', 'number', 'status', 'kind']).where('id', '=', id).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
    if (!c) throw notFound('That contract does not exist.');
    if (c.status === 'terminated' || c.status === 'expired') throw conflict(`${c.number} has ended; renew it or make a new contract.`);
    if (c.kind !== input.kind && await trx.selectFrom('contract_documents').select('id').where('contract_id', '=', id).executeTakeFirst()) {
      throw conflict('A contract with documents under it cannot change from customer to vendor, or back.');
    }
    await trx.updateTable('contracts').set(values).where('id', '=', id).execute();
    await event(trx, orgId, id, 'amended', 'Terms changed', userId);
    return { id, number: c.number };
  }
  const number = await allocateOrgNumber(trx, orgId, 'CON', fyLabelFor(input.startDate), 'CON');
  const made = Number((await trx.insertInto('contracts').values({ ...values, org_id: orgId, number, status: 'draft', created_by_user_id: userId }).executeTakeFirstOrThrow()).insertId);
  await event(trx, orgId, made, 'created', null, userId);
  return { id: made, number };
}

export async function activateContract(trx: Trx, orgId: number, userId: number | null, id: number): Promise<void> {
  const c = await trx.selectFrom('contracts').select(['id', 'number', 'status']).where('id', '=', id).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
  if (!c) throw notFound('That contract does not exist.');
  if (c.status !== 'draft') throw conflict(`${c.number} is ${c.status}.`);
  await trx.updateTable('contracts').set({ status: 'active' }).where('id', '=', id).execute();
  await event(trx, orgId, id, 'activated', null, userId);
}

export async function terminateContract(trx: Trx, orgId: number, userId: number | null, id: number, on: string, reason: string): Promise<void> {
  const c = await trx.selectFrom('contracts').select(['id', 'number', 'status', 'start_date']).where('id', '=', id).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
  if (!c) throw notFound('That contract does not exist.');
  if (c.status === 'terminated') throw conflict(`${c.number} is already terminated.`);
  if (!reason?.trim()) throw badRequest('Say why the contract is being terminated.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(on) || on < String(ymd(c.start_date))) throw badRequest('Give the termination date, on or after the start.');
  await trx.updateTable('contracts').set({ status: 'terminated', terminated_on: on, termination_reason: reason.trim().slice(0, 300) }).where('id', '=', id).execute();
  await event(trx, orgId, id, 'terminated', reason.trim(), userId, { to: on });
}

/** Extend a contract: by its renewal term, or to a date given. */
export async function renewContract(trx: Trx, orgId: number, userId: number | null, id: number, until?: string | null, valuePaise?: Paise | null): Promise<{ endDate: string }> {
  const c = await trx.selectFrom('contracts').selectAll().where('id', '=', id).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
  if (!c) throw notFound('That contract does not exist.');
  if (c.status === 'terminated') throw conflict(`${c.number} was terminated; make a new contract.`);
  const from = ymd(c.end_date);
  if (!from) throw conflict(`${c.number} is open-ended; there is no end to renew from.`);
  const to = until ?? (c.renewal_months ? addMonths(from, c.renewal_months) : null);
  if (!to) throw badRequest('Say the new end date, or set a renewal term on the contract.');
  if (to <= from) throw badRequest('The new end date must be after the current one.');
  await trx.updateTable('contracts').set({
    end_date: to, status: 'active', ...(valuePaise != null ? { value: toSqlFromPaise(valuePaise) } : {}),
  }).where('id', '=', id).execute();
  await event(trx, orgId, id, 'renewed', `Renewed to ${to}${valuePaise != null ? `, value ${(valuePaise / 100).toFixed(2)}` : ''}`, userId, { from, to });
  return { endDate: to };
}

/**
 * The day's housekeeping, from the scheduler: a contract past its end date
 * renews when it says so, otherwise expires.
 */
export async function expireContracts(trx: Trx, orgId: number, today: string): Promise<{ expired: string[]; renewed: string[] }> {
  const due = await trx.selectFrom('contracts').select(['id', 'number', 'end_date', 'auto_renew', 'renewal_months'])
    .where('org_id', '=', orgId).where('status', '=', 'active').where('end_date', 'is not', null).where('end_date', '<', today).execute();
  const out = { expired: [] as string[], renewed: [] as string[] };
  for (const c of due) {
    if (c.auto_renew && c.renewal_months) {
      let to = ymd(c.end_date)!;
      while (to < today) to = addMonths(to, c.renewal_months);
      await trx.updateTable('contracts').set({ end_date: to }).where('id', '=', c.id).execute();
      await event(trx, orgId, c.id, 'renewed', `Renewed on its own to ${to}`, null, { from: ymd(c.end_date), to });
      out.renewed.push(c.number);
    } else {
      await trx.updateTable('contracts').set({ status: 'expired' }).where('id', '=', c.id).execute();
      await event(trx, orgId, c.id, 'expired', null, null, { to: ymd(c.end_date) });
      out.expired.push(c.number);
    }
  }
  return out;
}

/**
 * Contracts that have entered their notice period (migration 162): the owner,
 * or whoever may make contracts, is told under the bell, once for each end
 * date. A renewal moves the end date on, and the notice goes again before
 * the new one. Returns how many contracts were notified.
 */
export async function noticeContracts(trx: Trx, orgId: number, today: string): Promise<number> {
  const rows = await trx.selectFrom('contracts').select(['id', 'number', 'title', 'end_date', 'notice_days', 'owner_user_id', 'notice_notified_end'])
    .where('org_id', '=', orgId).where('status', '=', 'active').where('end_date', 'is not', null).where('end_date', '>=', today).execute();
  let sent = 0;
  let everyone: number[] | null = null;
  for (const c of rows) {
    const end = ymd(c.end_date)!;
    if (addDays(end, -c.notice_days) > today) continue;
    if (c.notice_notified_end && ymd(c.notice_notified_end) === end) continue;
    const who = c.owner_user_id ? [c.owner_user_id] : (everyone ??= await usersWhoCan(trx, orgId, 'sales', 'create'));
    await notify(trx, orgId, who, {
      kind: 'contract_notice', title: `${c.number} ${c.title} ends ${end}: decide on renewal`,
      body: `Its notice period of ${c.notice_days} days has begun. Renew it, or give notice.`, href: '/contracts',
    });
    sent++;
    await trx.updateTable('contracts').set({ notice_notified_on: today, notice_notified_end: end }).where('id', '=', c.id).execute();
  }
  return sent;
}

const DOC_TABLE = {
  invoice: { table: 'invoices', number: 'number', date: 'invoice_date', party: 'customer_id' },
  credit_note: { table: 'credit_notes', number: 'number', date: 'note_date', party: 'customer_id' },
  estimate: { table: 'estimates', number: 'number', date: 'estimate_date', party: 'customer_id' },
  sales_order: { table: 'sales_orders', number: 'number', date: 'order_date', party: 'customer_id' },
  bill: { table: 'bills', number: 'internal_no', date: 'bill_date', party: 'vendor_id' },
  vendor_credit: { table: 'vendor_credits', number: 'number', date: 'credit_date', party: 'vendor_id' },
  purchase_order: { table: 'purchase_orders', number: 'number', date: 'order_date', party: 'vendor_id' },
} as const;

async function docRow(ex: Executor, orgId: number, doc: ContractDoc, id: number) {
  const t = DOC_TABLE[doc];
  const row = await (ex.selectFrom(t.table as 'invoices') as unknown as { select: (c: string[]) => { where: (a: string, o: string, v: number) => { where: (a: string, o: string, v: number) => { executeTakeFirst: () => Promise<Record<string, unknown> | undefined> } } } })
    .select([`${t.number} as number`, `${t.date} as date`, `${t.party} as party_id`, 'total', 'status']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  return row as { number: string; date: unknown; party_id: number; total: string; status: string } | undefined;
}

/** Put a document under a contract: the party must be the contract's. */
export async function linkDocument(trx: Trx, orgId: number, userId: number | null, contractId: number, doc: ContractDoc, docId: number): Promise<void> {
  const c = await trx.selectFrom('contracts').select(['id', 'number', 'kind', 'party_id']).where('id', '=', contractId).where('org_id', '=', orgId).executeTakeFirst();
  if (!c) throw notFound('That contract does not exist.');
  if (!CONTRACT_DOCS[c.kind].includes(doc)) throw badRequest(`A ${c.kind} contract carries ${CONTRACT_DOCS[c.kind].map((d) => d.replace('_', ' ')).join(', ')}s, not a ${doc.replace('_', ' ')}.`);
  const d = await docRow(trx, orgId, doc, docId);
  if (!d) throw notFound(`That ${doc.replace('_', ' ')} does not exist.`);
  if (Number(d.party_id) !== c.party_id) throw badRequest(`${d.number} is another party's; a document under ${c.number} must be with its ${c.kind}.`);
  const taken = await trx.selectFrom('contract_documents').innerJoin('contracts', 'contracts.id', 'contract_documents.contract_id').select('contracts.number')
    .where('contract_documents.org_id', '=', orgId).where('doc_type', '=', doc).where('doc_id', '=', docId).executeTakeFirst();
  if (taken) throw conflict(`${d.number} is already under contract ${taken.number}.`);
  await trx.insertInto('contract_documents').values({ org_id: orgId, contract_id: contractId, doc_type: doc, doc_id: docId, linked_by_user_id: userId }).execute();
}

export async function unlinkDocument(trx: Trx, orgId: number, contractId: number, doc: ContractDoc, docId: number): Promise<void> {
  await trx.deleteFrom('contract_documents').where('org_id', '=', orgId).where('contract_id', '=', contractId).where('doc_type', '=', doc).where('doc_id', '=', docId).execute();
}

/** What has been billed (or bought) under a contract: invoices less credit notes, or bills less vendor credits, not void. */
async function consumed(ex: Executor, orgId: number, contractIds: number[]): Promise<Map<number, { usedPaise: Paise; documents: number }>> {
  const out = new Map<number, { usedPaise: Paise; documents: number }>();
  if (!contractIds.length) return out;
  const links = await ex.selectFrom('contract_documents').select(['contract_id', 'doc_type', 'doc_id']).where('org_id', '=', orgId).where('contract_id', 'in', contractIds).execute();
  for (const l of links) {
    const d = await docRow(ex, orgId, l.doc_type, l.doc_id);
    const cur = out.get(l.contract_id) ?? { usedPaise: 0, documents: 0 };
    cur.documents++;
    if (d && d.status !== 'void' && d.status !== 'cancelled' && d.status !== 'declined') {
      const sign = l.doc_type === 'invoice' || l.doc_type === 'bill' ? 1 : l.doc_type === 'credit_note' || l.doc_type === 'vendor_credit' ? -1 : 0;
      cur.usedPaise += sign * p(d.total);
    }
    out.set(l.contract_id, cur);
  }
  return out;
}

export async function listContracts(ex: Executor, orgId: number, asOf: string) {
  const rows = await ex.selectFrom('contracts as c').innerJoin('contacts as p', 'p.id', 'c.party_id').leftJoin('users as u', 'u.id', 'c.owner_user_id')
    .select(['c.id', 'c.number', 'c.title', 'c.kind', 'c.party_id', 'p.display_name as party', 'c.start_date', 'c.end_date', 'c.value', 'c.billing', 'c.auto_renew',
      'c.renewal_months', 'c.notice_days', 'c.status', 'u.name as owner', 'c.terminated_on'])
    .where('c.org_id', '=', orgId).orderBy('c.status').orderBy('c.end_date').execute();
  const used = await consumed(ex, orgId, rows.map((r) => r.id));
  return rows.map((r) => {
    const end = ymd(r.end_date);
    const noticeBy = end ? addDays(end, -r.notice_days) : null;
    const daysLeft = end ? Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${asOf}T00:00:00Z`)) / 86_400_000) : null;
    const u = used.get(r.id) ?? { usedPaise: 0, documents: 0 };
    const value = r.value == null ? null : p(r.value);
    return {
      id: String(r.id), number: r.number, title: r.title, kind: r.kind, partyId: String(r.party_id), party: r.party,
      startDate: ymd(r.start_date)!, endDate: end, valuePaise: value, billing: r.billing, autoRenew: !!r.auto_renew, renewalMonths: r.renewal_months,
      noticeDays: r.notice_days, status: r.status, owner: r.owner, terminatedOn: ymd(r.terminated_on),
      usedPaise: u.usedPaise, leftPaise: value == null ? null : value - u.usedPaise, documents: u.documents, daysLeft,
      /** Within its notice period: decide whether to renew or give notice. */
      noticeDue: r.status === 'active' && !!noticeBy && noticeBy <= asOf && !!end && end >= asOf,
      overUsed: value != null && u.usedPaise > value,
    };
  });
}

export async function contractDetail(ex: Executor, orgId: number, id: number) {
  const list = (await listContracts(ex, orgId, new Date().toISOString().slice(0, 10))).find((c) => c.id === String(id));
  if (!list) throw notFound('That contract does not exist.');
  const c = await ex.selectFrom('contracts').select(['terms', 'termination_reason', 'branch_id', 'owner_user_id']).where('id', '=', id).executeTakeFirstOrThrow();
  const links = await ex.selectFrom('contract_documents').select(['doc_type', 'doc_id']).where('contract_id', '=', id).execute();
  const documents = [];
  for (const l of links) {
    const d = await docRow(ex, orgId, l.doc_type, l.doc_id);
    if (d) documents.push({ docType: l.doc_type, docId: String(l.doc_id), number: d.number, date: ymd(d.date)!, totalPaise: p(d.total), status: d.status });
  }
  documents.sort((a, b) => a.date.localeCompare(b.date));
  const events = await ex.selectFrom('contract_events as e').leftJoin('users as u', 'u.id', 'e.user_id')
    .select(['e.event', 'e.detail', 'e.from_date', 'e.to_date', 'e.created_at', 'u.name']).where('e.contract_id', '=', id).orderBy('e.id').execute();
  return {
    ...list, terms: c.terms, terminationReason: c.termination_reason, branchId: c.branch_id ? String(c.branch_id) : null, ownerUserId: c.owner_user_id ? String(c.owner_user_id) : null,
    documents,
    events: events.map((e) => ({ event: e.event, detail: e.detail, from: ymd(e.from_date), to: ymd(e.to_date), by: e.name, at: new Date(e.created_at).toISOString() })),
  };
}

/** A party's documents not yet under any contract, to pick from. */
export async function linkableDocuments(ex: Executor, orgId: number, contractId: number) {
  const c = await ex.selectFrom('contracts').select(['kind', 'party_id']).where('id', '=', contractId).where('org_id', '=', orgId).executeTakeFirst();
  if (!c) throw notFound('That contract does not exist.');
  const taken = await ex.selectFrom('contract_documents').select(['doc_type', 'doc_id']).where('org_id', '=', orgId).execute();
  const isTaken = new Set(taken.map((t) => `${t.doc_type}:${t.doc_id}`));
  const out: { docType: ContractDoc; docId: string; number: string; date: string; totalPaise: Paise; status: string }[] = [];
  for (const doc of CONTRACT_DOCS[c.kind]) {
    const t = DOC_TABLE[doc];
    const rows = await (ex.selectFrom(t.table as 'invoices') as unknown as { select: (c: string[]) => { where: (a: string, o: string, v: number) => { where: (a: string, o: string, v: number) => { orderBy: (c: string, d: string) => { limit: (n: number) => { execute: () => Promise<Record<string, unknown>[]> } } } } } })
      .select(['id', `${t.number} as number`, `${t.date} as date`, 'total', 'status']).where('org_id', '=', orgId).where(t.party, '=', c.party_id).orderBy(t.date, 'desc').limit(50).execute();
    for (const r of rows) {
      if (isTaken.has(`${doc}:${r.id}`)) continue;
      out.push({ docType: doc, docId: String(r.id), number: String(r.number), date: ymd(r.date)!, totalPaise: p(r.total as string), status: String(r.status) });
    }
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}
