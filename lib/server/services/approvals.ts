import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Maker and checker.
//
// A rule says: invoices (or bills) of at least this amount need approving by
// this role. Such a document is saved as a draft and submitted; it posts only
// when someone with the role approves it, and that someone is never the person
// who submitted it. The check sits where the ledger is written, in
// postInvoice and postBill, so no screen, import or conversion can go round it.
//
// With no rules, nothing changes: documents post as they always have.
//
// A rule can cover purchase orders too (migration 171): an order the rule
// catches is saved as a draft and issued only at its last approval, and a
// draft order cannot be billed or received.
//
// A rule can also cover manual journals. Those have no draft state of their
// own, so one that a rule catches waits in held_journals (held-journals.ts)
// and is approved from the same inbox. And payment batches: a batch the rule
// catches is released to the bank only by a second person (payment-batches.ts).
//
// The approval matrix (migration 146): a rule can name further steps, each
// another role (approval_rule_steps). Each step is approved by a different
// person — not the maker, and not anyone who approved an earlier step — one
// after the other; the document posts, or the batch is released, at the last.
// Which step a document waits at is read from its approval history: the
// approvals recorded since it was last submitted (approvalProgress).
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor, Trx } from '../db';
import type { Paise, RoleName } from '../../types';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../http';
import { assertOwned, ownerScope } from '../own-records';
import { currencySymbol, moneyLocale } from '../../money';

/**
 * Documents saved as a draft and submitted. A credit note joined them in
 * status review 7: it gives a customer money back and cuts output tax (CGST
 * Act s.34), so a rule can make a second person approve it before it posts.
 */
export type ApprovalDoc = 'invoice' | 'bill' | 'credit_note' | 'purchase_order';
/** What a rule can cover: documents, and manual journals. */
export type RuleDoc = ApprovalDoc | 'journal' | 'payment_batch';

/**
 * Who takes a step (migration 159): a built-in role; a custom role ("Finance
 * Manager", "CFO"); one named person; or the head of the document's
 * department, its cost centre.
 */
export type ApproverKind = 'role' | 'custom_role' | 'user' | 'cost_centre_head';
export interface ApproverSpec { kind: ApproverKind; role?: RoleName | null; customRoleId?: number | null; userId?: number | null }
export interface Approver { kind: ApproverKind; role: RoleName; customRoleId: number | null; userId: number | null; label: string }

export interface ApprovalRule {
  id: string;
  documentType: RuleDoc;
  thresholdPaise: Paise;
  approverRole: RoleName;
  /** The approval matrix: the roles of the steps after the first, in order (migration 146). */
  steps: RoleName[];
  /** Every step's approver, the first included, by role, custom role, person or department head (migration 159). */
  approvers: Approver[];
  /** Whether an admin may approve any step (as before), or only the steps that name them. */
  adminMayApprove: boolean;
  isActive: boolean;
}

/** Names for custom roles and people, to label approvers. */
async function approverNames(ex: Executor, orgId: number) {
  const [roles, users] = await Promise.all([
    ex.selectFrom('custom_roles').select(['id', 'name', 'base_role']).where('org_id', '=', orgId).execute(),
    ex.selectFrom('users').select(['id', 'name', 'role', 'is_active', 'custom_role_id']).where('org_id', '=', orgId).execute(),
  ]);
  return { roles: new Map(roles.map((r) => [r.id, r])), users: new Map(users.map((u) => [u.id, u])) };
}

function toApprover(kind: ApproverKind, role: RoleName, customRoleId: number | null, userId: number | null, names: Awaited<ReturnType<typeof approverNames>>): Approver {
  const label = kind === 'custom_role' ? `the ${names.roles.get(customRoleId ?? 0)?.name ?? 'custom role'}`
    : kind === 'user' ? names.users.get(userId ?? 0)?.name ?? 'a named person'
    : kind === 'cost_centre_head' ? "the head of the document's department"
    : roleName(role);
  return { kind, role, customRoleId, userId, label };
}

/** "an admin", "an accountant", "a sales user", "a staff member". */
export const roleName = (r: RoleName) => (r === 'admin' ? 'an admin' : r === 'accountant' ? 'an accountant' : r === 'sales' ? 'a sales user' : r === 'staff' ? 'a staff member' : `a ${r}`);

/** The most steps a rule can have, its own approver included. */
export const MAX_APPROVAL_STEPS = 5;

const LABEL: Record<RuleDoc, string> = { invoice: 'Invoices', bill: 'Bills', journal: 'Journals', payment_batch: 'Payment batches', credit_note: 'Credit notes', purchase_order: 'Purchase orders' };

