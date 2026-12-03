import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, query } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { deletePlan, logService, maintenanceHistory, maintenanceSchedule, recordReading, savePlan } from '@/lib/server/services/asset-maintenance';

// Asset maintenance schedules (lib/server/services/asset-maintenance.ts): every
// plan and where it stands on a date, an asset's services and readings; a
// plan entered or changed, a service done, a meter reading.

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a yyyy-mm-dd date.');
const today = () => new Date().toISOString().slice(0, 10);

export const GET = route(async ({ orgId, req }) => {
  const q = query(req, z.object({ view: z.enum(['schedule', 'history']).default('schedule'), assetId: z.coerce.number().int().positive().optional(), asOf: ymd.optional(), soonDays: z.coerce.number().int().min(1).max(365).optional() }));
  if (q.view === 'history') return maintenanceHistory(db, orgId, q.assetId ?? 0);
  const asOf = q.asOf ?? today();
  return { asOf, plans: await maintenanceSchedule(db, orgId, asOf, q.soonDays) };
}, { permission: { module: 'accountant', action: 'view' } });

const Plan = z.object({
  assetId: z.coerce.number().int().positive(),
  task: z.string().trim().min(1).max(150),
  intervalValue: z.coerce.number(),
  intervalUnit: z.enum(['days', 'months', 'km', 'hours']),
  lastDoneOn: ymd.nullish(),
  lastReading: z.coerce.number().nullish(),
  vendorId: z.coerce.number().int().positive().nullish(),
  estimatedCostPaise: z.number().int().nullish(),
  notes: z.string().max(500).nullish(),
  isActive: z.boolean().optional(),
});

const Input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('save-plan'), id: z.coerce.number().int().positive().optional(), plan: Plan }),
  z.object({ action: z.literal('delete-plan'), id: z.coerce.number().int().positive() }),
  z.object({
    action: z.literal('log'), assetId: z.coerce.number().int().positive(), planId: z.coerce.number().int().positive().nullish(), doneOn: ymd,
    description: z.string().trim().min(1).max(300), reading: z.coerce.number().nullish(), costPaise: z.number().int().min(0).optional(),
    vendorId: z.coerce.number().int().positive().nullish(), billId: z.coerce.number().int().positive().nullish(), expenseId: z.coerce.number().int().positive().nullish(),
  }),
  z.object({ action: z.literal('reading'), assetId: z.coerce.number().int().positive(), readOn: ymd, reading: z.coerce.number() }),
]);

export const POST = route(async ({ orgId, user, req }) => {
  const input = await body(req, Input);
  const audit = (trx: Parameters<typeof logAudit>[0]['trx'], action: 'create' | 'update' | 'delete', assetId: number, detail: string) => logAudit({
    trx, orgId, actorUserId: user.userId, actorName: user.name, action, targetType: 'fixed_asset', targetId: assetId, targetLabel: 'Maintenance', detail, ...auditMeta(req),
  });
  return transaction(async (trx) => {
    switch (input.action) {
      case 'save-plan': {
        const id = await savePlan(trx, orgId, input.plan, input.id);
        await audit(trx, input.id ? 'update' : 'create', input.plan.assetId, `Maintenance plan: ${input.plan.task} every ${input.plan.intervalValue} ${input.plan.intervalUnit}`);
        return { id: String(id) };
      }
      case 'delete-plan': await deletePlan(trx, orgId, input.id); return { ok: true };
      case 'log': {
        const id = await logService(trx, orgId, user.userId, input);
        await audit(trx, 'create', input.assetId, `Service on ${input.doneOn}: ${input.description}${input.costPaise ? ` (${(input.costPaise / 100).toFixed(2)})` : ''}`);
        return { id: String(id) };
      }
      case 'reading': await recordReading(trx, orgId, user.userId, input.assetId, input.readOn, input.reading); return { ok: true };
    }
  });
}, { permission: { module: 'accountant', action: 'create' } });
