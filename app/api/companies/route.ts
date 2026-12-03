import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, unauthorized } from '@/lib/server/http';
import { currentSessionHash } from '@/lib/server/auth/session';
import { createCompany, myCompanies, switchCompany } from '@/lib/server/auth/companies';
import { clientIp } from '@/lib/server/client-ip';
import { forbidden, badRequest } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { forgetTrial } from '@/lib/server/trial';

// The companies the signed-in person works in: listing them, moving between
// them, and making a new one.

export const GET = route(async ({ user }) => ({ current: String(user.orgId), companies: await myCompanies(db, user.email, user.orgId) }));

const Input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('switch'), orgId: z.coerce.number().int().positive(), code: z.string().trim().max(20).nullish() }),
  // The platform's operator sets, extends or lifts a company's trial (migration 160): an admin of a company that is itself not on trial.
  z.object({ action: z.literal('trial'), orgId: z.coerce.number().int().positive(), until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable() }),
  z.object({
    action: z.literal('create'), name: z.string().trim().min(2).max(150),
    // An Indian state's two-digit code, or a Canadian province's two letters (country CA).
    stateCode: z.string().regex(/^(\d{2}|[A-Z]{2})$/),
    gstin: z.string().trim().max(20).nullish(), pan: z.string().trim().max(10).nullish(),
    country: z.enum(['IN', 'CA']).optional(),
    provincialRegistrations: z.record(z.string(), z.string()).nullish(),
    filingFrequency: z.enum(['monthly', 'quarterly', 'annual']).optional(),
  }),
]);

export const POST = route(async ({ user, req }) => {
  const input = await body(req, Input);
  const ip = clientIp(req);
  const userAgent = req.headers.get('user-agent');
  if (input.action === 'create') return transaction((trx) => createCompany(trx, user, input));
  if (input.action === 'trial') {
    if (user.role !== 'admin') throw forbidden('Only an admin sets a trial.');
    const mine = await db.selectFrom('organizations').select(['trial_until', 'is_demo']).where('id', '=', user.orgId).executeTakeFirstOrThrow();
    if (mine.trial_until || mine.is_demo) throw forbidden('A trial is set from the operator\'s own company, not from a trial or demo one.');
    const target = await db.selectFrom('organizations').select(['id', 'name', 'trial_until']).where('id', '=', input.orgId).executeTakeFirst();
    if (!target) throw badRequest('That company does not exist.');
    await db.updateTable('organizations').set({ trial_until: input.until }).where('id', '=', target.id).execute();
    forgetTrial(target.id);
    await logAudit({
      orgId: target.id, actorUserId: user.userId, actorName: user.name, action: 'update', targetType: 'organization', targetId: target.id, targetLabel: target.name,
      detail: input.until ? `Trial ${target.trial_until ? 'moved' : 'set'} to end on ${input.until} by the operator (${user.email})` : `Trial lifted by the operator (${user.email})`, ...auditMeta(req),
    });
    return { orgId: String(target.id), name: target.name, trialUntil: input.until };
  }
  const hash = await currentSessionHash();
  if (!hash) throw unauthorized();
  return switchCompany(db, user, hash, input.orgId, { code: input.code, ip, userAgent });
});