export async function listRules(ex: Executor, orgId: number): Promise<ApprovalRule[]> {
  const rows = await ex.selectFrom('approval_rules').selectAll().where('org_id', '=', orgId)
    .orderBy('document_type').orderBy('threshold_amount').execute();
  const steps = rows.length
    ? await ex.selectFrom('approval_rule_steps').select(['rule_id', 'step', 'approver_role', 'approver_kind', 'custom_role_id', 'user_id']).where('org_id', '=', orgId).orderBy('step').execute()
    : [];
  const names = rows.length ? await approverNames(ex, orgId) : { roles: new Map(), users: new Map() };
  return rows.map((r) => {
    const mine = steps.filter((x) => x.rule_id === r.id);
    return {
      id: String(r.id),
      documentType: r.document_type,
      thresholdPaise: toPaiseFromSql(r.threshold_amount),
      approverRole: r.approver_role as RoleName,
      steps: mine.map((x) => x.approver_role as RoleName),
      approvers: [
        toApprover(r.approver_kind, r.approver_role as RoleName, r.approver_custom_role_id, r.approver_user_id, names),
        ...mine.map((x) => toApprover(x.approver_kind, x.approver_role as RoleName, x.custom_role_id, x.user_id, names)),
      ],
      adminMayApprove: !!r.admin_may_approve,
      isActive: !!r.is_active,
    };
  });
}

export async function saveRule(
  trx: Trx, orgId: number,
  input: {
    id?: number | null; documentType: RuleDoc; thresholdPaise: Paise; approverRole: RoleName; steps?: RoleName[] | null; isActive: boolean;
    /** The whole chain by role, custom role, person or department head (migration 159); replaces approverRole and steps when given. */
    approvers?: ApproverSpec[] | null;
    adminMayApprove?: boolean;
  },
) {
  if (input.thresholdPaise < 0) throw badRequest('The amount cannot be negative.');
  // Each step's approver, checked, with the built-in role it stands for (a custom role's base role, a person's role).
  const names = await approverNames(trx, orgId);
  const specs: ApproverSpec[] = input.approvers?.length
    ? input.approvers
    : [{ kind: 'role', role: input.approverRole }, ...(input.steps ?? []).map((role) => ({ kind: 'role' as const, role }))];
  if (specs.length > MAX_APPROVAL_STEPS) throw badRequest(`A rule has at most ${MAX_APPROVAL_STEPS} steps.`);
  const resolved = specs.map((sp, i): { kind: ApproverKind; role: RoleName; customRoleId: number | null; userId: number | null } => {
    const at = specs.length > 1 ? ` (step ${i + 1})` : '';
    if (sp.kind === 'custom_role') {
      const r = names.roles.get(sp.customRoleId ?? 0);
      if (!r) throw badRequest(`That custom role was not found${at}.`);
      if (r.base_role === 'viewer') throw badRequest(`The ${r.name} role is built on Viewer, which cannot approve${at}.`);
      return { kind: 'custom_role', role: r.base_role as RoleName, customRoleId: r.id, userId: null };
    }
    if (sp.kind === 'user') {
      const u = names.users.get(sp.userId ?? 0);
      if (!u || !u.is_active) throw badRequest(`That person is not an active user of this book${at}.`);
      if (u.role === 'viewer') throw badRequest(`${u.name} is a viewer and cannot approve${at}.`);
      return { kind: 'user', role: u.role as RoleName, customRoleId: null, userId: u.id };
    }
    if (sp.kind === 'cost_centre_head') return { kind: 'cost_centre_head', role: 'accountant', customRoleId: null, userId: null };
    if (!sp.role || sp.role === 'viewer') throw badRequest(`A viewer cannot approve anything; choose another role${at}.`);
    return { kind: 'role', role: sp.role, customRoleId: null, userId: null };
  });
  // The same person cannot take two steps, so a chain naming them twice could never finish.
  const people = resolved.filter((r) => r.userId).map((r) => r.userId);
  if (new Set(people).size !== people.length) throw badRequest('One person is named for two steps; each step needs someone else.');
  const steps = resolved.slice(1);
  const first = resolved[0];
  const values = {
    document_type: input.documentType,
    threshold_amount: toSqlFromPaise(input.thresholdPaise),
    approver_role: first.role,
    approver_kind: first.kind,
    approver_custom_role_id: first.customRoleId,
    approver_user_id: first.userId,
    admin_may_approve: input.adminMayApprove === false ? 0 : 1,
    is_active: input.isActive ? 1 : 0,
  };
  let id: number;
  if (input.id) {
    const there = await trx.selectFrom('approval_rules').select('id').where('id', '=', input.id).where('org_id', '=', orgId).executeTakeFirst();
    if (!there) throw notFound('That rule was not found.');
    await trx.updateTable('approval_rules').set(values).where('id', '=', input.id).execute();
    id = input.id;
  } else {
    id = Number((await trx.insertInto('approval_rules').values({ org_id: orgId, ...values }).executeTakeFirstOrThrow()).insertId);
  }
  await trx.deleteFrom('approval_rule_steps').where('rule_id', '=', id).execute();
  if (steps.length) {
    await trx.insertInto('approval_rule_steps').values(steps.map((x, i) => ({
      org_id: orgId, rule_id: id, step: i + 2, approver_role: x.role, approver_kind: x.kind, custom_role_id: x.customRoleId, user_id: x.userId,
    }))).execute();
  }
  return id;
}

