import { z } from 'zod';
import { db } from '@/lib/server/db';
import { route, query } from '@/lib/server/http';
import { uncategorisedLines } from '@/lib/server/services/uncategorised-payments';

// The Uncategorised tab of Payments Made (money out) and Payments Received
// (money in): banking's unmatched statement lines across every bank, cash and
// card account, each with banking's best match (uncategorised-payments.ts).
// Under /api/banking on purpose: banking is company-wide, so someone who sees
// only their own records is refused here as they are on the bank screens.

const Query = z.object({
  direction: z.enum(['in', 'out']),
  limit: z.coerce.number().int().min(1).max(500).default(500),
});

export const GET = route(
  async ({ orgId, req }) => {
    const q = query(req, Query);
    return uncategorisedLines(db, orgId, q.direction, { limit: q.limit });
  },
  { permission: { module: 'banking', action: 'view' } },
);
