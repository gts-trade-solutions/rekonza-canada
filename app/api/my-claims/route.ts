import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, query, asId, forbidden } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { CA_CLAIM_CATEGORIES, CLAIM_CATEGORIES, employeeForUser, listClaims, saveClaim, withdrawOwnClaim } from '@/lib/server/payroll/claims';
import { notify, usersWhoCan } from '@/lib/server/services/notifications';
import { taxProfile } from '@/lib/server/services/tax-profile';
import { currencySymbol } from '@/lib/money';

// My Expense Claims (lib/server/payroll/claims.ts, self-service): the signed-in
// employee's own claims, a new one, and withdrawing one still waiting. Open to
// anyone signed in; it acts only on the employee whose email is the sign-in's.

const Id = z.union([z.string(), z.number()]).transform(Number);

export const GET = route(async ({ orgId, user }) => {
  const canadian = (await taxProfile(db, orgId)).country === 'CA';
  const me = await employeeForUser(db, orgId, user.email);
  return {
    employee: me ? { id: asId(me.id), code: me.code, name: me.name } : null,
    claims: me ? (await listClaims(db, orgId)).filter((c) => c.employeeId === String(me.id)) : [],
    categories: canadian ? CA_CLAIM_CATEGORIES : CLAIM_CATEGORIES, canadian,
  };
});

const ClaimInput = z.object({
  claimDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), category: z.string().max(60), description: z.string().max(300).nullish(),
  amountPaise: z.number().int().nonnegative(),
  province: z.string().length(2).nullish(), gstPaise: z.number().int().nonnegative().optional(), qstPaise: z.number().int().nonnegative().optional(),
  distanceKm: z.number().positive().nullish(), ratePerKm: z.number().positive().nullish(),
});

export const POST = route(async ({ orgId, user, req }) => {
  const input = await body(req, ClaimInput);
  const me = await employeeForUser(db, orgId, user.email);
  if (!me) throw forbidden('Your sign-in is not linked to an employee: ask payroll to put your email on your employee record.');
  if (input.claimDate > new Date().toISOString().slice(0, 10)) throw forbidden('A claim is for money already spent: the date cannot be in the future.');
  return transaction(async (trx) => {
    const id = await saveClaim(trx, orgId, user.userId, { ...input, employeeId: me.id });
    await logAudit({
      trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'create', targetType: 'reimbursement_claim', targetId: id,
      targetLabel: `${input.category} claim`, detail: `${me.name} claimed ${input.distanceKm ? `${input.distanceKm} km` : `${currencySymbol()}${(input.amountPaise / 100).toFixed(2)}`} for ${input.category} (self-service)`, ...auditMeta(req),
    });
    // Whoever approves payroll is told it waits.
    await notify(trx, orgId, (await usersWhoCan(trx, orgId, 'payroll', 'approve')).filter((u) => u !== user.userId), {
      kind: 'claim', title: `${me.name} submitted an expense claim: ${input.category}`, body: input.description ?? null, href: '/payroll/claims',
    });
    return { id: asId(id) };
  });
});

export const DELETE = route(async ({ orgId, user, req }) => {
  const { id } = query(req, z.object({ id: Id }));
  return transaction(async (trx) => {
    const r = await withdrawOwnClaim(trx, orgId, user.email, id);
    await logAudit({
      trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'void', targetType: 'reimbursement_claim', targetId: id,
      targetLabel: `${r.category} claim`, detail: `Withdrew their own claim of ${currencySymbol()}${(r.amountPaise / 100).toFixed(2)} before approval (self-service)`, ...auditMeta(req),
    });
    return { id: asId(id), deleted: true };
  });
});