export async function deleteRule(trx: Trx, orgId: number, id: number) {
  await trx.deleteFrom('approval_rules').where('id', '=', id).where('org_id', '=', orgId).execute();
}

/** The rule that catches a document of this amount, if any: the highest threshold it reaches. */
export async function ruleFor(ex: Executor, orgId: number, doc: RuleDoc, amountPaise: Paise) {
  const row = await ex.selectFrom('approval_rules').select(['id', 'approver_role', 'threshold_amount', 'approver_kind', 'approver_custom_role_id', 'approver_user_id', 'admin_may_approve'])
    .where('org_id', '=', orgId).where('document_type', '=', doc).where('is_active', '=', 1)
    .where('threshold_amount', '<=', toSqlFromPaise(amountPaise))
    .orderBy('threshold_amount', 'desc').limit(1).executeTakeFirst();
  if (!row) return null;
  const more = await ex.selectFrom('approval_rule_steps').select(['approver_role', 'approver_kind', 'custom_role_id', 'user_id']).where('rule_id', '=', row.id).orderBy('step').execute();
  const plain = row.approver_kind === 'role' && more.every((m) => m.approver_kind === 'role');
  const names = plain ? { roles: new Map(), users: new Map() } : await approverNames(ex, orgId);
  return {
    approverRole: row.approver_role as RoleName,
    thresholdPaise: toPaiseFromSql(row.threshold_amount),
    /** Every step's role, the first being approverRole. */
    chain: [row.approver_role as RoleName, ...more.map((m) => m.approver_role as RoleName)],
    /** Every step's approver (migration 159). */
    approvers: [
      toApprover(row.approver_kind, row.approver_role as RoleName, row.approver_custom_role_id, row.approver_user_id, names),
      ...more.map((m) => toApprover(m.approver_kind, m.approver_role as RoleName, m.custom_role_id, m.user_id, names)),
    ],
    adminMayApprove: !!row.admin_may_approve,
  };
}

export interface ApprovalProgress {
  chain: RoleName[];
  /** The step the document waits at, from 1. */
  step: number;
  of: number;
  /** The role that step needs. */
  role: RoleName;
  /** Who approved the steps already taken since it was submitted. */
  approvedBy: number[];
  /** Who the step waits for, a department head resolved to the document's (migration 159). */
  approver: Approver;
  approvers: Approver[];
  adminMayApprove: boolean;
}

/** The head of a document's department: its cost centre's head, when it has both. */
async function departmentHead(ex: Executor, orgId: number, doc: RuleDoc, id: number): Promise<{ userId: number; name: string; centre: string } | null> {
  if (doc !== 'invoice' && doc !== 'bill') return null;
  const doc0 = doc === 'invoice'
    ? await ex.selectFrom('invoices').select('cost_centre_id').where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst()
    : await ex.selectFrom('bills').select('cost_centre_id').where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!doc0?.cost_centre_id) return null;
  const row = await ex.selectFrom('cost_centres as cc').leftJoin('users as u', 'u.id', 'cc.head_user_id')
    .select(['cc.name as centre', 'cc.head_user_id', 'u.name', 'u.is_active'])
    .where('cc.id', '=', doc0.cost_centre_id).where('cc.org_id', '=', orgId).executeTakeFirst();
  return row?.head_user_id && row.is_active ? { userId: row.head_user_id, name: row.name ?? 'the head', centre: row.centre } : null;
}

/**
 * Where a document waiting for approval stands under the matrix: the
 * approvals recorded since it was last submitted (or sent back), and the step
 * and role it waits for. Null when no rule catches it.
 */
export async function approvalProgress(ex: Executor, orgId: number, doc: RuleDoc, id: number, amountPaise: Paise): Promise<ApprovalProgress | null> {
  const rule = await ruleFor(ex, orgId, doc, amountPaise);
  if (!rule) return null;
  const actions = await ex.selectFrom('approval_actions').select(['action', 'user_id'])
    .where('org_id', '=', orgId).where('document_type', '=', doc).where('document_id', '=', id).orderBy('id').execute();
  const approvedBy: number[] = [];
  for (let i = actions.length - 1; i >= 0 && actions[i].action === 'approved'; i--) approvedBy.unshift(Number(actions[i].user_id));
  const step = Math.min(approvedBy.length + 1, rule.chain.length);
  let approver = rule.approvers[step - 1];
  if (approver.kind === 'cost_centre_head') {
    const head = await departmentHead(ex, orgId, doc, id);
    // No department, or no head named for it: the step falls to an admin.
    approver = head
      ? { ...approver, userId: head.userId, label: `${head.name} (head of ${head.centre})` }
      : { ...approver, role: 'admin', label: 'an admin (the document has no department head)' };
  }
  return { chain: rule.chain, step, of: rule.chain.length, role: rule.chain[step - 1], approvedBy, approver, approvers: rule.approvers, adminMayApprove: rule.adminMayApprove };
}

