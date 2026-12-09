import { z } from 'zod';
import { db } from '@/lib/server/db';
import { route, query, badRequest } from '@/lib/server/http';
import { caPeriods, gstHstReturn, pstReturns, qstReturn } from '@/lib/server/reports/canada-sales-tax';
import { taxProfile } from '@/lib/server/services/tax-profile';
import { localParts, orgTimezone } from '@/lib/server/services/company-time';

// A Canadian company's sales tax returns (lib/server/reports/canada-sales-tax.ts):
// the GST/HST return, Quebec's QST return and the provinces' PST returns for a
// period, with the lines the books cannot know entered on the page.

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const cents = z.coerce.number().int().optional();

const Q = z.object({
  from: ymd.optional(),
  to: ymd.optional(),
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  line104: cents, line107: cents, line110: cents, line111: cents, line205: cents, line405: cents, qst207: cents,
  onTime: z.enum(['0', '1']).optional(),
});

export const GET = route(async ({ orgId, req }) => {
  const q = query(req, Q);
  const profile = await taxProfile(db, orgId);
  if (profile.country !== 'CA') throw badRequest('Canadian sales tax returns are for a company in Canada. An Indian company files its GST returns under GST & Taxes.');
  // Today by the company's own clock: a period ends at midnight in Toronto or Vancouver, not in UTC.
  const today = localParts(new Date(), await orgTimezone(db, orgId)).date;
  const year = q.year ?? Number((q.to ?? today).slice(0, 4));
  const periods = [...caPeriods(year, profile.filingFrequency), ...caPeriods(year - 1, profile.filingFrequency)];
  const period = q.from && q.to ? { from: q.from, to: q.to } : periods.find((p) => p.to < today) ?? periods[0];
  if (period.from > period.to) throw badRequest('The period ends before it starts.');
  const entered = {
    line104: q.line104, line107: q.line107, line110: q.line110, line111: q.line111, line205: q.line205, line405: q.line405,
    qst207: q.qst207, onTime: q.onTime === undefined ? undefined : q.onTime === '1',
  };
  const [gst, qst, pst] = await Promise.all([
    gstHstReturn(db, orgId, period, entered),
    qstReturn(db, orgId, period, entered),
    pstReturns(db, orgId, period, entered),
  ]);
  return {
    period: { from: period.from, to: period.to },
    frequency: profile.filingFrequency,
    periods: periods.map((p) => ({ from: p.from, to: p.to, label: p.label })),
    provincialRegistrations: profile.provincialRegistrations,
    gstHst: gst,
    qst,
    pst,
  };
}, { permission: { module: 'gst', action: 'view' } });
