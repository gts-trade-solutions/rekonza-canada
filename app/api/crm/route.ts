import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, query } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { deleteDeal, moveDeal, pipeline, saveDeal, syncFromCrm, winDeal } from '@/lib/server/services/crm';

// CRM (lib/server/services/crm.ts): the pipeline; a deal entered, moved,
// won (a quote made) or lost; and a sync from another CRM — contacts and
// deals by that CRM's ids — which an integration calls with an API key.

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a yyyy-mm-dd date.');
const today = () => new Date().toISOString().slice(0, 10);
const STAGE = z.enum(['lead', 'qualified', 'proposal', 'negotiation', 'approved', 'won', 'lost']);

export const GET = route(async ({ orgId, req }) => {
  const q = query(req, z.object({ asOf: ymd.optional() }));
  return pipeline(db, orgId, q.asOf ?? today());
}, { permission: { module: 'sales', action: 'view' } });

const Deal = z.object({
  title: z.string().trim().min(1).max(200),
  contactId: z.coerce.number().int().positive().nullish(),
  amountPaise: z.number().int().optional(),
  stage: STAGE.optional(),
  probabilityPct: z.coerce.number().nullish(),
  expectedClose: ymd.nullish(),
  ownerUserId: z.coerce.number().int().positive().nullish(),
  source: z.string().max(40).nullish(),
  externalRef: z.string().max(100).nullish(),
  notes: z.string().max(1000).nullish(),
});

const Input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('save'), id: z.coerce.number().int().positive().optional(), deal: Deal }),
  z.object({ action: z.literal('move'), id: z.coerce.number().int().positive(), stage: STAGE, lostReason: z.string().max(300).nullish() }),
  z.object({ action: z.literal('win'), id: z.coerce.number().int().positive(), on: ymd.optional(), make: z.enum(['quote', 'invoice']).default('quote') }),
  z.object({ action: z.literal('delete'), id: z.coerce.number().int().positive() }),
  z.object({
    action: z.literal('sync'), source: z.string().trim().min(1).max(40),
    contacts: z.array(z.object({
      ref: z.string().min(1).max(100), name: z.string().min(1).max(150), kind: z.enum(['customer', 'vendor', 'both']).optional(), email: z.string().max(150).nullish(),
      phone: z.string().max(30).nullish(), stateCode: z.string().max(4).nullish(), address: z.string().max(300).nullish(), city: z.string().max(80).nullish(), postalCode: z.string().max(12).nullish(),
    })).max(500).default([]),
    deals: z.array(z.object({
      ref: z.string().min(1).max(100), title: z.string().min(1).max(200), contactRef: z.string().max(100).nullish(), amountPaise: z.number().int().optional(),
      stage: STAGE.optional(), probabilityPct: z.coerce.number().nullish(), expectedClose: ymd.nullish(), notes: z.string().max(1000).nullish(),
    })).max(500).default([]),
  }),
]);

export const POST = route(async ({ orgId, user, branchId, req }) => {
  const input = await body(req, Input);
  const audit = (trx: Parameters<typeof logAudit>[0]['trx'], action: 'create' | 'update' | 'delete', id: number, detail: string) => logAudit({
    trx, orgId, actorUserId: user.userId, actorName: user.name, action, targetType: 'crm_deal', targetId: id, targetLabel: 'CRM', detail, ...auditMeta(req),
  });
  return transaction(async (trx) => {
    switch (input.action) {
      case 'save': {
        const id = await saveDeal(trx, orgId, user.userId, input.deal, input.id);
        await audit(trx, input.id ? 'update' : 'create', id, `${input.id ? 'Changed' : 'Entered'} deal: ${input.deal.title}`);
        return { id: String(id) };
      }
      case 'move': await moveDeal(trx, orgId, input.id, input.stage, input.lostReason); await audit(trx, 'update', input.id, `Deal moved to ${input.stage}${input.lostReason ? `: ${input.lostReason}` : ''}`); return { ok: true };
      case 'win': {
        const r = await winDeal(trx, orgId, user.userId, input.id, branchId, input.on, input.make);
        await audit(trx, 'update', input.id, `Deal won: ${r.made} ${r.number} made`);
        return { made: r.made, estimateId: r.estimateId ? String(r.estimateId) : null, invoiceId: r.invoiceId ? String(r.invoiceId) : null, number: r.number };
      }
      case 'delete': await deleteDeal(trx, orgId, input.id); await audit(trx, 'delete', input.id, 'Deal deleted'); return { ok: true };
      case 'sync': {
        const r = await syncFromCrm(trx, orgId, user.userId, input.source, input.contacts, input.deals);
        await audit(trx, 'update', orgId, `Synced from ${input.source}: contacts ${r.contacts.created} made, ${r.contacts.updated} updated; deals ${r.deals.created} made, ${r.deals.updated} updated, ${r.deals.skipped} left as won`);
        return r;
      }
    }
  });
}, { permission: { module: 'sales', action: 'create' } });
