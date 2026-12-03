import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, query, badRequest, notFound } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { ccaSchedule, gifiSchedules, nr4Return, remitNr4, schedule1, setCcaOpening, setT2Settings, t5018Return } from '@/lib/server/reports/canada-t2';
import { taxProfile } from '@/lib/server/services/tax-profile';
import { isGifiCode } from '@/lib/tax/canada-t2';
import { nr4File, t5018File } from '@/lib/server/payroll/canada-efile';

// A Canadian company's year-end returns (lib/server/reports/canada-t2.ts):
// the T5018 and NR4 information returns, Schedule 8 (capital cost allowance)
// and the GIFI schedules of the T2, each for a year; and what a person sets
// for them: the construction flag and reporting period, the non-resident
// account number, a class's opening UCC, an account's GIFI code, and a
// month's Part XIII remittance.

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const GET = route(async ({ orgId, req }) => {
  const q = query(req, z.object({
    view: z.enum(['t5018', 'nr4', 'cca', 'gifi', 'schedule1']).default('t5018'),
    year: z.coerce.number().int().min(2000).max(2100).optional(),
  }));
  if ((await taxProfile(db, orgId)).country !== 'CA') throw badRequest('These are a Canadian company\'s returns.');
  const year = q.year ?? new Date().getFullYear();
  switch (q.view) {
    case 'nr4': return nr4Return(db, orgId, year);
    case 'cca': return ccaSchedule(db, orgId, year);
    case 'gifi': return gifiSchedules(db, orgId, year);
    // Schedule 1 and the tax estimate (2026-12-03).
    case 'schedule1': return schedule1(db, orgId, year);
    default: return t5018Return(db, orgId, year);
  }
}, { permission: { module: 'reports', action: 'view' } });

const Input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('settings'), construction: z.boolean().optional(), t5018Period: z.enum(['calendar', 'fiscal']).optional(), nrAccount: z.string().trim().max(15).nullish() }),
  // The CRA XML file of the T5018 or NR4 slips (lib/server/payroll/canada-efile.ts).
  z.object({ action: z.literal('efile'), kind: z.enum(['t5018', 'nr4']), year: z.number().int().min(2000).max(2100) }),
  z.object({ action: z.literal('remit-nr4'), period: z.string().regex(/^\d{4}-\d{2}$/), bankAccountId: z.coerce.number().int().positive(), paidOn: ymd, reference: z.string().trim().max(60).nullish() }),
  z.object({ action: z.literal('cca-opening'), classCode: z.string().trim().min(1).max(5), taxYear: z.coerce.number().int().min(2000).max(2100), openingPaise: z.number().int().min(0) }),
  z.object({ action: z.literal('gifi-code'), accountId: z.coerce.number().int().positive(), gifiCode: z.string().trim().nullish() }),
  z.object({
    action: z.literal('t2-settings'), ccpc: z.boolean(), businessLimitSharePct: z.number().min(0).max(100),
    years: z.record(z.string().regex(/^\d{4}$/), z.object({ lossesAppliedPaise: z.number().int().nonnegative().optional(), otherAdditionsPaise: z.number().int().nonnegative().optional(), otherDeductionsPaise: z.number().int().nonnegative().optional() })),
  }),
]);

export const POST = route(async ({ orgId, user, req }) => {
  const input = await body(req, Input);
  if ((await taxProfile(db, orgId)).country !== 'CA') throw badRequest('These are a Canadian company\'s returns.');
  const audit = (trx: Parameters<typeof logAudit>[0]['trx'], detail: string) => logAudit({
    trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'update', targetType: 'organization', targetId: orgId,
    targetLabel: 'Tax returns', detail, ...auditMeta(req),
  });
  return transaction(async (trx) => {
    switch (input.action) {
      case 'settings': {
        if (input.nrAccount && !/^NR[A-Z]\d{6}$/i.test(input.nrAccount)) throw badRequest('A non-resident account number reads like NRA123456: NR, a letter and six digits.');
        await trx.updateTable('organizations').set({
          ...(input.construction !== undefined ? { ca_construction: input.construction ? 1 : 0 } : {}),
          ...(input.t5018Period ? { ca_t5018_period: input.t5018Period } : {}),
          ...(input.nrAccount !== undefined ? { ca_nr_account: input.nrAccount ? input.nrAccount.toUpperCase() : null } : {}),
        }).where('id', '=', orgId).execute();
        await audit(trx, 'Tax return settings changed');
        return { ok: true };
      }
      case 'efile': {
        const file = input.kind === 't5018' ? await t5018File(trx, orgId, input.year) : await nr4File(trx, orgId, input.year);
        // The T5018 file can carry an individual's SIN: who made one is recorded.
        await logAudit({
          trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'export', targetType: 'organization', targetId: orgId,
          targetLabel: file.fileName, detail: `${input.kind.toUpperCase()} XML file made (${file.count} slip${file.count === 1 ? '' : 's'})`, ...auditMeta(req),
        });
        return file;
      }
      case 'remit-nr4': {
        const id = await remitNr4(trx, orgId, user.userId, input);
        await audit(trx, `Part XIII tax for ${input.period} remitted on ${input.paidOn}`);
        return { id: String(id) };
      }
      case 'cca-opening': {
        await setCcaOpening(trx, orgId, input);
        await audit(trx, `Opening UCC of class ${input.classCode} for ${input.taxYear} set`);
        return { ok: true };
      }
      case 'gifi-code': {
        const code = input.gifiCode || null;
        if (code && !isGifiCode(code)) throw badRequest(`${code} is not a GIFI code these schedules know.`);
        const r = await trx.updateTable('accounts').set({ gifi_code: code }).where('id', '=', input.accountId).where('org_id', '=', orgId).executeTakeFirst();
        if (!Number(r.numUpdatedRows) && !(await trx.selectFrom('accounts').select('id').where('id', '=', input.accountId).where('org_id', '=', orgId).executeTakeFirst())) throw notFound('That account does not exist.');
        await audit(trx, `GIFI code of account ${input.accountId} ${code ? `set to ${code}` : 'cleared'}`);
        return { ok: true };
      }
      case 't2-settings': {
        const s = await setT2Settings(trx, orgId, user.userId, input);
        await audit(trx, `T2 settings: ${s.ccpc ? 'CCPC' : 'not a CCPC'}, ${s.businessLimitSharePct}% of the business limit`);
        return s;
      }
    }
  });
}, { permission: { module: 'settings', action: 'edit' } });
