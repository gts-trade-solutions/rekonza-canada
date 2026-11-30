import { db } from '@/lib/server/db';
import { route, idParam, badRequest, forbidden, ApiError } from '@/lib/server/http';
import { COMPANY_WIDE_MESSAGE, ownerScope } from '@/lib/server/own-records';
import { hasPermission } from '@/lib/rbac';
import { partyStatement, type StatementSide } from '@/lib/server/reports/party-statement';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A customer's or vendor's statement of account over a period.
 * `?side=customer|vendor&from=YYYY-MM-DD&to=YYYY-MM-DD`
 *
 * The side decides the permission as well as the ledger: a vendor's statement
 * is purchasing's, and a sales role that cannot see bills cannot read it here.
 */
export const GET = route(async ({ orgId, role, params, req }) => {
  const url = new URL(req.url);
  const side = (url.searchParams.get('side') ?? 'customer') as StatementSide;
  if (side !== 'customer' && side !== 'vendor') throw badRequest('side is customer or vendor.');
  if (!hasPermission(role, side === 'customer' ? 'sales' : 'purchases', 'view')) {
    throw forbidden(side === 'customer' ? 'You cannot see customer accounts.' : 'You cannot see vendor accounts.');
  }
  // A statement of account is the party's ledger: every document and journal
  // with them, whoever raised it, and a running balance that only makes sense
  // whole. Like the other ledgers it opens only for an admin or someone who
  // sees all records (own-records.ts); a restricted person's own documents
  // with the party are on its page.
  if (ownerScope() !== null) throw new ApiError(403, COMPANY_WIDE_MESSAGE, 'company_wide');
  const from = url.searchParams.get('from') ?? '';
  const to = url.searchParams.get('to') ?? '';
  if (!DATE.test(from) || !DATE.test(to) || from > to) throw badRequest('Give a from and to date, from first.');
  // Zoho's Filter By: All, or Outstanding (only what is still unpaid).
  const filter = url.searchParams.get('filter') === 'outstanding' ? 'outstanding' : 'all';
  return partyStatement(db, orgId, idParam(params), side, from, to, filter);
});
