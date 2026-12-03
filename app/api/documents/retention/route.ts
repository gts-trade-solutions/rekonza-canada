import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, forbidden } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { fileStore } from '@/lib/server/files/store';
import { disposeFiles, retentionReview, setLegalHold, setRetentionPolicy } from '@/lib/server/files/retention';

// Electronic document retention (lib/server/files/retention.ts): the policy by
// class, legal holds, and disposing of files past their time. The policy and
// disposals are an admin's: they decide what the company can still show.

export const GET = route(async ({ orgId }) => retentionReview(db, orgId), { permission: { module: 'accountant', action: 'view' } });

const Years = z.number().int();
const Input = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('policy'),
    years: z.object({ sales: Years, purchases: Years, banking: Years, payroll: Years, ledger: Years, library: Years, inbox: Years }),
    holdAll: z.object({ on: z.boolean(), reason: z.string().max(300).nullish() }),
  }),
  z.object({ action: z.literal('hold'), fileIds: z.array(z.coerce.number().int().positive()).min(1).max(500), reason: z.string().max(300) }),
  z.object({ action: z.literal('release'), fileIds: z.array(z.coerce.number().int().positive()).min(1).max(500) }),
  z.object({ action: z.literal('dispose'), fileIds: z.array(z.coerce.number().int().positive()).min(1).max(500) }),
]);

export const POST = route(async ({ orgId, user, req }) => {
  const input = await body(req, Input);
  if ((input.action === 'policy' || input.action === 'dispose') && user.role !== 'admin') throw forbidden('Only an admin sets the retention policy or disposes of files.');
  const meta = auditMeta(req);
  const result = await transaction(async (trx) => {
    const audit = (action: 'update' | 'delete', detail: string) => logAudit({ trx, orgId, actorUserId: user.userId, actorName: user.name, action, targetType: 'retention', targetId: orgId, detail, ...meta });
    switch (input.action) {
      case 'policy': {
        const p = await setRetentionPolicy(trx, orgId, user.userId, { years: input.years, holdAll: { on: input.holdAll.on, reason: input.holdAll.reason ?? null } });
        await audit('update', `Retention policy: ${Object.entries(p.years).map(([k, v]) => `${k} ${v} years`).join(', ')}${p.holdAll.on ? `; everything held: ${p.holdAll.reason}` : ''}`);
        return { policy: p, keys: [] as string[] };
      }
      case 'hold': {
        const n = await setLegalHold(trx, orgId, user.userId, input.fileIds, true, input.reason);
        await audit('update', `Legal hold on ${n} file(s): ${input.reason}`);
        return { held: n, keys: [] as string[] };
      }
      case 'release': {
        const n = await setLegalHold(trx, orgId, user.userId, input.fileIds, false);
        await audit('update', `Legal hold lifted from ${n} file(s)`);
        return { released: n, keys: [] as string[] };
      }
      case 'dispose': {
        const r = await disposeFiles(trx, orgId, user.userId, input.fileIds);
        await audit('delete', `${r.disposed} file(s) disposed of under the retention policy`);
        return r;
      }
    }
  });
  // The bytes go once the record of their going is committed; a store that fails leaves a file no one can open, never a missing record.
  for (const key of result.keys) await fileStore().remove(key).catch((e) => console.error('[retention] could not remove', key, e));
  const { keys, ...rest } = result;
  void keys;
  return rest;
}, { permission: { module: 'accountant', action: 'edit' } });
