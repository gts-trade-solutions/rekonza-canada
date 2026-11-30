import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Whose records a person may see inside their company.
//
// Companies are walled off from each other already: every row carries its
// org_id, and every query is filtered by the session's company, never by an id
// the browser sends. This is the wall INSIDE a company (the client's ask of
// 2026-11-30): a company's admins see every record; anyone else sees what they
// created themselves (the documents they raised, the entries they posted, the
// files they uploaded), unless an admin ticked "Sees all records" on them.
//
// Two halves, both applied by route() on every request:
//
//   1. ownerScope(): the user id whose records this request may see, or null
//      when it may see all. Services filter their lists with ownedBy() and
//      refuse someone else's record with assertOwned(), which answers "not
//      found" exactly as a record of another company would, so a restricted
//      user cannot even learn that a number exists.
//
//   2. companyWide(): the screens that add up everyone's work (the financial
//      statements, ledgers, GST returns, banking, payroll, the audit trail,
//      consolidation, the integration check). A restricted user is refused
//      them outright; showing their own slice of a balance sheet would be
//      meaningless and showing the whole would undo the rule.
//
// Shared masters stay shared: customers, vendors, items, the chart of
// accounts, branches and tax rates are needed by everyone to raise documents.
// ─────────────────────────────────────────────────────────────────────────────

import { AsyncLocalStorage } from 'node:async_hooks';
import { ApiError } from './http';

/** Who created each kind of record (the column that says it). */
export const CREATOR_COLUMN = {
  invoices: 'created_by_user_id',
  estimates: 'created_by_user_id',
  sales_orders: 'created_by_user_id',
  delivery_challans: 'created_by_user_id',
  credit_notes: 'created_by_user_id',
  retainer_invoices: 'created_by_user_id',
  payments: 'created_by_user_id',
  bills: 'created_by_user_id',
  purchase_orders: 'created_by_user_id',
  vendor_credits: 'created_by_user_id',
  goods_receipts: 'created_by_user_id',
  bills_of_entry: 'created_by_user_id',
  expenses: 'created_by_user_id',
  recurring_purchases: 'created_by_user_id',
  stock_adjustments: 'created_by_user_id',
  stock_transfers: 'created_by_user_id',
  productions: 'created_by_user_id',
  held_journals: 'created_by_user_id',
  journal_entries: 'posted_by_user_id',
  journal_templates: 'created_by_user_id',
  files: 'uploaded_by_user_id',
  documents: 'created_by_user_id',
  import_batches: 'created_by_user_id',
  time_entries: 'user_id',
  projects: 'created_by_user_id',
  reimbursement_claims: 'created_by_user_id',
  landed_costs: 'created_by_user_id',
} as const;
export type OwnedTable = keyof typeof CREATOR_COLUMN;

/** Whether this person sees every record of their company. */
export function seesAllRecords(user: { role: string; seesAll?: boolean } | null | undefined): boolean {
  return !user || user.role === 'admin' || user.seesAll === true;
}

const owner = new AsyncLocalStorage<number | null>();

/** Run a request as someone who sees only their own records (a user id), or everyone's (null). */
export function withOwnerScope<T>(userId: number | null, fn: () => Promise<T>): Promise<T> {
  return owner.run(userId, fn);
}

/**
 * The user whose records the current request may see, or null when it may see
 * all of them. Null outside a request too: scripts, the scheduler, the seed and
 * tests see everything, as the database does.
 */
export function ownerScope(): number | null {
  return owner.getStore() ?? null;
}

/**
 * Narrow a kysely query to the current person's own rows. `column` is the
 * creator column, qualified with the table's alias when the query joins
 * (`'i.created_by_user_id'`). Unchanged when the request sees all.
 */
export function ownedBy<Q>(qb: Q, column: string): Q {
  const scope = ownerScope();
  if (scope === null) return qb;
  return (qb as unknown as { where: (c: string, op: string, v: number) => Q }).where(column, '=', scope);
}

/** For a raw SQL fragment: the condition, or "1 = 1" when the request sees all. */
export function ownerCondition(column: string): { sql: string; params: number[] } {
  const scope = ownerScope();
  return scope === null ? { sql: '1 = 1', params: [] } : { sql: `${column} = ?`, params: [scope] };
}

/**
 * Refuse a record someone else created, as "not found" (404): the same answer
 * a record of another company gets, so a restricted person cannot tell that it
 * exists. `exceptions` are the cases where seeing it is part of the job, such
 * as an approver opening a document waiting for their decision.
 */
export function assertOwned(createdBy: number | string | null | undefined, opts: { what?: string; unless?: boolean } = {}): void {
  const scope = ownerScope();
  if (scope === null || opts.unless) return;
  if (createdBy == null || Number(createdBy) !== scope) {
    throw new ApiError(404, `That ${opts.what ?? 'record'} was not found.`, 'not_found');
  }
}

/** Whether the current request may see a record created by this user (no throw). */
export function canSee(createdBy: number | string | null | undefined): boolean {
  const scope = ownerScope();
  return scope === null || (createdBy != null && Number(createdBy) === scope);
}

