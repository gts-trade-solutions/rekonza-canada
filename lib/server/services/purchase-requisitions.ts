import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Purchase requisitions (migration 165): the ask before the order.
//
// Someone who needs something writes down what, how many, by when, from whom
// if they know, and roughly what it costs, and submits it. Whoever may approve
// purchases approves it or declines it with a word — not the person who asked,
// so the same hands do not ask and approve. An approved requisition becomes a
// purchase order with its lines, and keeps the order it became; the order
// carries on as any order does (goods receipt, bill). Nothing here posts.
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor, Trx } from '../db';
import type { Paise } from '../../types';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { badRequest, conflict, forbidden, notFound } from '../http';
import { allocateOrgNumber } from '../ledger/posting';
import { fyLabelFor } from './sales';
import { createPurchaseOrder } from './purchase-documents';
import { notify, usersWhoCan } from './notifications';

const p = toPaiseFromSql;
const ymd = (v: unknown) => (v === null || v === undefined ? null : (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10));

export type RequisitionStatus = 'draft' | 'submitted' | 'approved' | 'rejected' | 'ordered' | 'cancelled';

export interface RequisitionLineInput {
  itemId?: number | null;
  description: string;
  qty: number;
  uqc?: string | null;
  estimatedRatePaise?: Paise | null;
}

export interface RequisitionInput {
  branchId: number;
  purpose: string;
  neededBy?: string | null;
  vendorId?: number | null;
  costCentreId?: number | null;
  notes?: string | null;
  lines: RequisitionLineInput[];
}

function check(i: RequisitionInput) {
  if (!i.purpose?.trim()) throw badRequest('Say what the purchase is for.');
  if (i.neededBy && !/^\d{4}-\d{2}-\d{2}$/.test(i.neededBy)) throw badRequest('Give the date it is needed by as yyyy-mm-dd.');
  if (!i.lines?.length) throw badRequest('Ask for at least one thing.');
  i.lines.forEach((l, k) => {
    if (!l.description?.trim() && !l.itemId) throw badRequest(`Line ${k + 1}: say what is wanted.`);
    if (!(l.qty > 0)) throw badRequest(`Line ${k + 1}: the quantity is above nil.`);
    if ((l.estimatedRatePaise ?? 0) < 0) throw badRequest(`Line ${k + 1}: the estimated price cannot be negative.`);
  });
}

async function requisitionOf(ex: Executor, orgId: number, id: number) {
  const r = await ex.selectFrom('purchase_requisitions').selectAll().where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!r) throw notFound('That requisition does not exist.');
  return r;
}

async function writeLines(trx: Trx, orgId: number, id: number, lines: RequisitionLineInput[]): Promise<Paise> {
  await trx.deleteFrom('purchase_requisition_lines').where('requisition_id', '=', id).execute();
  let total = 0;
  const items = lines.filter((l) => l.itemId).map((l) => Number(l.itemId));
  const known = items.length ? await trx.selectFrom('items').select(['id', 'name', 'uqc', 'purchase_price']).where('org_id', '=', orgId).where('id', 'in', items).execute() : [];
  await trx.insertInto('purchase_requisition_lines').values(lines.map((l, k) => {
    const item = l.itemId ? known.find((x) => x.id === Number(l.itemId)) : null;
    if (l.itemId && !item) throw badRequest(`Line ${k + 1}: that item does not exist.`);
    const rate = l.estimatedRatePaise ?? (item ? p(item.purchase_price) : 0);
    total += Math.round(rate * l.qty);
    return {
      org_id: orgId, requisition_id: id, line_no: k + 1, item_id: item?.id ?? null, description: (l.description?.trim() || item?.name || '').slice(0, 300),
      qty: String(l.qty), uqc: l.uqc?.trim().slice(0, 10) || item?.uqc || null, estimated_rate: toSqlFromPaise(rate),
    };
  })).execute();
  return total;
}

export async function saveRequisition(trx: Trx, orgId: number, userId: number | null, input: RequisitionInput, id?: number): Promise<{ id: number; number: string }> {
  check(input);
  if (!(await trx.selectFrom('branches').select('id').where('id', '=', input.branchId).where('org_id', '=', orgId).executeTakeFirst())) throw notFound('That branch does not exist.');
  if (input.vendorId) {
    const v = await trx.selectFrom('contacts').select(['kind', 'display_name']).where('id', '=', input.vendorId).where('org_id', '=', orgId).executeTakeFirst();
    if (!v) throw notFound('That vendor does not exist.');
    if (v.kind === 'customer') throw badRequest(`${v.display_name} is a customer; name a vendor.`);
  }
  const values = {
    branch_id: input.branchId, purpose: input.purpose.trim().slice(0, 300), needed_by: input.neededBy || null, vendor_id: input.vendorId ?? null,
    cost_centre_id: input.costCentreId ?? null, notes: input.notes?.trim().slice(0, 1000) || null,
  };
  if (id) {
    const r = await requisitionOf(trx, orgId, id);
    if (r.status !== 'draft' && r.status !== 'rejected') throw conflict(`A ${r.status} requisition is not changed; make a new one.`);
    const total = await writeLines(trx, orgId, id, input.lines);
    await trx.updateTable('purchase_requisitions').set({ ...values, estimated_total: toSqlFromPaise(total), status: 'draft', review_note: null, reviewed_at: null, reviewed_by_user_id: null }).where('id', '=', id).execute();
    return { id, number: r.number };
  }
  const today = new Date().toISOString().slice(0, 10);
  // Numbered in the company's own financial year (a Canadian one starts in January), whoever is asking: a request, the scheduler, a test.
  const org = await trx.selectFrom('organizations').select('fiscal_year_start_month').where('id', '=', orgId).executeTakeFirstOrThrow();
  const number = await allocateOrgNumber(trx, orgId, 'PR', fyLabelFor(today, org.fiscal_year_start_month), 'PR');
  const made = Number((await trx.insertInto('purchase_requisitions').values({ ...values, org_id: orgId, number, requested_by_user_id: userId, status: 'draft' }).executeTakeFirstOrThrow()).insertId);
  const total = await writeLines(trx, orgId, made, input.lines);
  await trx.updateTable('purchase_requisitions').set({ estimated_total: toSqlFromPaise(total) }).where('id', '=', made).execute();
  return { id: made, number };
}

