import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, query, forbidden } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { hasPermission } from '@/lib/rbac';
import {
  cancelRequisition, convertRequisition, deleteRequisition, listRequisitions, requisitionDetail, reviewRequisition, saveRequisition, submitRequisition,
} from '@/lib/server/services/purchase-requisitions';

// Purchase requisitions (lib/server/services/purchase-requisitions.ts): the
// list and one requisition's lines; making, submitting, approving or
// declining one, turning an approved one into a purchase order.

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a yyyy-mm-dd date.');
const Id = z.coerce.number().int().positive();

export const GET = route(async ({ orgId, req }) => {
  const q = query(req, z.object({ id: Id.optional(), status: z.enum(['open', 'draft', 'submitted', 'approved', 'rejected', 'ordered', 'cancelled']).optional() }));
  if (q.id) return requisitionDetail(db, orgId, q.id);
  return { requisitions: await listRequisitions(db, orgId, { status: q.status }) };
}, { permission: { module: 'purchases', action: 'view' } });

const Requisition = z.object({
  branchId: Id.optional(),
  purpose: z.string().trim().min(1).max(300),
  neededBy: ymd.nullish().or(z.literal('').transform(() => null)),
  vendorId: Id.nullish().or(z.literal('').transform(() => null)),
  costCentreId: Id.nullish(),
  notes: z.string().max(1000).nullish(),
  lines: z.array(z.object({
    itemId: Id.nullish().or(z.literal('').transform(() => null)), description: z.string().max(300).default(''), qty: z.coerce.number().positive(),
    uqc: z.string().max(10).nullish(), estimatedRatePaise: z.number().int().nonnegative().nullish(),
  })).min(1).max(100),
});

const Input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('save'), id: Id.optional(), requisition: Requisition }),
  z.object({ action: z.literal('submit'), id: Id }),
  z.object({ action: z.literal('approve'), id: Id, note: z.string().max(300).nullish() }),
  z.object({ action: z.literal('reject'), id: Id, note: z.string().max(300) }),
  z.object({ action: z.literal('convert'), id: Id, vendorId: Id.nullish(), date: ymd, expectedDate: ymd.nullish().or(z.literal('').transform(() => null)) }),
  z.object({ action: z.literal('cancel'), id: Id, reason: z.string().max(300).nullish() }),
  z.object({ action: z.literal('delete'), id: Id }),
]);

export const POST = route(async ({ orgId, user, branchId, req }) => {
  const input = await body(req, Input);
  const meta = auditMeta(req);
  // Approving or declining is its own right: someone who may only make requisitions does not approve them.
  if ((input.action === 'approve' || input.action === 'reject') && !hasPermission(user.role, 'purchases', 'approve', user.permissions ?? null)) {
    throw forbidden('Approving purchases is not in your role.');
  }
  return transaction(async (trx) => {
    const audit = (action: 'create' | 'update' | 'approve' | 'reject' | 'delete' | 'void', id: number, label: string, detail: string) => logAudit({
      trx, orgId, actorUserId: user.userId, actorName: user.name, action, targetType: 'purchase_requisition', targetId: id, targetLabel: label, detail, ...meta,
    });
    switch (input.action) {
      case 'save': {
        const r = await saveRequisition(trx, orgId, user.userId, { ...input.requisition, branchId: input.requisition.branchId ?? branchId }, input.id);
        await audit(input.id ? 'update' : 'create', r.id, r.number, `${input.id ? 'Changed' : 'Made'} requisition ${r.number}: ${input.requisition.purpose}`);
        return { id: String(r.id), number: r.number };
      }
      case 'submit': { const r = await submitRequisition(trx, orgId, user.userId, input.id); await audit('update', input.id, r.number, `Requisition ${r.number} submitted for approval (${r.told} approver(s) told)`); return { ok: true }; }
      case 'approve': { const r = await reviewRequisition(trx, orgId, user.userId, input.id, { approve: true, note: input.note }); await audit('approve', input.id, r.number, `Requisition ${r.number} approved${input.note ? `: ${input.note}` : ''}`); return { ok: true }; }
      case 'reject': { const r = await reviewRequisition(trx, orgId, user.userId, input.id, { approve: false, note: input.note }); await audit('reject', input.id, r.number, `Requisition ${r.number} declined: ${input.note}`); return { ok: true }; }
      case 'convert': {
        const r = await convertRequisition(trx, orgId, user.userId, input.id, input);
        await audit('update', input.id, r.number, `Requisition ${r.number} turned into purchase order ${r.orderNumber}`);
        return { orderId: String(r.orderId), orderNumber: r.orderNumber };
      }
      case 'cancel': { const r = await cancelRequisition(trx, orgId, input.id, input.reason); await audit('void', input.id, r.number, `Requisition ${r.number} cancelled${input.reason ? `: ${input.reason}` : ''}`); return { ok: true }; }
      case 'delete': { const r = await deleteRequisition(trx, orgId, input.id); await audit('delete', input.id, r.number, `Draft requisition ${r.number} deleted`); return { ok: true }; }
    }
  });
}, { permission: { module: 'purchases', action: 'create' } });
