import { z } from 'zod';
import { openCreditNote } from '@/lib/server/services/sales-extras';
import { db, transaction } from '@/lib/server/db';
import { route, body, asId, badRequest, forbidden } from '@/lib/server/http';
import { hasPermission } from '@/lib/rbac';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { approvalHistory, approve, assertDecidable, deleteRule, listRules, mayApprove, pendingApprovals, recentDecisions, reject, saveRule, submitForApproval, type RuleDoc, canTakeStep, userCustomRole } from '@/lib/server/services/approvals';
import { approveHeldJournal, rejectHeldJournal } from '@/lib/server/services/held-journals';
import { approveBatch, rejectBatch } from '@/lib/server/services/payment-batches';
import { postInvoice } from '@/lib/server/services/sales';
import { postBill } from '@/lib/server/services/purchases';
import { openPurchaseOrder } from '@/lib/server/services/purchase-documents';
import { ownerScope } from '@/lib/server/own-records';

// Approvals: the rules, what is waiting, and the steps a document goes through.
// Who may approve is the rule's business, checked by the service; this route
// only makes sure the caller can see the kind of document at all.

const MODULE: Record<RuleDoc, 'sales' | 'purchases' | 'accountant'> = { invoice: 'sales', bill: 'purchases', journal: 'accountant', payment_batch: 'purchases', credit_note: 'sales', purchase_order: 'purchases' };
const LABEL: Record<RuleDoc, string> = { invoice: 'Invoices', bill: 'Bills', journal: 'Journals', payment_batch: 'Payment batches', credit_note: 'Credit notes', purchase_order: 'Purchase orders' };

export const GET = route(async ({ orgId, role, user, req }) => {
  const url = new URL(req.url);
  const doc = url.searchParams.get('doc') as RuleDoc | null;
  const id = Number(url.searchParams.get('id'));
  if (doc && id) {
    if (!hasPermission(role, MODULE[doc], 'view')) throw forbidden('You cannot see that document.');
    await assertDecidable(db, orgId, role, doc, id);
    return { history: await approvalHistory(db, orgId, doc, id) };
  }
  const [rules, pending, recent] = await Promise.all([listRules(db, orgId), pendingApprovals(db, orgId), recentDecisions(db, orgId)]);
  // Whether the person looking may take each step: their role, custom role, or their name on it (migration 159).
  const me = { userId: user.userId, role, customRoleId: await userCustomRole(db, user.userId) };
  const mayTake = (p: (typeof pending)[number]) => !!p.approver && canTakeStep(me, { approver: p.approver, adminMayApprove: p.adminMayApprove });
  return {
    rules,
    // The approval history: what was submitted, approved or sent back, by whom and when.
    recent: recent.filter((r) => hasPermission(role, MODULE[r.documentType], 'view')),
    pending: pending
      .filter((p) => hasPermission(role, MODULE[p.documentType], 'view'))
      // Someone who sees only their own records (own-records.ts): what they sent in,
      // and what waits for their decision (the approver's exception). Nothing else.
      .filter((p) => ownerScope() === null || p.submittedById === String(user.userId) || mayTake(p))
      .map((p) => ({
        ...p,
        // Whether the person looking can approve it: their role, and not their own.
        canApprove: mayTake(p) && p.submittedById !== String(user.userId),
      })),
    canEditRules: hasPermission(role, 'settings', 'edit'),
    // Who a step can name (migration 159): the book's custom roles and its people.
    choices: hasPermission(role, 'settings', 'edit') ? {
      customRoles: (await db.selectFrom('custom_roles').select(['id', 'name', 'base_role']).where('org_id', '=', orgId).orderBy('name').execute())
        .filter((r) => r.base_role !== 'viewer').map((r) => ({ id: String(r.id), name: r.name })),
      people: (await db.selectFrom('users').select(['id', 'name', 'role']).where('org_id', '=', orgId).where('is_active', '=', 1).orderBy('name').execute())
        .filter((u) => u.role !== 'viewer').map((u) => ({ id: String(u.id), name: u.name })),
    } : null,
  };
});

const DOC = z.enum(['invoice', 'bill', 'journal', 'payment_batch', 'credit_note', 'purchase_order']);
const Input = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('save-rule'),
    id: z.union([z.string(), z.number()]).nullish(),
    documentType: DOC,
    thresholdPaise: z.number().int().nonnegative(),
    approverRole: z.enum(['admin', 'accountant', 'sales', 'staff']),
    /** The approval matrix: the roles of the steps after the first (migration 146). */
    steps: z.array(z.enum(['admin', 'accountant', 'sales', 'staff'])).max(4).optional(),
    /** The whole chain by role, custom role, person or department head (migration 159). */
    approvers: z.array(z.object({
      kind: z.enum(['role', 'custom_role', 'user', 'cost_centre_head']),
      role: z.enum(['admin', 'accountant', 'sales', 'staff']).nullish(),
      customRoleId: z.coerce.number().int().positive().nullish(),
      userId: z.coerce.number().int().positive().nullish(),
    })).min(1).max(5).optional(),
    adminMayApprove: z.boolean().optional(),
    isActive: z.boolean().default(true),
  }),
  z.object({ action: z.literal('delete-rule'), id: z.union([z.string(), z.number()]) }),
  z.object({ action: z.literal('submit'), doc: DOC, id: z.union([z.string(), z.number()]) }),
  z.object({ action: z.literal('approve'), doc: DOC, id: z.union([z.string(), z.number()]), note: z.string().max(500).nullish() }),
  z.object({ action: z.literal('reject'), doc: DOC, id: z.union([z.string(), z.number()]), reason: z.string().max(500) }),
]);