/** Whether this person may take the step: they are who it names, or an admin where the rule lets admins approve any step. */
export function canTakeStep(user: { userId: number; role: RoleName; customRoleId?: number | null }, p: Pick<ApprovalProgress, 'approver' | 'adminMayApprove'>): boolean {
  const a = p.approver;
  const named = a.kind === 'role' ? user.role === a.role
    : a.kind === 'custom_role' ? !!user.customRoleId && user.customRoleId === a.customRoleId
    : a.userId ? user.userId === a.userId
    : user.role === 'admin';
  return named || (user.role === 'admin' && (p.adminMayApprove || (a.kind === 'cost_centre_head' && !a.userId)));
}

/** The custom role a user holds, for canTakeStep. */
export async function userCustomRole(ex: Executor, userId: number): Promise<number | null> {
  return (await ex.selectFrom('users').select('custom_role_id').where('id', '=', userId).executeTakeFirst())?.custom_role_id ?? null;
}

/** Tell the people who may take the step a document now waits at (the bell). */
export async function notifyNextApprovers(ex: Executor, orgId: number, doc: RuleDoc, id: number, amountPaise: Paise, what: string, href: string, exceptUserIds: number[] = []) {
  const p = await approvalProgress(ex, orgId, doc, id, amountPaise);
  if (!p) return 0;
  const users = await ex.selectFrom('users').select(['id', 'role', 'custom_role_id']).where('org_id', '=', orgId).where('is_active', '=', 1).execute();
  const to = users.filter((u) => !exceptUserIds.includes(u.id) && !p.approvedBy.includes(u.id)
    // Only those the step names: an admin who could step in is not told of every document.
    && canTakeStep({ userId: u.id, role: u.role as RoleName, customRoleId: u.custom_role_id }, { ...p, adminMayApprove: false }))
    .map((u) => u.id);
  const { notify } = await import('./notifications');
  return notify(ex, orgId, to, {
    kind: 'approval', title: `${what} waits for your approval`,
    body: p.of > 1 ? `Step ${p.step} of ${p.of}: ${p.approver.label}.` : `Approval by ${p.approver.label}.`, href,
  });
}

/**
 * Take this person's step of the matrix. They must hold the role the step
 * needs, and must not have approved an earlier step. A step before the last
 * is recorded here ("Step 1 of 2") and the document keeps waiting, for the
 * next role; at the last step nothing is recorded here — the caller posts (or
 * releases) and records the approval, with `note` as returned.
 */
export async function takeApprovalStep(
  trx: Trx, orgId: number, user: { userId: number; role: RoleName }, doc: RuleDoc, id: number, amountPaise: Paise, what: string, note?: string | null,
): Promise<{ final: boolean; step: number; of: number; nextRole: RoleName | null; note: string | null }> {
  const p = await approvalProgress(trx, orgId, doc, id, amountPaise);
  if (!p) return { final: true, step: 1, of: 1, nextRole: null, note: note ?? null };
  if (p.approvedBy.includes(user.userId)) {
    throw forbidden(`You approved an earlier step of ${what}. Step ${p.step} of ${p.of} needs someone else: ${p.approver.label}.`);
  }
  if (!canTakeStep({ ...user, customRoleId: await userCustomRole(trx, user.userId) }, p)) {
    throw forbidden(p.of > 1 ? `${what} is at step ${p.step} of ${p.of}: it needs approval by ${p.approver.label}.` : `${what} needs approval by ${p.approver.label}.`);
  }
  const stamped = p.of > 1 ? `Step ${p.step} of ${p.of}${note?.trim() ? `: ${note.trim()}` : ''}` : (note ?? null);
  if (p.step < p.of) {
    await recordApprovalAction(trx, orgId, doc, id, 'approved', user.userId, stamped);
    return { final: false, step: p.step, of: p.of, nextRole: p.chain[p.step], note: stamped };
  }
  return { final: true, step: p.step, of: p.of, nextRole: null, note: stamped };
}

/** Who a waiting document's step needs, when this person may not take it (null: they may send it back). */
export async function mayRejectAt(ex: Executor, orgId: number, user: RoleName | { userId: number; role: RoleName }, doc: RuleDoc, id: number, amountPaise: Paise): Promise<string | null> {
  const p = await approvalProgress(ex, orgId, doc, id, amountPaise);
  if (!p) return null;
  const who = typeof user === 'string' ? null : { ...user, customRoleId: await userCustomRole(ex, user.userId) };
  const ok = who ? canTakeStep(who, p) : mayApprove(user as RoleName, p.role);
  return ok ? null : p.approver.label;
}

