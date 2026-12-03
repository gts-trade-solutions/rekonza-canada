import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, query } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { cancelPadBatch, createPadBatch, listPadBatches, padCandidates, padFile, setDebitCode, settlePadBatch } from '@/lib/server/services/pad-collections';
import { DEBIT_TRANSACTION_CODES } from '@/lib/eft/cpa005';

// Pre-authorized debits (lib/server/services/pad-collections.ts): open
// invoices drawn from customers' accounts in a CPA-005 debit file, settled
// from the bank's returns.

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Id = z.coerce.number().int().positive();

export const GET = route(async ({ orgId, req }) => {
  const q = query(req, z.object({ view: z.enum(['batches', 'candidates']).default('batches') }));
  if (q.view === 'candidates') return { candidates: await padCandidates(db, orgId) };
  return { batches: await listPadBatches(db, orgId), debitCodes: DEBIT_TRANSACTION_CODES };
}, { permission: { module: 'sales', action: 'view' } });

const Input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), bankAccountId: Id, collectOn: ymd, invoiceIds: z.array(Id).min(1).max(500), notes: z.string().max(300).nullish() }),
  z.object({ action: z.literal('file'), id: Id, test: z.boolean().optional(), routingLine: z.boolean().optional() }),
  z.object({ action: z.literal('settle'), id: Id, collectedOn: ymd, returnsText: z.string().max(8_000_000).nullish() }),
  z.object({ action: z.literal('cancel'), id: Id }),
  z.object({ action: z.literal('debit-code'), bankAccountId: Id, code: z.string().regex(/^\d{3}$/) }),
]);

export const POST = route(async ({ orgId, user, req }) => {
  const input = await body(req, Input);
  return transaction(async (trx) => {
    const audit = (targetId: number, detail: string, action: 'create' | 'update' | 'void' | 'export' = 'update') => logAudit({
      trx, orgId, actorUserId: user.userId, actorName: user.name, action, targetType: 'pad_batch', targetId, detail, ...auditMeta(req),
    });
    switch (input.action) {
      case 'create': {
        const r = await createPadBatch(trx, orgId, user.userId, input);
        await audit(r.id, `PAD batch ${r.number}: ${r.lines} invoice(s), ${(r.totalPaise / 100).toFixed(2)}, to collect on ${input.collectOn}`, 'create');
        return { ...r, id: String(r.id) };
      }
      case 'file': {
        const f = await padFile(trx, orgId, input.id, input);
        await audit(input.id, `CPA-005 debit file made${input.test ? ' (TEST)' : ''}: ${f.debits} debit(s), ${(f.totalPaise / 100).toFixed(2)}`, 'export');
        return f;
      }
      case 'settle': {
        const r = await settlePadBatch(trx, orgId, user.userId, input.id, input);
        await audit(input.id, `PAD batch settled on ${input.collectedOn}: ${r.collected.length} collected, ${r.returned.length} returned${r.returned.length ? ` (${r.returned.map((x) => `${x.invoice}: ${x.reason}`).join('; ')})` : ''}`, 'create');
        return r;
      }
      case 'cancel': {
        await cancelPadBatch(trx, orgId, input.id);
        await audit(input.id, 'PAD batch cancelled', 'void');
        return { ok: true };
      }
      case 'debit-code': {
        await setDebitCode(trx, orgId, input.bankAccountId, input.code);
        await audit(input.bankAccountId, `PAD transaction code ${input.code} set on the bank account`);
        return { ok: true };
      }
    }
  });
}, { permission: { module: 'sales', action: 'create' } });