// ── Company-wide screens ─────────────────────────────────────────────────────

/** Report types of /api/reports that a restricted user may open, because they are filtered to their own documents. */
export const OWN_REPORTS = new Set<string>([
  // Each of these reads only the person's own documents when the request is
  // restricted (lib/server/reports/own-filter.ts). A report not listed here is
  // company-wide and refused, so nothing leaks: the statements, ledgers,
  // ratios, cash and fund flow, inventory, banking, exchange and portal ones.
  //
  // Sales: their own invoices, credit notes and retainers.
  'sales-by-customer', 'sales-by-item', 'sales-by-salesperson', 'sales-summary', 'sales-by-supply',
  'customer-balances', 'receivable-details', 'time-to-get-paid', 'pending-sales-orders',
  // Ageing: for them read off their own open documents rather than the control
  // account's journal, which everyone's receipts and journals move (statements.ts).
  'ar-ageing', 'ap-ageing',
  // Purchases: their own bills, orders and vendor credits.
  'purchases-by-vendor', 'purchases-by-item', 'vendor-balances', 'payable-details',
  'purchase-order-details', 'vendor-credit-details', 'pending-purchase-orders',
  // Expenses: their own expense records; by category, the expense lines of the
  // entries they posted themselves.
  'expenses-by-category', 'expenses-by-customer', 'expenses-by-project', 'billable-expense-details',
  // Refunds they recorded; their own time; the projects they set up or work on.
  'refund-history', 'timesheet-details', 'project-summary',
]);

/**
 * API areas that add up everyone's work. A restricted user is refused them
 * (403 company_wide); the menu hides them. Matched against the path.
 *
 * Reviewed against every /api area (2026-11-30). Besides the statements,
 * ledgers, GST, banking and payroll, these are here because each lists or
 * totals everyone's documents at once and has no "own" view of its own:
 * payment batches and bulk payments (one batch pays many people's bills), the
 * duplicate-bill and exception registers (controls over everyone's bills),
 * scheduled report files (whole-company reports the scheduler made outside
 * any request), the stock reports and valuation, job work and ITC-04 (a GST
 * return), the payment-reminder queue, inbound bank statements, and the
 * settings backups (the whole book in one file).
 *
 * Deliberately NOT here, because a restricted person needs them to raise
 * their own documents: the masters (/api/masters, contacts, items, item
 * groups, price lists, HSN codes, tax rates, voucher types, cost centres,
 * reporting tags, custom fields), the chart of accounts (its balances are
 * left out for them: /api/accounts),
 * numbering and settings reads, the GSTIN/company lookup, print, clone,
 * share, email of their own documents (those check the document's creator),
 * and /api/audit/output (it records their own prints and exports in the
 * audit trail; refusing it would only lose those lines).
 */
const COMPANY_WIDE: RegExp[] = [
  /^\/api\/(gst|banking|bank-statement|cash-book|cash-forecast|payroll|audit|integration-check|odata|bi|tally|period-close|year-end|opening-balances|fixed-assets|budgets|budget-plans|consolidated|insights|analytics|doubtful-debts|overdue-interest|msme-tracker|tds-returns|tds-certificates|itc-reversals|composition|compliance-calendar|status-review|checklist|controls|balance-confirmations|recurring-journals|transaction-locks|fx|webhooks|integrations|api-keys|billing|privacy|workflows|bulk-update)(\/|$)/,
  /^\/api\/(payment-batches|payments\/bulk|duplicate-reviews|exceptions|report-schedules|report-files|job-work|reminders|inbound|inventory\/reports|settings\/backups)(\/|$)/,
  /^\/api\/reports\/(consolidated|custom|stock-reconciliation)(\/|$)/,
  /^\/api\/custom-reports(\/|$)/,
];

/** Paths inside a company-wide area that every signed-in person still uses. */
const ALWAYS_OPEN = new Set<string>([
  // The output guard records each print and export in the audit trail.
  '/api/audit/output',
]);

/**
 * Whether this request is for a company-wide screen. /api/reports is decided by
 * its report type: only OWN_REPORTS pass. The export of every module at once
 * (/api/export?module=all) is the whole book. A few shared lists turn
 * company-wide only when asked for figures: the cost centres' profit and
 * loss (from/to), and the
 * collections workbench of everyone's overdue invoices (without a contactId;
 * a customer page's follow-up notes stay open).
 */
export function isCompanyWide(path: string, search: URLSearchParams): boolean {
  if (ALWAYS_OPEN.has(path)) return false;
  if (COMPANY_WIDE.some((re) => re.test(path))) return true;
  if (path === '/api/reports') return !OWN_REPORTS.has(search.get('report') ?? '');
  if (path === '/api/export' && (search.get('module') ?? 'all') === 'all') return true;
  if (path === '/api/cost-centres' && (search.has('from') || search.has('to'))) return true;
  if (path === '/api/collections' && !search.has('contactId')) return true;
  return false;
}

export const COMPANY_WIDE_MESSAGE =
  'This adds up the whole company\'s records, so it opens only for an admin or someone an admin lets see all records (Settings → Users).';
