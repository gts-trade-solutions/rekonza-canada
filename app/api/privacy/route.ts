import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, asId } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { encryptionConfigured } from '@/lib/server/crypto/fields';
import {
  closeRequest, contactData, eraseContact, getPrivacySettings, listBreaches, listRequests, logBreach, logRequest,
  markBreach, retainedUntil, setPrivacySettings, deleteBreach, deleteRequest, updateBreach, updateRequest,
  assessBreach, commissionerReport, extendRequest, privacyLaw, PIPEDA_EXTENSION_DAYS,
} from '@/lib/server/services/privacy';

// Personal data under the DPDP Act: settings, requests, breaches, and acting on
// a request — a party's data to hand over, or erased as far as the law allows.

export const GET = route(
  async ({ orgId }) => {
    const [settings, requests, breaches, law] = await Promise.all([getPrivacySettings(db, orgId), listRequests(db, orgId), listBreaches(db, orgId), privacyLaw(db, orgId)]);
    // A Canadian company answers to PIPEDA (migration 147), an Indian one to the DPDP Act.
    return { law, settings, requests, breaches, encryptionAtRest: encryptionConfigured(), extensionDays: PIPEDA_EXTENSION_DAYS };
  },
  { permission: { module: 'settings', action: 'view' } },
);

const Id = z.union([z.string(), z.number()]).transform(Number);
const Input = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('settings'),
    grievanceOfficer: z.object({ name: z.string().max(100), email: z.string().max(150), phone: z.string().max(20) }).optional(),
    retentionYears: z.number().int().optional(), responseDays: z.number().int().optional(),
    /** Customers' and vendors' details sealed at rest (migration 167). */
    sealContacts: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('log-request'), subjectType: z.enum(['contact', 'employee', 'user', 'other']), subjectId: Id.nullish(),
    subjectName: z.string().trim().min(1, 'Who is asking?').max(200), kind: z.enum(['access', 'correction', 'erasure', 'grievance', 'consent_withdrawal']),
    details: z.string().max(1000).nullish(), receivedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }),
  z.object({ action: z.literal('close-request'), id: Id, status: z.enum(['done', 'refused']), response: z.string().max(2000) }),
  z.object({ action: z.literal('contact-data'), contactId: Id }),
  z.object({ action: z.literal('erase-contact'), contactId: Id }),
  z.object({
    action: z.literal('log-breach'), discoveredAt: z.string().min(10), description: z.string().max(2000),
    dataAffected: z.string().max(500).nullish(), peopleAffected: z.number().int().nonnegative().nullish(), measures: z.string().max(2000).nullish(),
  }),
  z.object({ action: z.literal('mark-breach'), id: Id, step: z.enum(['board_informed', 'board_report', 'people_informed', 'commissioner_reported', 'orgs_notified']), orgs: z.string().max(300).nullish() }),
  // PIPEDA (migration 147): one extension of a request, the real-risk assessment, and the Commissioner's report.
  z.object({ action: z.literal('extend-request'), id: Id, days: z.number().int(), reason: z.string().max(300) }),
  z.object({ action: z.literal('assess-breach'), id: Id, realRisk: z.boolean(), assessment: z.string().max(1000) }),
  z.object({ action: z.literal('commissioner-report'), id: Id }),
  // Edit and Delete for what was logged by hand, while nothing has followed from it (services/privacy.ts).
  z.object({
    action: z.literal('update-request'), id: Id, subjectName: z.string().trim().min(1).max(200),
    kind: z.enum(['access', 'correction', 'erasure', 'grievance', 'consent_withdrawal']), details: z.string().max(1000).nullish(),
    receivedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }),
  z.object({ action: z.literal('delete-request'), id: Id }),
  z.object({
    action: z.literal('update-breach'), id: Id, discoveredAt: z.string().min(10), description: z.string().max(2000),
    dataAffected: z.string().max(500).nullish(), peopleAffected: z.number().int().nonnegative().nullish(), measures: z.string().max(2000).nullish(),
  }),
  z.object({ action: z.literal('delete-breach'), id: Id }),
]);

