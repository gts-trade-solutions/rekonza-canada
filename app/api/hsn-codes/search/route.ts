import { z } from 'zod';
import { db } from '@/lib/server/db';
import { route, query } from '@/lib/server/http';
import { searchHsnCodes } from '@/lib/server/services/hsn-search';
import { MASTER_SOURCE } from '@/lib/tax/hsn-master';

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/hsn-codes/search?q=9983&kind=service&limit=30
//
// What the HSN/SAC box offers as a code is typed: the company's saved codes
// first, then GSTN's HSN/SAC master (lib/tax/hsn-master). Readable by anyone
// who can see the saved codes, because everyone who raises a document or
// creates an item needs a code.
// ─────────────────────────────────────────────────────────────────────────────

const Q = z.object({
  q: z.string().max(80).default(''),
  kind: z.enum(['goods', 'service', 'all']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const GET = route(
  async ({ orgId, req }) => {
    const p = query(req, Q);
    const kind = p.kind === 'goods' || p.kind === 'service' ? p.kind : null;
    const { hits, digits } = await searchHsnCodes(db, orgId, p.q, { kind, limit: p.limit });
    return { hits, digits, source: MASTER_SOURCE };
  },
  { permission: { module: 'sales', action: 'view' } },
);
