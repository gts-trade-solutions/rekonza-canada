import { db } from '@/lib/server/db';
import { route } from '@/lib/server/http';
import { hasPermission } from '@/lib/rbac';
import { msmeOpenBills } from '@/lib/server/services/msme';
import { activeCount } from '@/lib/server/services/exceptions';
import { complianceCalendar } from '@/lib/server/tax/compliance-calendar';
import '@/lib/server/jobs/boot';
import { ownedBy, ownerScope } from '@/lib/server/own-records';

// ─────────────────────────────────────────────────────────────────────────────
// The three numbers on the navigation rail.
//
// They used to be counted in the browser, over a seeded copy of the book. That
// worked while the store was the book; now that the ledger is in a database it
// would mean shipping every invoice and bank line to the client to count them,
// so they are counted where they live — three aggregates, no rows returned.
//
// Each is a piece of unfinished work with a deadline attached, which is the
// only kind of number worth putting on a navigation item:
//
//   einvoicePending  invoices with no IRN yet. The window is 30 days from the
//                    invoice date; after that the portal refuses it and the
//                    invoice has to be cancelled and reissued.
//   unmatched        statement lines not yet reconciled against the books.
//   msmeRisk         unpaid bills from micro and small suppliers within a week
//                    of, or past, their MSMED Act deadline (Section 43B(h)).
//   complianceDue    returns and payments overdue or due within a week, not
//                    yet marked done on the compliance calendar.
//
// Someone who sees only their own records (own-records.ts) is counted their
// own: the e-invoices of the invoices they raised. Bank lines, MSME bills and
// the compliance calendar add up the whole company, which is refused them, so
// those badges are not shown to them (0), and exceptions are only their own.
// ─────────────────────────────────────────────────────────────────────────────

export const GET = route(async ({ orgId, role, user }) => {
  const today = new Date().toISOString().slice(0, 10);
  const all = ownerScope() === null;

  const [einvoice, bank, msme, due, exceptions] = await Promise.all([
    hasPermission(role, 'gst', 'view')
      ? db
          .selectFrom('einvoices')
          .select(({ fn }) => fn.countAll<number>().as('n'))
          .where('einvoices.org_id', '=', orgId)
          .where('einvoices.status', 'in', ['pending', 'failed'])
          .$if(!all, (qb) => ownedBy(qb.innerJoin('invoices', 'invoices.id', 'einvoices.invoice_id'), 'invoices.created_by_user_id'))
          .executeTakeFirst()
      : null,

    all && hasPermission(role, 'banking', 'view')
      ? db
          .selectFrom('bank_transactions')
          .select(({ fn }) => fn.countAll<number>().as('n'))
          .where('org_id', '=', orgId)
          .where('status', '=', 'unmatched')
          .executeTakeFirst()
      : null,

    all && hasPermission(role, 'purchases', 'view')
      ? msmeOpenBills(db, orgId, today).then((bills) => ({ n: bills.filter((b) => b.risk !== 'safe').length }))
      : null,

    all && hasPermission(role, 'gst', 'view')
      ? complianceCalendar(db, orgId, new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10),
        new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10), today)
        .then((c) => ({ n: c.rows.filter((r) => r.status === 'overdue' || r.status === 'due_soon').filter((r) => !r.optional).length }))
      : null,

    // Exceptions waiting on this person; on anyone, for a manager.
    hasPermission(role, 'exceptions', 'view')
      ? activeCount(db, orgId, user.userId, all && hasPermission(role, 'exceptions', 'approve')).then((n) => ({ n }))
      : null,
  ]);

  return {
    einvoicePending: Number(einvoice?.n ?? 0),
    unmatched: Number(bank?.n ?? 0),
    msmeRisk: Number(msme?.n ?? 0),
    complianceDue: Number(due?.n ?? 0),
    exceptions: Number(exceptions?.n ?? 0),
  };
});