/** An admin may approve anything; otherwise the role must be the rule's. */
export const mayApprove = (role: RoleName, ruleRole: RoleName) => role === 'admin' || role === ruleRole;

/**
 * Called by postInvoice and postBill before they write to the ledger. Throws
 * when a rule catches the document and it has not been approved.
 */
export async function assertApproved(
  ex: Executor, orgId: number, doc: ApprovalDoc,
  row: { total: string; approval_status: string; number: string },
) {
  if (row.approval_status === 'approved') return;
  const rule = await ruleFor(ex, orgId, doc, toPaiseFromSql(row.total));
  if (!rule) return;
  throw new ApiError(
    403,
    `${LABEL[doc]} of ${currencySymbol()}${(rule.thresholdPaise / 100).toLocaleString(moneyLocale().locale)} and above need approval by ` +
      `${rule.approverRole === 'admin' ? 'an admin' : `an ${rule.approverRole}`} before they post. ` +
      `Save ${row.number} as a draft and submit it for approval.`,
    'needs_approval',
  );
}

const TABLE = { invoice: 'invoices', bill: 'bills', credit_note: 'credit_notes', purchase_order: 'purchase_orders' } as const;

async function load(trx: Trx, orgId: number, doc: ApprovalDoc, id: number) {
  const row = doc === 'invoice'
    ? await trx.selectFrom('invoices').select(['id', 'number', 'status', 'total', 'approval_status', 'submitted_by_user_id'])
        .where('id', '=', id).where('org_id', '=', orgId).forUpdate().executeTakeFirst()
    : doc === 'credit_note'
    ? await trx.selectFrom('credit_notes').select(['id', 'number', 'status', 'total', 'approval_status', 'submitted_by_user_id'])
        .where('id', '=', id).where('org_id', '=', orgId).forUpdate().executeTakeFirst()
    : doc === 'purchase_order'
    ? await trx.selectFrom('purchase_orders').select(['id', 'number', 'status', 'total', 'approval_status', 'submitted_by_user_id'])
        .where('id', '=', id).where('org_id', '=', orgId).forUpdate().executeTakeFirst()
    : await trx.selectFrom('bills').select(['id', 'internal_no as number', 'status', 'total', 'approval_status', 'submitted_by_user_id'])
        .where('id', '=', id).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
  if (!row) throw notFound(`That ${doc} was not found.`);
  return row;
}

export async function recordApprovalAction(trx: Trx, orgId: number, doc: RuleDoc, id: number, action: 'submitted' | 'approved' | 'rejected' | 'discarded', userId: number | null, note?: string | null) {
  await trx.insertInto('approval_actions').values({
    org_id: orgId, document_type: doc, document_id: id, action, user_id: userId, note: note ?? null,
  }).execute();
}

/**
 * A draft that went in for approval and is deleted before anyone decides is a
 * decision too: the approval history records it as 'discarded', so nothing that
 * was submitted simply disappears from Approvals → Recent decisions.
 */
export async function recordDiscardedIfPending(
  trx: Trx, orgId: number, doc: ApprovalDoc, id: number, userId: number | null, note?: string | null,
) {
  const table = TABLE[doc];
  const row = await trx.selectFrom(table).select('approval_status').where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (row?.approval_status === 'pending') await recordApprovalAction(trx, orgId, doc, id, 'discarded', userId, note?.trim() || 'Deleted while waiting for approval');
}

export async function submitForApproval(trx: Trx, orgId: number, userId: number | null, doc: ApprovalDoc, id: number) {
  const row = await load(trx, orgId, doc, id);
  if (row.status !== 'draft') throw conflict(`${row.number} is not a draft; only a draft is submitted for approval.`);
  if (row.approval_status === 'pending') throw conflict(`${row.number} is already waiting for approval.`);
  const rule = await ruleFor(trx, orgId, doc, toPaiseFromSql(row.total));
  if (!rule) throw badRequest(`No approval rule covers ${row.number}; it can be posted directly.`);
  await trx.updateTable(TABLE[doc]).set({
    approval_status: 'pending', submitted_by_user_id: userId, submitted_at: new Date(), rejection_reason: null,
  }).where('id', '=', id).execute();
  await recordApprovalAction(trx, orgId, doc, id, 'submitted', userId);
  await notifyNextApprovers(trx, orgId, doc, id, toPaiseFromSql(row.total), row.number, HREF[doc](id), userId ? [userId] : []);
  return { approverRole: rule.approverRole, approverLabel: rule.approvers[0].label };
}

const HREF: Record<ApprovalDoc, (id: number) => string> = {
  invoice: (id) => `/sales/invoices/${id}`, bill: (id) => `/purchases/bills/${id}`, credit_note: (id) => `/sales/credit-notes/${id}`,
  purchase_order: (id) => `/purchases/purchase-orders?edit=${id}`,
};

/**
 * Approve and post. `post` is the posting function for the kind, passed in so
 * this module stays out of the sales and purchase services' imports.
 */