/** Send it for approval: whoever may approve purchases is told. */
export async function submitRequisition(trx: Trx, orgId: number, userId: number | null, id: number): Promise<{ number: string; told: number }> {
  const r = await requisitionOf(trx, orgId, id);
  if (r.status !== 'draft') throw conflict(`${r.number} is ${r.status}, not a draft.`);
  await trx.updateTable('purchase_requisitions').set({ status: 'submitted', submitted_at: new Date() }).where('id', '=', id).execute();
  const approvers = (await usersWhoCan(trx, orgId, 'purchases', 'approve')).filter((u) => u !== userId);
  const told = await notify(trx, orgId, approvers, {
    kind: 'requisition', title: `${r.number} waits for your approval: ${r.purpose.slice(0, 80)}`,
    body: `Estimated ${(p(r.estimated_total) / 100).toFixed(2)}${r.needed_by ? `, needed by ${ymd(r.needed_by)}` : ''}.`, href: '/purchases/requisitions',
  });
  return { number: r.number, told };
}

/** Approve or decline a submitted requisition; not by the person who asked. */
export async function reviewRequisition(trx: Trx, orgId: number, userId: number | null, id: number, o: { approve: boolean; note?: string | null }): Promise<{ number: string }> {
  const r = await requisitionOf(trx, orgId, id);
  if (r.status !== 'submitted') throw conflict(`${r.number} is ${r.status}; only a submitted requisition is approved or declined.`);
  if (userId && r.requested_by_user_id === userId) throw forbidden('The person who asked does not approve their own requisition.');
  if (!o.approve && !o.note?.trim()) throw badRequest('Say why it is declined, so the person who asked knows what to change.');
  await trx.updateTable('purchase_requisitions').set({
    status: o.approve ? 'approved' : 'rejected', reviewed_by_user_id: userId, reviewed_at: new Date(), review_note: o.note?.trim().slice(0, 300) || null,
  }).where('id', '=', id).execute();
  if (r.requested_by_user_id) {
    await notify(trx, orgId, [r.requested_by_user_id], {
      kind: 'requisition', title: `${r.number} ${o.approve ? 'approved' : 'declined'}`, body: o.note?.trim() || (o.approve ? 'It can be turned into a purchase order.' : null), href: '/purchases/requisitions',
    });
  }
  return { number: r.number };
}

/** Turn an approved requisition into a purchase order with its lines. */
export async function convertRequisition(trx: Trx, orgId: number, userId: number | null, id: number, o: { vendorId?: number | null; date: string; expectedDate?: string | null }): Promise<{ number: string; orderId: number; orderNumber: string }> {
  const r = await requisitionOf(trx, orgId, id);
  if (r.status !== 'approved') throw conflict(`${r.number} is ${r.status}; only an approved requisition becomes an order.`);
  const vendorId = o.vendorId ?? r.vendor_id;
  if (!vendorId) throw badRequest('Choose the vendor the order goes to.');
  const lines = await trx.selectFrom('purchase_requisition_lines').selectAll().where('requisition_id', '=', id).orderBy('line_no').execute();
  const po = await createPurchaseOrder(trx, orgId, userId, {
    branchId: r.branch_id, vendorId, date: o.date, expectedDate: o.expectedDate ?? ymd(r.needed_by), status: 'open',
    notes: `From requisition ${r.number}: ${r.purpose}`,
    lines: lines.map((l) => ({ itemId: l.item_id, description: l.description, qty: Number(l.qty), uqc: l.uqc, ratePaise: p(l.estimated_rate) })),
  });
  await trx.updateTable('purchase_requisitions').set({ status: 'ordered', purchase_order_id: po.id }).where('id', '=', id).execute();
  if (r.requested_by_user_id && r.requested_by_user_id !== userId) {
    await notify(trx, orgId, [r.requested_by_user_id], { kind: 'requisition', title: `${r.number} ordered: ${po.number}`, body: null, href: '/purchases/purchase-orders' });
  }
  return { number: r.number, orderId: po.id, orderNumber: po.number };
}

