import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, query, asId } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import {
  SECTORS, correctReport, deleteReport, getFintracSettings, largeCashRegister, recordReport, setFintracSettings, type Sector,
} from '@/lib/server/services/fintrac';

// FINTRAC large cash transaction reports (lib/server/services/fintrac.ts): the
// register for a period, whether the business is a reporting entity, and the
// report made for each day of $10,000 or more in cash from one payer.

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a yyyy-mm-dd date.');
const Id = z.union([z.string(), z.number()]).transform(Number);

export const GET = route(async ({ orgId, req }) => {
  const now = new Date().toISOString().slice(0, 10);
  const q = query(req, z.object({ from: ymd.optional(), to: ymd.optional() }));
  // A year back by default: what may still be due, and what was reported.
  const from = q.from ?? `${Number(now.slice(0, 4)) - 1}${now.slice(4)}`;
  const to = q.to ?? now;
  const [settings, register] = await Promise.all([getFintracSettings(db, orgId), largeCashRegister(db, orgId, { from, to })]);
  return { from, to, settings, sectors: Object.entries(SECTORS).map(([value, label]) => ({ value, label })), ...register };
}, { permission: { module: 'accountant', action: 'view' } });

const Input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('settings'), sector: z.enum(Object.keys(SECTORS) as [Sector, ...Sector[]]) }),
  z.object({ action: z.literal('report'), contactId: Id, date: ymd, reportedOn: ymd, reference: z.string().max(60), notes: z.string().max(500).nullish() }),
  z.object({ action: z.literal('correct'), id: Id, reportedOn: ymd, reference: z.string().max(60), notes: z.string().max(500).nullish() }),
  z.object({ action: z.literal('delete'), id: Id }),
]);

export const POST = route(async ({ orgId, user, req }) => {
  const input = await body(req, Input);
  const meta = auditMeta(req);
  return transaction(async (trx) => {
    const audit = (action: 'create' | 'update' | 'void', targetId: number, detail: string) => logAudit({
      trx, orgId, actorUserId: user.userId, actorName: user.name, action, targetType: 'fintrac_report', targetId, detail, ...meta,
    });
    switch (input.action) {
      case 'settings': {
        const s = await setFintracSettings(trx, orgId, user.userId, input.sector);
        await logAudit({ trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'update', targetType: 'organization', targetId: orgId, detail: `FINTRAC sector: ${SECTORS[input.sector]}`, ...meta });
        return s;
      }
      case 'report': {
        const r = await recordReport(trx, orgId, user.userId, input);
        await audit('create', r.id, `Large cash transaction report ${input.reference} recorded for the cash of ${input.date}${r.late ? ' (made after the 15 days)' : ''}`);
        return { id: asId(r.id), amountPaise: r.amountPaise, late: r.late };
      }
      case 'correct':
        await correctReport(trx, orgId, input.id, input);
        await audit('update', input.id, `Large cash transaction report corrected: ${input.reference}, reported ${input.reportedOn}`);
        return { id: asId(input.id) };
      case 'delete': {
        const r = await deleteReport(trx, orgId, input.id);
        await audit('void', input.id, `Large cash transaction report ${r.reference} taken off, recorded in error`);
        return { id: asId(input.id), deleted: true };
      }
    }
  });
}, { permission: { module: 'accountant', action: 'edit' } });
