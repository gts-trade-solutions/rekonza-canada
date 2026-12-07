import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, query } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import {
  cancelRevenueSchedule, createRevenueSchedule, recognizeRevenue, revenueSchedules, schedulableLines,
} from '@/lib/server/services/revenue-recognition';

// Revenue recognized over time (lib/server/services/revenue-recognition.ts):
// the schedules on a date, the invoice lines that can be spread; spreading a
// line, recognizing up to a date, and cancelling a schedule.

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a yyyy-mm-dd date.');
const today = () => new Date().toISOString().slice(0, 10);

export const GET = route(async ({ orgId, req }) => {
  const q = query(req, z.object({
    view: z.enum(['list', 'lines']).default('list'),
    asOf: ymd.optional(),
    search: z.string().trim().max(80).optional(),
  }));
  if (q.view === 'lines') return { lines: await schedulableLines(db, orgId, q.search ?? '') };
  return revenueSchedules(db, orgId, q.asOf ?? today());
}, { permission: { module: 'accountant', action: 'view' } });

const Input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), invoiceLineId: z.coerce.number().int().positive(), startDate: ymd, endDate: ymd, method: z.enum(['days', 'months']).default('days') }),
  z.object({ action: z.literal('recognize'), through: ymd, id: z.coerce.number().int().positive().optional() }),
  z.object({ action: z.literal('cancel'), id: z.coerce.number().int().positive(), reason: z.string().trim().max(300).nullish() }),
]);

export const POST = route(async ({ orgId, user, req }) => {
  const input = await body(req, Input);
  const audit = (trx: Parameters<typeof logAudit>[0]['trx'], action: 'create' | 'update', id: number | null, detail: string) => logAudit({
    trx, orgId, actorUserId: user.userId, actorName: user.name, action, targetType: 'revenue_schedule', targetId: id ?? orgId,
    targetLabel: 'Revenue recognition', detail, ...auditMeta(req),
  });
  return transaction(async (trx) => {
    switch (input.action) {
      case 'create': {
        const r = await createRevenueSchedule(trx, orgId, user.userId, input);
        await audit(trx, 'create', r.id, `Revenue of invoice line ${input.invoiceLineId} spread from ${input.startDate} to ${input.endDate} (${r.months} months, ${input.method === 'months' ? 'equal monthly amounts' : 'by days'})`);
        return { id: String(r.id), months: r.months };
      }
      case 'recognize': {
        const r = await recognizeRevenue(trx, orgId, user.userId, input.through, input.id);
        if (r.entries) await audit(trx, 'create', input.id ?? null, `Revenue recognized up to ${input.through}: ${r.entries} month(s), ${(r.amountPaise / 100).toFixed(2)}`);
        return r;
      }
      case 'cancel': {
        await cancelRevenueSchedule(trx, orgId, user.userId, input.id, input.reason);
        await audit(trx, 'update', input.id, `Revenue schedule cancelled${input.reason ? `: ${input.reason}` : ''}`);
        return { ok: true };
      }
    }
  });
}, { permission: { module: 'accountant', action: 'create' } });