export async function cancelRequisition(trx: Trx, orgId: number, id: number, reason?: string | null): Promise<{ number: string }> {
  const r = await requisitionOf(trx, orgId, id);
  if (r.status === 'ordered') throw conflict(`${r.number} has become order; cancel the order instead.`);
  if (r.status === 'cancelled') throw conflict(`${r.number} is already cancelled.`);
  await trx.updateTable('purchase_requisitions').set({ status: 'cancelled', review_note: reason?.trim().slice(0, 300) || r.review_note }).where('id', '=', id).execute();
  return { number: r.number };
}

export async function deleteRequisition(trx: Trx, orgId: number, id: number): Promise<{ number: string }> {
  const r = await requisitionOf(trx, orgId, id);
  if (r.status !== 'draft') throw conflict(`Only a draft is deleted; ${r.number} is ${r.status}.`);
  await trx.deleteFrom('purchase_requisitions').where('id', '=', id).execute();
  return { number: r.number };
}

export interface RequisitionRow {
  id: string; number: string; branchId: string; purpose: string; neededBy: string | null; vendorId: string | null; vendor: string | null; requestedBy: string | null; requestedByUserId: string | null;
  status: RequisitionStatus; estimatedPaise: Paise; submittedAt: string | null; reviewedBy: string | null; reviewedAt: string | null; reviewNote: string | null;
  order: { id: string; number: string; status: string } | null; notes: string | null; lines: number; createdAt: string;
}

export async function listRequisitions(ex: Executor, orgId: number, opts: { status?: RequisitionStatus | 'open' } = {}): Promise<RequisitionRow[]> {
  const rows = await ex.selectFrom('purchase_requisitions as r').leftJoin('contacts as v', 'v.id', 'r.vendor_id').leftJoin('users as u', 'u.id', 'r.requested_by_user_id')
    .leftJoin('users as a', 'a.id', 'r.reviewed_by_user_id').leftJoin('purchase_orders as o', 'o.id', 'r.purchase_order_id')
    .select((eb) => ['r.id', 'r.number', 'r.branch_id', 'r.purpose', 'r.needed_by', 'r.vendor_id', 'v.display_name as vendor', 'u.name as requested_by', 'r.requested_by_user_id', 'r.status', 'r.estimated_total',
      'r.submitted_at', 'a.name as reviewed_by', 'r.reviewed_at', 'r.review_note', 'r.purchase_order_id', 'o.number as order_no', 'o.status as order_status', 'r.notes', 'r.created_at',
      eb.selectFrom('purchase_requisition_lines as l').whereRef('l.requisition_id', '=', 'r.id').select(eb.fn.countAll<string>().as('n')).as('lines')])
    .where('r.org_id', '=', orgId)
    .$if(!!opts.status && opts.status !== 'open', (q) => q.where('r.status', '=', opts.status as RequisitionStatus))
    .$if(opts.status === 'open', (q) => q.where('r.status', 'in', ['draft', 'submitted', 'approved']))
    .orderBy('r.id', 'desc').limit(500).execute();
  return rows.map((r) => ({
    id: String(r.id), number: r.number, branchId: String(r.branch_id), purpose: r.purpose, neededBy: ymd(r.needed_by), vendorId: r.vendor_id ? String(r.vendor_id) : null, vendor: r.vendor,
    requestedBy: r.requested_by, requestedByUserId: r.requested_by_user_id ? String(r.requested_by_user_id) : null, status: r.status as RequisitionStatus, estimatedPaise: p(r.estimated_total),
    submittedAt: r.submitted_at ? new Date(r.submitted_at).toISOString() : null, reviewedBy: r.reviewed_by, reviewedAt: r.reviewed_at ? new Date(r.reviewed_at).toISOString() : null, reviewNote: r.review_note,
    order: r.purchase_order_id ? { id: String(r.purchase_order_id), number: String(r.order_no), status: String(r.order_status) } : null, notes: r.notes, lines: Number(r.lines), createdAt: new Date(r.created_at).toISOString(),
  }));
}

export async function requisitionDetail(ex: Executor, orgId: number, id: number) {
  const [row] = await listRequisitions(ex, orgId).then((all) => all.filter((r) => r.id === String(id)));
  if (!row) throw notFound('That requisition does not exist.');
  const lines = await ex.selectFrom('purchase_requisition_lines as l').leftJoin('items as i', 'i.id', 'l.item_id')
    .select(['l.id', 'l.line_no', 'l.item_id', 'i.name as item', 'l.description', 'l.qty', 'l.uqc', 'l.estimated_rate']).where('l.requisition_id', '=', id).orderBy('l.line_no').execute();
  return {
    ...row,
    lines: lines.map((l) => ({ id: String(l.id), lineNo: l.line_no, itemId: l.item_id ? String(l.item_id) : null, item: l.item, description: l.description, qty: Number(l.qty), uqc: l.uqc, estimatedRatePaise: p(l.estimated_rate), amountPaise: Math.round(p(l.estimated_rate) * Number(l.qty)) })),
  };
}