export const POST = route(async ({ orgId, user, role, req }) => {
  const input = await body(req, Input);
  const meta = auditMeta(req);

  if (input.action === 'save-rule' || input.action === 'delete-rule') {
    if (!hasPermission(role, 'settings', 'edit')) throw forbidden('Only an admin can change approval rules.');
    const id = await transaction(async (trx) => {
      if (input.action === 'delete-rule') {
        await deleteRule(trx, orgId, Number(input.id));
        await logAudit({ trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'update', targetType: 'approval_rule', targetId: Number(input.id), detail: 'Deleted an approval rule', ...meta });
        return Number(input.id);
      }
      const saved = await saveRule(trx, orgId, {
        id: input.id ? Number(input.id) : null, documentType: input.documentType,
        thresholdPaise: input.thresholdPaise, approverRole: input.approverRole, steps: input.steps ?? [], isActive: input.isActive,
        approvers: input.approvers ?? null, adminMayApprove: input.adminMayApprove,
      });
      const chain = (await listRules(trx, orgId)).find((r) => r.id === String(saved))?.approvers.map((a) => a.label) ?? [input.approverRole];
      await logAudit({
        trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'update', targetType: 'approval_rule', targetId: saved,
        detail: `${LABEL[input.documentType]} of ${(input.thresholdPaise / 100).toFixed(2)} and above need approval by ${chain.join(', then ')}${input.adminMayApprove === false ? ' (admins only at the steps naming them)' : ''}${input.isActive ? '' : ' (off)'}`,
        ...meta,
      });
      return saved;
    });
    return { id: asId(id) };
  }

  const id = Number(input.id);
  const area = MODULE[input.doc];
  if (!hasPermission(role, area, 'view')) throw forbidden('You cannot see that document.');
  // Their own, or one waiting for their decision; another person's is "not found".
  await assertDecidable(db, orgId, role, input.doc, id);

  // The approval matrix: a step before the last leaves the document waiting for the next role.
  type StepTaken = { pending: boolean; step: number; of: number; nextRole: string | null };
  let stepTaken = null as StepTaken | null;
  await transaction(async (trx) => {
    const doc = input.doc;
    // A journal reversal waiting for its checker says so in the trail (services/voucher-reversals.ts).
    const reversal = doc === 'journal'
      ? await trx.selectFrom('held_journals').select(['memo', 'reason']).where('id', '=', id).where('org_id', '=', orgId).where('reverses_entry_id', 'is not', null).executeTakeFirst()
      : undefined;
    if (input.action === 'submit') {
      if (!hasPermission(role, area, 'create')) throw forbidden('You cannot submit that document.');
      // A journal is held for approval when it is entered; there is no draft to submit.
      if (doc === 'journal' || doc === 'payment_batch') throw badRequest('That goes for approval from its own screen.');
      await submitForApproval(trx, orgId, user.userId, doc, id);
    } else if (input.action === 'approve') {
      if (doc === 'journal') {
        const r = await approveHeldJournal(trx, orgId, { userId: user.userId, role }, id, input.note);
        stepTaken = { pending: r.pending, step: r.step, of: r.of, nextRole: r.nextRole };
      } else if (doc === 'payment_batch') stepTaken = await approveBatch(trx, orgId, { userId: user.userId, role }, id, input.note);
      // A credit note posts as a draft converted to open does (services/sales-extras.ts).
      // A purchase order is issued (open) at its last approval (migration 171).
      else stepTaken = await approve(trx, orgId, { userId: user.userId, role }, doc, id, doc === 'invoice' ? postInvoice : doc === 'credit_note' ? openCreditNote : doc === 'purchase_order' ? openPurchaseOrder : postBill, input.note);
    } else if (doc === 'journal') {
      await rejectHeldJournal(trx, orgId, { userId: user.userId, role }, id, input.reason);
    } else if (doc === 'payment_batch') {
      await rejectBatch(trx, orgId, { userId: user.userId, role }, id, input.reason);
    } else {
      await reject(trx, orgId, { userId: user.userId, role }, doc, id, input.reason);
    }
    await logAudit({
      trx, orgId, actorUserId: user.userId, actorName: user.name,
      action: input.action === 'approve' ? 'approve' : 'update',
      targetType: input.doc === 'journal' ? 'held_journal' : input.doc, targetId: id,
      detail: input.action === 'submit' ? 'Submitted for approval'
        : input.action === 'approve' ? (stepTaken?.pending
          ? `Approved step ${stepTaken.step} of ${stepTaken.of}; waits for ${stepTaken.nextRole} approval${input.note ? ` — ${input.note}` : ''}`
          : `${input.doc === 'payment_batch' ? 'Released to the bank' : input.doc === 'purchase_order' ? 'Approved and issued' : reversal ? `Approved and posted: ${reversal.memo}` : 'Approved and posted'}${input.note ? ` — ${input.note}` : ''}`)
        : `Sent back: ${input.reason}`,
      ...meta,
    });
  });
  const taken = stepTaken as StepTaken | null;
  return { ok: true, ...(taken ? { pending: taken.pending, step: taken.step, of: taken.of, nextRole: taken.nextRole } : {}) };
});
