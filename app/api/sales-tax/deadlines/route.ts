import { z } from 'zod';
import { db } from '@/lib/server/db';
import { route, query, body, badRequest } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { hasPermission } from '@/lib/rbac';
import { caDeadlines } from '@/lib/server/tax/canada-calendar';
import { taxProfile } from '@/lib/server/services/tax-profile';
import { localParts, orgTimezone } from '@/lib/server/services/company-time';

// What a Canadian company owes the CRA and Revenu Québec, and by when
// (lib/server/tax/canada-calendar.ts): the Canadian counterpart of India's
// compliance calendar. Payroll remittances, with their amounts, only for a
// role that sees payroll. A return, filed with the CRA outside Rekonza, is
// marked filed here (POST), with the day and the CRA's confirmation number.

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Q = z.object({ from: ymd.optional(), to: ymd.optional() });

const shift = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

export const GET = route(async ({ orgId, req, user }) => {
  const q = query(req, Q);
  const profile = await taxProfile(db, orgId);
  if (profile.country !== 'CA') throw badRequest('The tax deadlines here are a Canadian company\'s. An Indian company has its Compliance Calendar under GST & Taxes.');
  // Today by the company's own clock.
  const today = localParts(new Date(), await orgTimezone(db, orgId)).date;
  const from = q.from ?? shift(today, -60);
  const to = q.to ?? shift(today, 180);
  if (from > to) throw badRequest('The window ends before it starts.');
  const payroll = hasPermission(user.role, 'payroll', 'view');
  const rows = await caDeadlines(db, orgId, { from, to, today, payroll });
  return { today, from, to, payroll, rows };
}, { permission: { module: 'gst', action: 'view' } });

const Mark = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('file'),
    key: z.string().max(40),
    filedOn: ymd,
    confirmation: z.string().trim().max(40).nullish(),
  }),
  z.object({ action: z.literal('unfile'), key: z.string().max(40) }),
]);

export const POST = route(async ({ orgId, req, user }) => {
  const input = await body(req, Mark);
  const profile = await taxProfile(db, orgId);
  if (profile.country !== 'CA') throw badRequest("Only a Canadian company's returns are marked filed here.");
  const today = localParts(new Date(), await orgTimezone(db, orgId)).date;
  // Only a return the calendar lists and cannot see done for itself: a
  // remittance is done when Payroll records it, not by a mark here.
  const rows = await caDeadlines(db, orgId, { from: shift(today, -800), to: shift(today, 400), today, payroll: true });
  const row = rows.find((r) => r.key === input.key);
  if (!row) throw badRequest('That is not a return on the tax deadlines list.');
  if (row.tracked) throw badRequest('A remittance is done when Payroll records it paid, under Payroll → Remittances.');
  const label = `${row.title} · ${row.periodLabel}`;
  if (input.action === 'unfile') {
    await db.deleteFrom('ca_deadline_filings').where('org_id', '=', orgId).where('deadline_key', '=', input.key).execute();
    await logAudit({ orgId, actorUserId: user.userId, actorName: user.name, action: 'update', targetType: 'tax_deadline', targetId: input.key, targetLabel: label, detail: 'No longer marked filed', ...auditMeta(req) });
    return { ok: true };
  }
  if (input.filedOn > today) throw badRequest('A return cannot be marked filed on a day still to come.');
  const confirmation = input.confirmation || null;
  await db.insertInto('ca_deadline_filings')
    .values({ org_id: orgId, deadline_key: input.key, filed_on: input.filedOn, confirmation, recorded_by_user_id: user.userId })
    .onDuplicateKeyUpdate({ filed_on: input.filedOn, confirmation, recorded_by_user_id: user.userId })
    .execute();
  await logAudit({
    orgId, actorUserId: user.userId, actorName: user.name, action: 'update', targetType: 'tax_deadline', targetId: input.key, targetLabel: label,
    detail: `Marked filed on ${input.filedOn}${confirmation ? `, confirmation ${confirmation}` : ''}${input.filedOn > row.dueDate ? ` (due ${row.dueDate})` : ''}`, ...auditMeta(req),
  });
  return { ok: true };
}, { permission: { module: 'gst', action: 'edit' } });
