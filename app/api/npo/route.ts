import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, query } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import {
  cancelReceipt, donorYear, FUND_KINDS, fundStatement, issueReceipt, listFunds, listReceipts, receiptForPrint, replaceReceipt, saveFund,
} from '@/lib/server/services/npo';

// Not-for-profit accounting (lib/server/services/npo.ts): funds and their net
// assets, the statement of operations by fund, and official donation
// receipts — issued, cancelled or replaced, never deleted.

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a yyyy-mm-dd date.');
const Id = z.coerce.number().int().positive();
const today = () => new Date().toISOString().slice(0, 10);

export const GET = route(async ({ orgId, req }) => {
  const q = query(req, z.object({
    view: z.enum(['funds', 'statement', 'receipts', 'print', 'donor']).default('funds'),
    asOf: ymd.optional(), from: ymd.optional(), to: ymd.optional(), year: z.coerce.number().int().optional(), id: Id.optional(), donorId: Id.optional(),
  }));
  switch (q.view) {
    case 'funds': return { asOf: q.asOf ?? today(), kinds: FUND_KINDS, funds: await listFunds(db, orgId, q.asOf ?? today()) };
    case 'statement': {
      const to = q.to ?? today();
      const from = q.from ?? `${to.slice(0, 4)}-01-01`;
      return fundStatement(db, orgId, from, to);
    }
    case 'receipts': return { year: q.year ?? null, receipts: await listReceipts(db, orgId, q.year) };
    case 'print': { if (!q.id) throw new Error('id'); return receiptForPrint(db, orgId, q.id); }
    case 'donor': { if (!q.donorId) throw new Error('donorId'); return donorYear(db, orgId, q.donorId, q.year ?? Number(today().slice(0, 4))); }
  }
}, { permission: { module: 'accountant', action: 'view' } });

const Receipt = z.object({
  donorId: Id, receivedOn: ymd, issuedOn: ymd.nullish().or(z.literal('').transform(() => null)), kind: z.enum(['cash', 'in_kind']),
  amountPaise: z.number().int().positive(), advantagePaise: z.number().int().nonnegative().optional(), description: z.string().max(300).nullish(),
  appraiser: z.string().max(150).nullish(), fundId: Id.nullish().or(z.literal('').transform(() => null)), paymentId: Id.nullish(), placeIssued: z.string().max(120).nullish(),
});

const Input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('fund'), id: Id.optional(), name: z.string().trim().min(1).max(120), kind: z.enum(['unrestricted', 'restricted', 'endowment']), purpose: z.string().max(300).nullish(), isActive: z.boolean().optional() }),
  z.object({ action: z.literal('issue'), receipt: Receipt }),
  z.object({ action: z.literal('cancel'), id: Id, reason: z.string().trim().min(1).max(300) }),
  z.object({ action: z.literal('replace'), id: Id, receipt: Receipt }),
]);

export const POST = route(async ({ orgId, user, req }) => {
  const input = await body(req, Input);
  const meta = auditMeta(req);
  return transaction(async (trx) => {
    const audit = (action: 'create' | 'update' | 'void', targetType: string, targetId: number, label: string, detail: string) => logAudit({
      trx, orgId, actorUserId: user.userId, actorName: user.name, action, targetType, targetId, targetLabel: label, detail, ...meta,
    });
    switch (input.action) {
      case 'fund': {
        const id = await saveFund(trx, orgId, input, input.id);
        await audit(input.id ? 'update' : 'create', 'fund', id, input.name, `${input.id ? 'Changed' : 'Made'} fund ${input.name} (${FUND_KINDS[input.kind]})`);
        return { id: String(id) };
      }
      case 'issue': {
        const r = await issueReceipt(trx, orgId, user.userId, input.receipt);
        await audit('create', 'donation_receipt', r.id, r.number, `Donation receipt ${r.number} issued: eligible amount ${(r.eligiblePaise / 100).toFixed(2)}`);
        return { id: String(r.id), number: r.number, eligiblePaise: r.eligiblePaise };
      }
      case 'cancel': {
        const r = await cancelReceipt(trx, orgId, input.id, input.reason);
        await audit('void', 'donation_receipt', input.id, r.number, `Donation receipt ${r.number} cancelled: ${input.reason}`);
        return { ok: true };
      }
      case 'replace': {
        const r = await replaceReceipt(trx, orgId, user.userId, input.id, input.receipt);
        await audit('create', 'donation_receipt', r.id, r.number, `Donation receipt ${r.number} issued in place of ${r.replaced}`);
        return { id: String(r.id), number: r.number };
      }
    }
  });
}, { permission: { module: 'accountant', action: 'create' } });