export const POST = route(
  async ({ orgId, user, req }) => {
    const input = await body(req, Input);
    const meta = auditMeta(req);
    return transaction(async (trx) => {
      const audit = (targetType: string, targetId: number, detail: string) => logAudit({
        trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'update', targetType, targetId, detail, ...meta,
      });
      switch (input.action) {
        case 'settings': {
          const saved = await setPrivacySettings(trx, orgId, user.userId, {
            grievanceOfficer: input.grievanceOfficer, retentionYears: input.retentionYears, responseDays: input.responseDays,
          });
          await audit('organization', orgId, 'Privacy settings changed');
          return saved;
        }
        case 'log-request': {
          const r = await logRequest(trx, orgId, user.userId, input);
          await audit('privacy_request', r.id, `${input.kind.replace('_', ' ')} request from ${input.subjectName}, due ${r.dueOn}`);
          return { id: asId(r.id), dueOn: r.dueOn };
        }
        case 'close-request':
          await closeRequest(trx, orgId, user.userId, input.id, input);
          await audit('privacy_request', input.id, `Request ${input.status}: ${input.response.slice(0, 200)}`);
          return { id: asId(input.id) };
        case 'contact-data': {
          const data = await contactData(trx, orgId, input.contactId);
          await audit('contact', input.contactId, 'Personal data exported for a request to see it');
          return { ...data, keptUntil: await retainedUntil(trx, orgId, input.contactId) };
        }
        case 'erase-contact': {
          const r = await eraseContact(trx, orgId, input.contactId);
          await audit('contact', input.contactId, r.full
            ? 'Erased: name and every identifying detail removed; documents kept under an anonymous name'
            : `Contact details erased; name and address kept with the documents until ${r.keptUntil}, as the tax laws require`);
          return r;
        }
        case 'log-breach': {
          const id = await logBreach(trx, orgId, user.userId, input);
          await audit('privacy_breach', id, `Breach logged: ${input.description.slice(0, 200)}`);
          return { id: asId(id) };
        }
        case 'mark-breach':
          await markBreach(trx, orgId, input.id, input.step, { orgs: input.orgs });
          await audit('privacy_breach', input.id, `Breach: ${input.step.replace('_', ' ')}${input.orgs ? ` (${input.orgs})` : ''}`);
          return { id: asId(input.id) };
        case 'extend-request': {
          const r = await extendRequest(trx, orgId, input.id, input);
          await audit('privacy_request', input.id, `Request extended to ${r.extendedTo}: ${input.reason.slice(0, 200)}`);
          return { id: asId(input.id), ...r };
        }
        case 'assess-breach':
          await assessBreach(trx, orgId, input.id, input);
          await audit('privacy_breach', input.id, `Breach assessed: ${input.realRisk ? 'a real risk of significant harm' : 'no real risk of significant harm'}`);
          return { id: asId(input.id) };
        case 'commissioner-report':
          return commissionerReport(trx, orgId, input.id);
        case 'update-request':
          await updateRequest(trx, orgId, input.id, input);
          await audit('privacy_request', input.id, `Request changed: ${input.kind.replace('_', ' ')} from ${input.subjectName}, received ${input.receivedOn}`);
          return { id: asId(input.id) };
        case 'delete-request': {
          const r = await deleteRequest(trx, orgId, input.id);
          await logAudit({ trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'void', targetType: 'privacy_request', targetId: input.id, detail: `Request from ${r.subjectName} deleted, logged in error`, ...meta });
          return { id: asId(input.id), deleted: true };
        }
        case 'update-breach':
          await updateBreach(trx, orgId, input.id, input);
          await audit('privacy_breach', input.id, `Breach record changed: ${input.description.slice(0, 200)}`);
          return { id: asId(input.id) };
        case 'delete-breach': {
          const r = await deleteBreach(trx, orgId, input.id);
          await logAudit({ trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'void', targetType: 'privacy_breach', targetId: input.id, detail: `Breach record deleted, logged in error: ${r.description.slice(0, 200)}`, ...meta });
          return { id: asId(input.id), deleted: true };
        }
      }
    });
  },
  { permission: { module: 'settings', action: 'edit' } },
);
