// ─────────────────────────────────────────────────────────────────────────────
// Which screens add up the whole company, for the browser and the server alike.
//
// The rule (lib/server/own-records.ts): an admin, or someone an admin ticked
// "Sees all records" on, sees everything; anyone else sees what they created.
// The screens that add up everyone's work are refused to them outright. The
// server refuses the API (403 company_wide), which is the control; this file
// is the same decision for the screens, so the menu does not offer what would
// be refused and a screen opened directly says why in plain words instead of
// showing an error. Kept free of server-only imports so both sides read it.
// ─────────────────────────────────────────────────────────────────────────────

/** The words a restricted person reads on a company-wide screen. */
export const COMPANY_WIDE_MESSAGE =
  'This adds up the whole company\'s records, so it opens only for an admin or someone an admin lets see all records (Settings → Users).';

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
 * Report screens (/reports/<slug>) built on the document lists rather than on
 * /api/reports: the lists already show a restricted person only their own
 * documents, so these screens are theirs too.
 */
export const OWN_LIST_REPORT_SCREENS = new Set<string>([
  'invoice-details', 'estimate-details', 'credit-note-details', 'sales-order-details', 'retainer-details',
  'bill-details', 'expense-details', 'payments-made', 'payments-received',
  'ar-ageing-details', 'ap-ageing-details', 'journal-report', 'day-book',
]);

/**
 * Screens whose API is company-wide (own-records.ts COMPANY_WIDE). A path
 * matches when it is the screen or a page under it.
 */
const COMPANY_WIDE_SCREENS: string[] = [
  '/banking', '/gst', '/payroll', '/tally', '/exceptions', '/checklist', '/analytics',
  '/accountant/bulk-update', '/accountant/foreign-currency', '/accountant/budgets', '/accountant/transaction-locking',
  '/accountant/recurring-journals', '/accountant/opening-balances', '/accountant/fixed-assets',
  '/accountant/balance-confirmations', '/accountant/cost-centres', '/accountant/period-close',
  '/accountant/audit-trail', '/accountant/integration-check', '/accountant/year-end',
  '/purchases/duplicate-bills', '/purchases/payment-batches', '/purchases/msme-tracker',
  '/sales/overdue-interest',
  '/accountant/leases', '/accountant/revenue-recognition', '/sales-tax', '/tax-returns',
  '/contracts', '/accountant/asset-maintenance', '/franchise', '/crm',
  '/accountant/fintrac', '/accountant/audit-review', '/sales/pad',
  '/settings/backups',
];

/** Whether a screen adds up the whole company (refused to someone who sees only their own records). */
export function isCompanyWideScreen(path: string): boolean {
  const p = path.split('?')[0].replace(/\/+$/, '') || '/';
  if (COMPANY_WIDE_SCREENS.some((s) => p === s || p.startsWith(`${s}/`))) return true;
  // A party's statement of account is its whole ledger, everyone's entries in it
  // (app/api/contacts/[id]/statement refuses it): one party's, or many at once.
  if (/^\/(sales\/customers|purchases\/vendors)\/[^/]+\/statement$/.test(p) || /^\/(sales\/customers|purchases\/vendors)\/statements$/.test(p)) return true;
  // The reports centre itself lists what each person may open; a report screen
  // is theirs only when it reads their own documents.
  const report = /^\/reports\/([^/]+)/.exec(p);
  if (report) return !OWN_REPORTS.has(report[1]) && !OWN_LIST_REPORT_SCREENS.has(report[1]);
  return false;
}