export async function approve(
  trx: Trx, orgId: number, user: { userId: number; role: RoleName }, doc: ApprovalDoc, id: number,
  post: (trx: Trx, orgId: number, userId: number, id: number) => Promise<unknown>,
  note?: string | null,
) {
  const row = await load(trx, orgId, doc, id);
  if (row.approval_status !== 'pending') throw conflict(`${row.number} is not waiting for approval.`);
  if (row.submitted_by_user_id === user.userId) {
    throw forbidden(`You submitted ${row.number}. Someone else has to approve it.`);
  }
  const step = await takeApprovalStep(trx, orgId, user, doc, id, toPaiseFromSql(row.total), row.number, note);
  // A step before the last: recorded, and it waits for the next approver, who is told.
  if (!step.final) {
    await notifyNextApprovers(trx, orgId, doc, id, toPaiseFromSql(row.total), row.number, HREF[doc](id), [user.userId, ...(row.submitted_by_user_id ? [row.submitted_by_user_id] : [])]);
    return { pending: true as const, step: step.step, of: step.of, nextRole: step.nextRole };
  }
  await trx.updateTable(TABLE[doc]).set({
    approval_status: 'approved', approved_by_user_id: user.userId, approved_at: new Date(),
  }).where('id', '=', id).execute();
  await recordApprovalAction(trx, orgId, doc, id, 'approved', user.userId, step.note);
  await post(trx, orgId, user.userId, id);
  return { pending: false as const, step: step.step, of: step.of, nextRole: null };
}

export async function reject(trx: Trx, orgId: number, user: { userId: number; role: RoleName }, doc: ApprovalDoc, id: number, reason: string) {
  const row = await load(trx, orgId, doc, id);
  if (row.approval_status !== 'pending') throw conflict(`${row.number} is not waiting for approval.`);
  if (!reason.trim()) throw badRequest('Say why it is being sent back.');
  const needs = await mayRejectAt(trx, orgId, user, doc, id, toPaiseFromSql(row.total));
  if (needs && row.submitted_by_user_id !== user.userId) {
    throw forbidden(`Only ${needs} can send ${row.number} back at this step.`);
  }
  await trx.updateTable(TABLE[doc]).set({ approval_status: 'rejected', rejection_reason: reason.trim() }).where('id', '=', id).execute();
  await recordApprovalAction(trx, orgId, doc, id, 'rejected', user.userId, reason);
}

export interface PendingApproval {
  documentType: RuleDoc;
  id: string;
  number: string;
  partyName: string;
  date: string;
  totalPaise: Paise;
  submittedBy: string | null;
  submittedById: string | null;
  submittedAt: string | null;
  approverRole: RoleName | null;
  /** Who the step waits for, by name (migration 159), and the facts canTakeStep needs. */
  approverLabel: string | null;
  approver: Approver | null;
  adminMayApprove: boolean;
  /** The approval matrix: the step it waits at, of how many, and who approved the steps before. */
  step: number;
  of: number;
  approvedBy: string[];
}

