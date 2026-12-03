import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, query } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import {
  activateContract, contractDetail, linkableDocuments, linkDocument, listContracts, renewContract, saveContract, terminateContract, unlinkDocument,
} from '@/lib/server/services/contracts';

// Contract management (lib/server/services/contracts.ts): the contracts on a
// date, one contract with its documents and history, the documents it could
// carry; entering, starting, renewing and terminating one, and putting a
// document under it.

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a yyyy-mm-dd date.');
const today = () => new Date().toISOString().slice(0, 10);
const DOC = z.enum(['invoice', 'credit_note', 'estimate', 'sales_order', 'bill', 'vendor_credit', 'purchase_order']);

export const GET = route(async ({ orgId, req }) => {
  const q = query(req, z.object({ view: z.enum(['list', 'detail', 'linkable']).default('list'), id: z.coerce.number().int().positive().optional(), asOf: ymd.optional() }));
  if (q.view === 'detail') return contractDetail(db, orgId, q.id ?? 0);
  if (q.view === 'linkable') return { documents: await linkableDocuments(db, orgId, q.id ?? 0) };
  const asOf = q.asOf ?? today();
  return { asOf, contracts: await listContracts(db, orgId, asOf) };
}, { permission: { module: 'sales', action: 'view' } });

const Contract = z.object({
  title: z.string().trim().min(1).max(200),
  kind: z.enum(['customer', 'vendor']),
  partyId: z.coerce.number().int().positive(),
  branchId: z.coerce.number().int().positive().nullish(),
  startDate: ymd,
  endDate: ymd.nullish(),
  valuePaise: z.number().int().nullish(),
  billing: z.enum(['none', 'monthly', 'quarterly', 'annual', 'milestones']).optional(),
  autoRenew: z.boolean().optional(),
  renewalMonths: z.coerce.number().int().nullish(),
  noticeDays: z.coerce.number().int().optional(),
  ownerUserId: z.coerce.number().int().positive().nullish(),
  terms: z.string().max(5000).nullish(),
});

const Input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('save'), id: z.coerce.number().int().positive().optional(), contract: Contract }),
  z.object({ action: z.literal('activate'), id: z.coerce.number().int().positive() }),
  z.object({ action: z.literal('renew'), id: z.coerce.number().int().positive(), until: ymd.nullish(), valuePaise: z.number().int().nullish() }),
  z.object({ action: z.literal('terminate'), id: z.coerce.number().int().positive(), on: ymd, reason: z.string().trim().min(1).max(300) }),
  z.object({ action: z.literal('link'), id: z.coerce.number().int().positive(), docType: DOC, docId: z.coerce.number().int().positive() }),
  z.object({ action: z.literal('unlink'), id: z.coerce.number().int().positive(), docType: DOC, docId: z.coerce.number().int().positive() }),
]);

export const POST = route(async ({ orgId, user, req }) => {
  const input = await body(req, Input);
  const audit = (trx: Parameters<typeof logAudit>[0]['trx'], action: 'create' | 'update', id: number, label: string, detail: string) => logAudit({
    trx, orgId, actorUserId: user.userId, actorName: user.name, action, targetType: 'contract', targetId: id, targetLabel: label, detail, ...auditMeta(req),
  });
  return transaction(async (trx) => {
    switch (input.action) {
      case 'save': {
        const r = await saveContract(trx, orgId, user.userId, input.contract, input.id);
        await audit(trx, input.id ? 'update' : 'create', r.id, r.number, `${input.id ? 'Changed' : 'Entered'} contract ${r.number}: ${input.contract.title}`);
        return { id: String(r.id), number: r.number };
      }
      case 'activate': await activateContract(trx, orgId, user.userId, input.id); await audit(trx, 'update', input.id, `Contract ${input.id}`, 'Contract started'); return { ok: true };
      case 'renew': {
        const r = await renewContract(trx, orgId, user.userId, input.id, input.until, input.valuePaise);
        await audit(trx, 'update', input.id, `Contract ${input.id}`, `Renewed to ${r.endDate}`);
        return r;
      }
      case 'terminate': await terminateContract(trx, orgId, user.userId, input.id, input.on, input.reason); await audit(trx, 'update', input.id, `Contract ${input.id}`, `Terminated on ${input.on}: ${input.reason}`); return { ok: true };
      case 'link': await linkDocument(trx, orgId, user.userId, input.id, input.docType, input.docId); await audit(trx, 'update', input.id, `Contract ${input.id}`, `${input.docType.replace('_', ' ')} ${input.docId} put under the contract`); return { ok: true };
      case 'unlink': await unlinkDocument(trx, orgId, input.id, input.docType, input.docId); await audit(trx, 'update', input.id, `Contract ${input.id}`, `${input.docType.replace('_', ' ')} ${input.docId} taken off the contract`); return { ok: true };
    }
  });
}, { permission: { module: 'sales', action: 'create' } });
