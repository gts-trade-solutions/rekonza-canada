import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, query } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { endAgreement, listAgreements, reportSales, saveAgreement } from '@/lib/server/services/franchise';

// Franchise accounting, as the franchisor (lib/server/services/franchise.ts):
// the agreements with their sales reports and what is unreported and unpaid;
// a new agreement (its initial fee invoiced and spread over the term), a
// period's sales reported (the royalty invoiced), an agreement ended.

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a yyyy-mm-dd date.');
const today = () => new Date().toISOString().slice(0, 10);

export const GET = route(async ({ orgId, req }) => {
  const q = query(req, z.object({ asOf: ymd.optional() }));
  const asOf = q.asOf ?? today();
  return { asOf, agreements: await listAgreements(db, orgId, asOf) };
}, { permission: { module: 'sales', action: 'view' } });

const Input = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('save'), franchiseeId: z.coerce.number().int().positive(), branchId: z.coerce.number().int().positive(), unitName: z.string().trim().min(1).max(150),
    territory: z.string().max(150).nullish(), startDate: ymd, endDate: ymd, royaltyPct: z.coerce.number(), marketingPct: z.coerce.number().optional(),
    minimumRoyaltyPaise: z.number().int().nullish(), frequency: z.enum(['monthly', 'quarterly']).optional(), taxRatePct: z.coerce.number().nullish(),
    initialFeePaise: z.number().int().nullish(), notes: z.string().max(500).nullish(),
  }),
  z.object({ action: z.literal('report'), agreementId: z.coerce.number().int().positive(), periodStart: ymd, grossSalesPaise: z.number().int().min(0), reportedOn: ymd.optional(), notes: z.string().max(300).nullish() }),
  z.object({ action: z.literal('end'), id: z.coerce.number().int().positive(), how: z.enum(['ended', 'terminated']) }),
]);

export const POST = route(async ({ orgId, user, req }) => {
  const input = await body(req, Input);
  const audit = (trx: Parameters<typeof logAudit>[0]['trx'], action: 'create' | 'update', id: number, detail: string) => logAudit({
    trx, orgId, actorUserId: user.userId, actorName: user.name, action, targetType: 'franchise_agreement', targetId: id, targetLabel: 'Franchise', detail, ...auditMeta(req),
  });
  return transaction(async (trx) => {
    switch (input.action) {
      case 'save': {
        const r = await saveAgreement(trx, orgId, user.userId, input);
        await audit(trx, 'create', r.id, `Franchise agreement for ${input.unitName}, ${input.startDate} to ${input.endDate}, royalty ${input.royaltyPct}%${r.initialFeeInvoice ? `; initial fee invoiced on ${r.initialFeeInvoice}` : ''}`);
        return { id: String(r.id), initialFeeInvoice: r.initialFeeInvoice };
      }
      case 'report': {
        const r = await reportSales(trx, orgId, user.userId, input);
        await audit(trx, 'create', input.agreementId, `Sales of ${(input.grossSalesPaise / 100).toFixed(2)} reported for the period from ${input.periodStart}; royalty invoiced on ${r.invoice}`);
        return { id: String(r.id), invoice: r.invoice, royaltyPaise: r.royaltyPaise, marketingPaise: r.marketingPaise };
      }
      case 'end': await endAgreement(trx, orgId, input.id, input.how); await audit(trx, 'update', input.id, `Agreement ${input.how}`); return { ok: true };
    }
  });
}, { permission: { module: 'sales', action: 'create' } });
