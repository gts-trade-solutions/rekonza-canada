import { z } from 'zod';
import { db } from '@/lib/server/db';
import { route, body, query, badRequest } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { reviewAuditTrail, writtenReview } from '@/lib/server/analytics/audit-review';

// The audit trail read for what deserves a second look (lib/server/analytics/
// audit-review.ts): the rules' findings for a period, and on request a written
// review, by an AI model with every name withheld from it, or by the rules.

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a yyyy-mm-dd date.');
const period = (from?: string, to?: string) => {
  const now = new Date().toISOString().slice(0, 10);
  const start = new Date(); start.setUTCDate(start.getUTCDate() - 30);
  const p = { from: from ?? start.toISOString().slice(0, 10), to: to ?? now };
  if (p.from > p.to) throw badRequest('The period ends before it starts.');
  if ((Date.parse(p.to) - Date.parse(p.from)) / 86_400_000 > 366) throw badRequest('Review at most a year at a time.');
  return p;
};

export const GET = route(async ({ orgId, req }) => {
  const q = query(req, z.object({ from: ymd.optional(), to: ymd.optional() }));
  return reviewAuditTrail(db, orgId, period(q.from, q.to));
}, { permission: { module: 'accountant', action: 'view' } });

export const POST = route(async ({ orgId, user, req }) => {
  const input = await body(req, z.object({ action: z.literal('written'), from: ymd.optional(), to: ymd.optional() }));
  const p = period(input.from, input.to);
  const r = await writtenReview(orgId, user.userId, p);
  await logAudit({ orgId, actorUserId: user.userId, actorName: user.name, action: 'verify', targetType: 'audit_review', targetId: orgId, detail: `Audit trail reviewed, ${p.from} to ${p.to}, written by ${r.by === 'ai' ? 'the AI model (names withheld)' : 'the rules'}`, ...auditMeta(req) });
  return r;
}, { permission: { module: 'accountant', action: 'view' } });