export async function pendingApprovals(ex: Executor, orgId: number): Promise<PendingApproval[]> {
  const [inv, bills, journals, batches, credits, orders] = await Promise.all([
    ex.selectFrom('invoices as d').innerJoin('contacts as c', 'c.id', 'd.customer_id')
      .leftJoin('users as u', 'u.id', 'd.submitted_by_user_id')
      .select(['d.id', 'd.number', 'd.invoice_date as date', 'd.total', 'c.display_name', 'u.name as submitted_by', 'd.submitted_by_user_id', 'd.submitted_at'])
      .where('d.org_id', '=', orgId).where('d.approval_status', '=', 'pending').execute(),
    ex.selectFrom('bills as d').innerJoin('contacts as c', 'c.id', 'd.vendor_id')
      .leftJoin('users as u', 'u.id', 'd.submitted_by_user_id')
      .select(['d.id', 'd.internal_no as number', 'd.bill_date as date', 'd.total', 'c.display_name', 'u.name as submitted_by', 'd.submitted_by_user_id', 'd.submitted_at'])
      .where('d.org_id', '=', orgId).where('d.approval_status', '=', 'pending').execute(),
    ex.selectFrom('held_journals as d').leftJoin('users as u', 'u.id', 'd.created_by_user_id')
      .select(['d.id', 'd.entry_date as date', 'd.total_amount as total', 'd.memo', 'u.name as submitted_by', 'd.created_by_user_id', 'd.created_at'])
      .where('d.org_id', '=', orgId).where('d.kind', '=', 'approval').where('d.status', '=', 'held').execute(),
    ex.selectFrom('payment_batches as d').leftJoin('users as u', 'u.id', 'd.created_by_user_id')
      .select((eb) => ['d.id', 'd.number', 'd.pay_date as date', 'd.total_amount as total', 'u.name as submitted_by', 'd.created_by_user_id', 'd.submitted_at',
        eb.selectFrom('payment_batch_lines as l').select((e) => e.fn.count<string>('l.vendor_id').distinct().as('n')).whereRef('l.batch_id', '=', 'd.id').as('suppliers')])
      .where('d.org_id', '=', orgId).where('d.status', '=', 'pending').execute(),
    ex.selectFrom('credit_notes as d').innerJoin('contacts as c', 'c.id', 'd.customer_id')
      .leftJoin('users as u', 'u.id', 'd.submitted_by_user_id')
      .select(['d.id', 'd.number', 'd.note_date as date', 'd.total', 'c.display_name', 'u.name as submitted_by', 'd.submitted_by_user_id', 'd.submitted_at'])
      .where('d.org_id', '=', orgId).where('d.approval_status', '=', 'pending').execute(),
    // Purchase orders (migration 171).
    ex.selectFrom('purchase_orders as d').innerJoin('contacts as c', 'c.id', 'd.vendor_id')
      .leftJoin('users as u', 'u.id', 'd.submitted_by_user_id')
      .select(['d.id', 'd.number', 'd.order_date as date', 'd.total', 'c.display_name', 'u.name as submitted_by', 'd.submitted_by_user_id', 'd.submitted_at'])
      .where('d.org_id', '=', orgId).where('d.approval_status', '=', 'pending').execute(),
  ]);
  const out: PendingApproval[] = [];
  const progress = async (doc: RuleDoc, id: number, total: string) => {
    const p = await approvalProgress(ex, orgId, doc, id, toPaiseFromSql(total));
    return {
      approverRole: p?.role ?? null, approverLabel: p?.approver.label ?? null, approver: p?.approver ?? null, adminMayApprove: p?.adminMayApprove ?? true,
      step: p?.step ?? 1, of: p?.of ?? 1, approvedBy: (p?.approvedBy ?? []).map(String),
    };
  };
  for (const [doc, rows] of [['invoice', inv], ['bill', bills], ['credit_note', credits], ['purchase_order', orders]] as const) {
    for (const r of rows) {
      out.push({
        documentType: doc, id: String(r.id), number: r.number, partyName: r.display_name,
        date: String(r.date).slice(0, 10), totalPaise: toPaiseFromSql(r.total),
        submittedBy: r.submitted_by, submittedById: r.submitted_by_user_id ? String(r.submitted_by_user_id) : null,
        submittedAt: r.submitted_at ? new Date(r.submitted_at).toISOString() : null,
        ...(await progress(doc, r.id, r.total)),
      });
    }
  }
  for (const r of journals) {
    out.push({
      documentType: 'journal', id: String(r.id), number: `Journal H-${r.id}`, partyName: r.memo,
      date: String(r.date).slice(0, 10), totalPaise: toPaiseFromSql(r.total),
      submittedBy: r.submitted_by, submittedById: r.created_by_user_id ? String(r.created_by_user_id) : null,
      submittedAt: new Date(r.created_at).toISOString(), ...(await progress('journal', r.id, r.total)),
    });
  }
  for (const r of batches) {
    const n = Number(r.suppliers ?? 0);
    out.push({
      documentType: 'payment_batch', id: String(r.id), number: r.number, partyName: `${n} supplier${n === 1 ? '' : 's'}`,
      date: String(r.date).slice(0, 10), totalPaise: toPaiseFromSql(r.total),
      submittedBy: r.submitted_by, submittedById: r.created_by_user_id ? String(r.created_by_user_id) : null,
      submittedAt: r.submitted_at ? new Date(r.submitted_at).toISOString() : null, ...(await progress('payment_batch', r.id, r.total)),
    });
  }
  return out.sort((a, b) => (a.submittedAt ?? '').localeCompare(b.submittedAt ?? ''));
}

export interface ApprovalDecision {
  documentType: RuleDoc; id: string; number: string; action: 'submitted' | 'approved' | 'rejected' | 'discarded'; note: string | null; by: string | null; at: string;
}

