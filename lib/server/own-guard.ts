import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// The by-id half of "users see only their own records" (own-records.ts), for a
// route that holds only a record's id: look up who created it and refuse it,
// as "not found", when it is someone else's. Nothing is read when the request
// sees all (an admin, a "sees all" user, scripts, the scheduler), so admins pay
// nothing for the check.
//
// A record that does not exist is let through: the route's own lookup then
// answers its usual "not found", worded as it always was.
// ─────────────────────────────────────────────────────────────────────────────

import { sql } from 'kysely';
import type { Executor } from './db';
import { CREATOR_COLUMN, assertOwned, ownerScope, type OwnedTable } from './own-records';
import type { PrintKind } from '@/lib/print-doc';

/** Refuse (404) a record of `table` that the current person did not create. */
export async function assertOwnedRow(ex: Executor, table: OwnedTable, orgId: number, id: number, what: string): Promise<void> {
  if (ownerScope() === null) return;
  const col = CREATOR_COLUMN[table];
  // The table and column come from CREATOR_COLUMN, never from the request.
  const { rows } = await sql<{ c: number | null }>`
    SELECT ${sql.ref(col)} AS c FROM ${sql.table(table)} WHERE id = ${id} AND org_id = ${orgId} LIMIT 1
  `.execute(ex);
  if (!rows.length) return;
  assertOwned(rows[0].c, { what });
}

/** The table behind each printable kind of document (lib/print-doc.ts). */
const PRINT_TABLE: Record<PrintKind, OwnedTable> = {
  estimate: 'estimates', 'sales-order': 'sales_orders', challan: 'delivery_challans', 'credit-note': 'credit_notes',
  retainer: 'retainer_invoices', 'payment-received': 'payments',
  'purchase-order': 'purchase_orders', 'vendor-credit': 'vendor_credits', 'payment-made': 'payments', bill: 'bills',
};

const PRINT_WHAT: Record<PrintKind, string> = {
  estimate: 'quote', 'sales-order': 'sales order', challan: 'delivery challan', 'credit-note': 'credit note',
  retainer: 'retainer invoice', 'payment-received': 'payment', 'purchase-order': 'purchase order',
  'vendor-credit': 'vendor credit', 'payment-made': 'payment', bill: 'bill',
};

/**
 * The same for a document named by its print kind (print, clone, share,
 * email): one check that covers every kind, so a printout, a copy or a share
 * link never shows what the list would not.
 */
export function assertOwnedDocument(ex: Executor, orgId: number, kind: PrintKind, id: number): Promise<void> {
  return assertOwnedRow(ex, PRINT_TABLE[kind], orgId, id, PRINT_WHAT[kind]);
}
