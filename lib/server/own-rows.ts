import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// The by-id half of "users see only their own records" (own-records.ts), for
// the routes and services that are handed a record's id: open it, change it,
// print it, email it, share it, attach to it.
//
// own-records.ts decides whose records a request may see; this file looks the
// record's creator up so each route does not repeat the same query. A record
// that does not exist (or is another company's) is left to the caller, which
// already answers it "not found" in its own words; a record someone else
// created is answered "not found" here, in the same words, so a restricted
// person cannot tell the two apart.
// ─────────────────────────────────────────────────────────────────────────────

import { sql } from 'kysely';
import type { db } from './db';
import { currentRole } from './http';
import { assertOwned, canSee, CREATOR_COLUMN, ownerScope, type OwnedTable } from './own-records';
import { approvalProgress, canTakeStep, userCustomRole, type ApprovalDoc } from './services/approvals';
import { toPaiseFromSql } from './money-sql';
import type { Executor } from './db';
import type { RoleName } from '../types';

type Ex = Executor;

/**
 * The creator columns of own-records.ts, and the recurring invoice profile,
 * which learnt who set it up in migration 139.
 */
const COLUMN = { ...CREATOR_COLUMN, recurring_invoices: 'created_by_user_id' } as const;
export type OwnedRowTable = OwnedTable | 'recurring_invoices';

/** The creator of one record, or undefined when there is no such record in this company. */
export async function creatorOf(ex: Ex, table: OwnedRowTable, orgId: number, id: number): Promise<number | null | undefined> {
  const col = COLUMN[table];
  const row = await (ex as typeof db)
    .selectFrom(table as never)
    .select(sql<number | null>`${sql.ref(col)}`.as('creator'))
    .where(sql.ref('id') as never, '=', id as never)
    .where(sql.ref('org_id') as never, '=', orgId as never)
    .executeTakeFirst() as { creator: number | null } | undefined;
  return row ? row.creator : undefined;
}

/**
 * Refuse someone else's record as "not found". Free when the request sees all
 * (admins, "sees all" users, scripts), so admins pay nothing for it. `unless`
 * is the approver's exception (a document waiting for this person's decision).
 */
export async function assertOwnedRow(
  ex: Ex, table: OwnedRowTable, orgId: number, id: number,
  what: string, opts: { unless?: boolean | (() => Promise<boolean>) } = {},
): Promise<void> {
  if (ownerScope() === null) return;
  const creator = await creatorOf(ex, table, orgId, id);
  if (creator === undefined) return; // not this company's: the caller answers it
  if (canSee(creator)) return;
  const unless = typeof opts.unless === 'function' ? await opts.unless() : !!opts.unless;
  assertOwned(creator, { what, unless });
}

/**
 * The approver's exception: a document waiting for approval that this
 * person's role may decide. They must open it to decide it, though someone
 * else raised it; they do not get that person's other documents.
 */
export async function pendingForMe(
  ex: Ex, orgId: number, doc: ApprovalDoc, id: number,
): Promise<boolean> {
  const role = currentRole() as RoleName | undefined;
  if (!role) return false;
  const table = ({ invoice: 'invoices', bill: 'bills', credit_note: 'credit_notes', purchase_order: 'purchase_orders' } as const)[doc];
  const row = await (ex as typeof db).selectFrom(table as never)
    .select([sql<string>`approval_status`.as('approval_status'), sql<string>`total`.as('total')])
    .where(sql.ref('id') as never, '=', id as never).where(sql.ref('org_id') as never, '=', orgId as never)
    .executeTakeFirst() as { approval_status: string; total: string } | undefined;
  if (!row || row.approval_status !== 'pending') return false;
  const p = await approvalProgress(ex, orgId, doc, id, toPaiseFromSql(row.total));
  if (!p) return false;
  // A step naming a custom role or a person needs to know who is asking: the scoped user's own id (own-records.ts).
  const userId = ownerScope();
  return canTakeStep({ userId: userId ?? 0, role, customRoleId: userId ? await userCustomRole(ex as typeof db, userId) : null }, p);
}

/** The table behind each printable kind (lib/print-doc.ts). */
export const PRINT_TABLE = {
  estimate: 'estimates', 'sales-order': 'sales_orders', challan: 'delivery_challans', 'credit-note': 'credit_notes',
  retainer: 'retainer_invoices', 'payment-received': 'payments', 'payment-made': 'payments',
  'purchase-order': 'purchase_orders', 'vendor-credit': 'vendor_credits', bill: 'bills',
} as const satisfies Record<string, OwnedTable>;

/**
 * Refuse someone else's printable document (a quote, an order, a payment, a
 * bill…) as "not found": printing, emailing, sharing and cloning it would
 * hand it out as surely as opening it. A bill or credit note waiting for this
 * person's approval is the approver's exception.
 */
export async function assertOwnedDocument(ex: Ex, orgId: number, kind: keyof typeof PRINT_TABLE, id: number): Promise<void> {
  const approval = kind === 'bill' ? 'bill' : kind === 'credit-note' ? 'credit_note' : null;
  await assertOwnedRow(ex, PRINT_TABLE[kind], orgId, id, 'document', {
    unless: approval ? () => pendingForMe(ex, orgId, approval, id) : undefined,
  });
}

/** The ids, of those given, that the current request may see (for a list of links to filter). */
export async function ownedIds(ex: Ex, table: OwnedRowTable, orgId: number, ids: number[]): Promise<Set<number>> {
  if (ownerScope() === null || !ids.length) return new Set(ids);
  const col = COLUMN[table];
  const rows = await (ex as typeof db).selectFrom(table as never)
    .select(sql<number>`id`.as('id'))
    .where(sql.ref('org_id') as never, '=', orgId as never)
    .where(sql.ref('id') as never, 'in', ids as never)
    .where(sql.ref(col) as never, '=', ownerScope() as never)
    .execute() as { id: number }[];
  return new Set(rows.map((r) => Number(r.id)));
}