/** The latest submissions and decisions across every kind of document: the approval history at a glance. */
export async function recentDecisions(ex: Executor, orgId: number, limit = 25): Promise<ApprovalDecision[]> {
  const rows = await ex.selectFrom('approval_actions as a').leftJoin('users as u', 'u.id', 'a.user_id')
    .leftJoin('bills as b', (j) => j.onRef('b.id', '=', 'a.document_id').on('a.document_type', '=', 'bill'))
    .leftJoin('invoices as i', (j) => j.onRef('i.id', '=', 'a.document_id').on('a.document_type', '=', 'invoice'))
    .leftJoin('payment_batches as p', (j) => j.onRef('p.id', '=', 'a.document_id').on('a.document_type', '=', 'payment_batch'))
    // A credit note by its own number; a journal waiting for approval by its H- number, and once posted by its entry number.
    .leftJoin('credit_notes as cn', (j) => j.onRef('cn.id', '=', 'a.document_id').on('a.document_type', '=', 'credit_note'))
    .leftJoin('purchase_orders as po', (j) => j.onRef('po.id', '=', 'a.document_id').on('a.document_type', '=', 'purchase_order'))
    .leftJoin('held_journals as hj', (j) => j.onRef('hj.id', '=', 'a.document_id').on('a.document_type', '=', 'journal'))
    .leftJoin('journal_entries as je', 'je.id', 'hj.entry_id')
    // A draft deleted while it waited keeps its number in the record of deleted documents.
    .leftJoin('deleted_documents as dd', (j) => j.onRef('dd.doc_id', '=', 'a.document_id').onRef('dd.doc_type', '=', 'a.document_type').onRef('dd.org_id', '=', 'a.org_id'))
    .select(['a.document_type', 'a.document_id', 'a.action', 'a.note', 'a.created_at', 'u.name', 'b.internal_no', 'i.number as invoice_no', 'p.number as batch_no',
      'cn.number as credit_note_no', 'po.number as po_no', 'je.entry_no as journal_no', 'dd.number as deleted_no', 'hj.memo as journal_memo'])
    .where('a.org_id', '=', orgId)
    // Someone who sees only their own records sees the decisions on their own
    // documents and the decisions they made themselves (own-records.ts).
    .$if(ownerScope() !== null, (q) => q.where((eb) => {
      const me = ownerScope() as number;
      return eb.or([eb('a.user_id', '=', me), eb('b.created_by_user_id', '=', me), eb('i.created_by_user_id', '=', me), eb('p.created_by_user_id', '=', me), eb('cn.created_by_user_id', '=', me), eb('po.created_by_user_id', '=', me), eb('hj.created_by_user_id', '=', me)]);
    }))
    .orderBy('a.created_at', 'desc').orderBy('a.id', 'desc').limit(limit).execute();
  return rows.map((r) => ({
    documentType: r.document_type as RuleDoc, id: String(r.document_id),
    number: r.internal_no ?? r.invoice_no ?? r.batch_no ?? r.credit_note_no ?? r.po_no ?? r.deleted_no
      ?? (r.document_type === 'journal' ? (r.journal_no ? `Journal #${r.journal_no}` : `Journal H-${r.document_id}`) : `${String(r.document_type).replace(/_/g, ' ')} ${r.document_id}`),
    // A discarded journal with no note says what it was.
    action: r.action, note: r.note ?? (r.action === 'discarded' && r.journal_memo ? r.journal_memo : null), by: r.name, at: new Date(r.created_at).toISOString(),
  }));
}

const ONE: Record<RuleDoc, string> = { invoice: 'invoice', bill: 'bill', journal: 'held entry', payment_batch: 'payment batch', credit_note: 'credit note', purchase_order: 'purchase order' };

/**
 * The approver's exception (own-records.ts). Someone who sees only their own
 * records may open and decide a document waiting for their decision, though
 * someone else raised it (their role is the rule's approver); and their own, as
 * its maker. Anything else of another person's is "not found", as a record of
 * another company is. Nothing to check for someone who sees all.
 */
export async function assertDecidable(ex: Executor, orgId: number, role: RoleName, doc: RuleDoc, id: number): Promise<void> {
  if (ownerScope() === null) return;
  const row = doc === 'journal'
    ? await ex.selectFrom('held_journals').select(['created_by_user_id as by', 'total_amount as total']).select((eb) => eb.and([eb('kind', '=', 'approval'), eb('status', '=', 'held')]).as('pending'))
        .where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst()
    : doc === 'payment_batch'
    ? await ex.selectFrom('payment_batches').select(['created_by_user_id as by', 'total_amount as total']).select((eb) => eb('status', '=', 'pending').as('pending'))
        .where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst()
    : await ex.selectFrom(TABLE[doc]).select(['created_by_user_id as by', 'total']).select((eb) => eb('approval_status', '=', 'pending').as('pending'))
        .where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  let waitsForMe = false;
  if (row && Number(row.pending)) {
    const p = await approvalProgress(ex, orgId, doc, id, toPaiseFromSql(String(row.total)));
    waitsForMe = !!p && mayApprove(role, p.role);
  }
  assertOwned(row?.by, { what: ONE[doc], unless: waitsForMe });
}

export async function approvalHistory(ex: Executor, orgId: number, doc: RuleDoc, id: number) {
  const rows = await ex.selectFrom('approval_actions as a').leftJoin('users as u', 'u.id', 'a.user_id')
    .select(['a.action', 'a.note', 'a.created_at', 'u.name'])
    .where('a.org_id', '=', orgId).where('a.document_type', '=', doc).where('a.document_id', '=', id)
    .orderBy('a.created_at').orderBy('a.id').execute();
  return rows.map((r) => ({ action: r.action, note: r.note, by: r.name, at: new Date(r.created_at).toISOString() }));
}
