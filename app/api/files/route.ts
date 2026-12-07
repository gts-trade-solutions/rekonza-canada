import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, query, badRequest, forbidden } from '@/lib/server/http';
import { hasPermission } from '@/lib/rbac';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { ownClaim } from '@/lib/server/payroll/claims';
import {
  ATTACHABLE, ATTACHABLE_TYPES, attachFile, attachmentPermission, listAttachments, MAX_FILE_BYTES,
  type AttachableType,
} from '@/lib/server/files/attachments';

// Attachments on a record. The permission depends on what the file is attached
// to, so it is checked inside rather than declared on the route.

const Target = z.object({
  targetType: z.enum(ATTACHABLE_TYPES),
  targetId: z.coerce.number().int().positive(),
});

async function allow(role: Parameters<typeof hasPermission>[0], type: AttachableType, intent: 'read' | 'write', self?: { orgId: number; email: string; targetId: number }) {
  const { module, action } = attachmentPermission(type, intent);
  if (!hasPermission(role, module, action)) {
    // Self-service: an employee sees and adds the receipts on their own claim while it is not yet repaid (payroll/claims.ts).
    if (type === 'reimbursement_claim' && self) {
      const o = await ownClaim(db, self.orgId, self.email, self.targetId);
      if (o.own && (intent === 'read' || o.open)) return;
    }
    throw forbidden(`Your role (${role}) cannot ${intent === 'read' ? 'see' : 'change'} attachments on a ${ATTACHABLE[type].label}.`);
  }
}

export const GET = route(async ({ orgId, role, user, req }) => {
  const q = query(req, Target);
  await allow(role, q.targetType, 'read', { orgId, email: user.email, targetId: q.targetId });
  return { attachments: await listAttachments(db, orgId, q.targetType, q.targetId) };
});

export const POST = route(async ({ orgId, user, role, req }) => {
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw badRequest('Send the file as a form upload.');
  }
  const q = Target.parse({ targetType: form.get('targetType'), targetId: form.get('targetId') });
  await allow(role, q.targetType, 'write', { orgId, email: user.email, targetId: q.targetId });

  const file = form.get('file');
  if (!(file instanceof File)) throw badRequest('Choose a file to attach.');
  if (file.size > MAX_FILE_BYTES) throw badRequest(`Files can be up to ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
  const bytes = Buffer.from(await file.arrayBuffer());

  const attachment = await transaction(async (trx) => {
    const a = await attachFile(trx, orgId, user.userId, {
      type: q.targetType, targetId: q.targetId, filename: file.name, bytes,
    });
    // The company logo is a single file; a new one replaces the old.
    if (q.targetType === 'organization') {
      await trx.updateTable('organizations').set({ logo_file_id: Number(a.id) }).where('id', '=', orgId).execute();
    }
    // An item's picture, likewise: sent as its image, and an image it must be.
    if (q.targetType === 'item' && form.get('role') === 'image') {
      if (!a.contentType.startsWith('image/')) throw badRequest('An item’s picture is a PNG, JPEG or WebP image.');
      await trx.updateTable('items').set({ image_file_id: Number(a.id) }).where('id', '=', q.targetId).where('org_id', '=', orgId).execute();
    }
    await logAudit({
      trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'update',
      targetType: q.targetType, targetId: q.targetId,
      detail: `Attached ${a.filename} (${Math.ceil(a.sizeBytes / 1024)} KB) to the ${ATTACHABLE[q.targetType].label}`,
      ...auditMeta(req),
    });
    return a;
  });
  return { attachment };
});
