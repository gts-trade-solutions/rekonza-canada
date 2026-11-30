import { NextResponse } from 'next/server';
import { z } from 'zod';
import { db } from '@/lib/server/db';
import { route, query, idParam, badRequest } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { bestMatchesWorkbook } from '@/lib/server/services/bank-match-export';

// The bank account page's "Export best matches": every uncategorised line with
// its Best and Possible Matches, as an .xlsx whose "Match" column is filtered
// in Excel (lib/server/services/bank-match-export.ts). Banking is company-wide,
// so route() refuses it to a user who sees only their own records, as it does
// the rest of /api/banking.
//
//   GET /api/banking/accounts/:id/best-matches?direction=in|out&from=YYYY-MM-DD&to=YYYY-MM-DD

const Q = z.object({
  direction: z.enum(['in', 'out']).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export const GET = route(
  async ({ orgId, user, req, params }) => {
    const q = query(req, Q);
    if (q.from && q.to && q.from > q.to) throw badRequest('The start date is after the end date.');
    const out = await bestMatchesWorkbook(db, orgId, idParam(params), q);
    await logAudit({
      orgId, actorUserId: user.userId, actorName: user.name, action: 'export',
      targetType: 'bank_account', targetId: String(idParam(params)), targetLabel: out.filename,
      detail: `Exported the best matches of ${out.lines} uncategorised line(s): ${out.best} with a best match, ${out.possible} possible, ${out.none} with none`,
      ...auditMeta(req),
    });
    return new NextResponse(Buffer.from(out.bytes), {
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(out.filename)}`,
        'Cache-Control': 'no-store',
      },
    });
  },
  { permission: { module: 'banking', action: 'view' } },
);
