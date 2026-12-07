import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, query } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import {
  correctReport, decideSuspicious, deleteReport, getFintracSettings, ID_TYPES, KYC_METHODS, largeCashRegister, listKyc, listSuspicious, logSuspicious,
  payersWithoutKyc, recordKyc, recordReport, SECTORS, setFintracSettings, type IdType, type KycMethod, type Sector,
} from '@/lib/server/services/fintrac';

// FINTRAC (lib/server/services/fintrac.ts): the large cash register for a
// period and the reports made for it; the identities verified (migration
// 164) and the large-cash payers still to verify; and the suspicious
// transactions logged, reported or considered and not reported.

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a yyyy-mm-dd date.');
const Id = z.coerce.number().int().positive();
const today = () => new Date().toISOString().slice(0, 10);

export const GET = route(async ({ orgId, req }) => {
  const q = query(req, z.object({ from: ymd.optional(), to: ymd.optional() }));
  const to = q.to ?? today();
  const from = q.from ?? `${to.slice(0, 4)}-01-01`;
  const [settings, register, kyc, suspicious] = await Promise.all([getFintracSettings(db, orgId), largeCashRegister(db, orgId, { from, to, today: today() }), listKyc(db, orgId, today()), listSuspicious(db, orgId)]);
  return {
    from, to, settings, sectors: Object.entries(SECTORS).map(([value, label]) => ({ value, label })), ...register,
    kyc, toVerify: payersWithoutKyc(register.rows, kyc), suspicious,
    kycMethods: Object.entries(KYC_METHODS).map(([value, label]) => ({ value, label })), idTypes: Object.entries(ID_TYPES).map(([value, label]) => ({ value, label })),
  };
}, { permission: { module: 'accountant', action: 'view' } });

const Input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('settings'), sector: z.enum(Object.keys(SECTORS) as [Sector, ...Sector[]]) }),
  z.object({ action: z.literal('report'), contactId: Id, date: ymd, reportedOn: ymd, reference: z.string().max(60), notes: z.string().max(500).nullish() }),
  z.object({ action: z.literal('correct'), id: Id, reportedOn: ymd, reference: z.string().max(60), notes: z.string().max(500).nullish() }),
  z.object({ action: z.literal('delete'), id: Id }),
  z.object({
    action: z.literal('kyc'), contactId: Id, method: z.enum(Object.keys(KYC_METHODS) as [KycMethod, ...KycMethod[]]),
    idType: z.enum(Object.keys(ID_TYPES) as [IdType, ...IdType[]]).nullish(), idNumber: z.string().max(60).nullish(), issuer: z.string().max(80).nullish(),
    expiresOn: ymd.nullish().or(z.literal('').transform(() => null)), verifiedOn: ymd, thirdParty: z.boolean().optional(), thirdPartyName: z.string().max(150).nullish(),
    pep: z.boolean().optional(), relationship: z.string().max(200).nullish(), notes: z.string().max(500).nullish(),
  }),
  z.object({
    action: z.literal('suspicious'), contactId: Id.nullish(), paymentId: Id.nullish(), txnDate: ymd, amountPaise: z.number().int().nonnegative().optional(),
    description: z.string().max(300), grounds: z.string().max(1000),
  }),
  // One member per action (zod refuses two with the same discriminator): the status says which fields matter.
  z.object({ action: z.literal('decide'), id: Id, status: z.enum(['reported', 'not_reported']), reportedOn: ymd.optional(), reference: z.string().max(60).optional(), note: z.string().max(500).nullish() }),
]);

export const POST = route(async ({ orgId, user, req }) => {
  const input = await body(req, Input);
  const meta = auditMeta(req);
  return transaction(async (trx) => {
    const audit = (action: 'create' | 'update' | 'void', targetType: string, targetId: number, detail: string) => logAudit({
      trx, orgId, actorUserId: user.userId, actorName: user.name, action, targetType, targetId, detail, ...meta,
    });
    switch (input.action) {
      case 'settings': {
        const s = await setFintracSettings(trx, orgId, user.userId, input.sector);
        await logAudit({ trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'update', targetType: 'organization', targetId: orgId, detail: `FINTRAC sector: ${SECTORS[input.sector]}`, ...meta });
        return s;
      }
      case 'report': {
        const r = await recordReport(trx, orgId, user.userId, input);
        await audit('create', 'fintrac_report', r.id, `Large cash transaction report ${input.reference} recorded for the cash of ${input.date}${r.late ? ' (made after the 15 days)' : ''}`);
        return { id: String(r.id), amountPaise: r.amountPaise, late: r.late };
      }
      case 'correct': {
        await correctReport(trx, orgId, input.id, input);
        await audit('update', 'fintrac_report', input.id, `Large cash transaction report corrected: ${input.reference}, reported ${input.reportedOn}`);
        return { ok: true };
      }
      case 'delete': {
        const r = await deleteReport(trx, orgId, input.id);
        await audit('void', 'fintrac_report', input.id, `Large cash transaction report ${r.reference} taken off, recorded in error`);
        return { ok: true };
      }
      case 'kyc': {
        const r = await recordKyc(trx, orgId, user.userId, input);
        await audit('create', 'fintrac_kyc', r.id, `Identity of ${r.contact} verified on ${input.verifiedOn} by ${KYC_METHODS[input.method].toLowerCase()}${input.pep ? ' (politically exposed person)' : ''}`);
        return { id: String(r.id) };
      }
      case 'suspicious': {
        const r = await logSuspicious(trx, orgId, user.userId, input);
        await audit('create', 'fintrac_suspicious', r.id, `Suspicious transaction of ${input.txnDate} logged for review: ${input.description.slice(0, 80)}`);
        return { id: String(r.id) };
      }
      case 'decide': {
        await decideSuspicious(trx, orgId, user.userId, input.id, input.status === 'reported'
          ? { status: 'reported', reportedOn: input.reportedOn ?? '', reference: input.reference ?? '', note: input.note }
          : { status: 'not_reported', note: input.note ?? '' });
        await audit('update', 'fintrac_suspicious', input.id, input.status === 'reported' ? `Suspicious transaction reported to FINTRAC on ${input.reportedOn}, reference ${input.reference}` : `Suspicious transaction considered and not reported: ${(input.note ?? '').slice(0, 120)}`);
        return { ok: true };
      }
    }
  });
}, { permission: { module: 'accountant', action: 'edit' } });
