import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// The financial statements in the US GAAP layout.
//
// A second, separate presentation of the same books. Schedule III
// (schedule-iii.ts) is the layout the Companies Act requires and is left
// exactly as it is; this one is for a reader who works to US GAAP — a foreign
// parent, an investor, a lender — and expects the statements a US company
// files:
//
//   * Balance sheet (ASC 210): classified, in order of liquidity — current
//     assets first, then long-lived assets; current liabilities first, then
//     long-term; stockholders' equity last. Schedule III runs the other way
//     (equity and non-current items first).
//   * Income statement (ASC 220/225), multi-step: revenue, cost of revenue,
//     gross profit, operating expenses, operating income, other income
//     (expense), income before income taxes, income tax, net income. Gains and
//     losses on disposing of long-lived assets sit inside operating income, as
//     ASC 360-10-45-5 requires once an operating subtotal is shown.
//   * Cash flows (ASC 230), indirect method: net income adjusted for non-cash
//     items and working-capital changes, then investing and financing. Bank
//     overdrafts are borrowings (financing), not cash, which is where US GAAP
//     differs from Ind AS 7.
//   * Changes in stockholders' equity (ASC 505).
//
// Every statement has the previous period beside it, as Schedule III does.
//
// The figures are the ordinary statements' (statements.ts); only the grouping
// and order change, so the net income here is the profit and loss's profit to
// the paisa and both balance sheets balance or neither does. Each account
// lands on a line by its type, subtype, code and — for interest, income tax
// and deferred tax, which the standard chart has no subtype for — its name.
// An account a CA has moved to another Schedule III line moves to the matching
// line here too; Schedule III's own figures are not touched by anything here.
//
// The cash flow statement is built from the change in each balance sheet line
// between the day before the period and its last day, so it adds up to the
// change in cash by construction: every line's movement lands in exactly one
// place, and the two non-cash items taken out of operating activities
// (depreciation, loss on disposal) are put back into investing.
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor } from '../db';
import type { Paise } from '../../types';
import { CODE } from '../ledger/chart-of-accounts';
import { balanceSheet, isDebitNormal, profitAndLoss, type AccountBalance, type ReportBasis } from './statements';
import { dayBefore } from './stock';
import { defaultLine as scheduleIIIDefault, overrides as scheduleIIIOverrides } from './schedule-iii';
import { LEASE_ACCOUNTS, leaseCashFlows, leaseCurrentPortion } from '../services/leases';

// ── Lines ────────────────────────────────────────────────────────────────────

type BsSection = 'current_assets' | 'noncurrent_assets' | 'current_liabilities' | 'noncurrent_liabilities' | 'equity';

export const GAAP_BS_LINES = {
  cash: { section: 'current_assets', label: 'Cash and cash equivalents' },
  short_term_investments: { section: 'current_assets', label: 'Short-term investments' },
  accounts_receivable: { section: 'current_assets', label: 'Accounts receivable, net of allowance for credit losses' },
  inventories: { section: 'current_assets', label: 'Inventories' },
  prepaid_other_current: { section: 'current_assets', label: 'Prepaid expenses and other current assets' },
  ppe_net: { section: 'noncurrent_assets', label: 'Property and equipment, net of accumulated depreciation' },
  construction_in_progress: { section: 'noncurrent_assets', label: 'Construction in progress' },
  intangible_assets: { section: 'noncurrent_assets', label: 'Intangible assets, net' },
  rou_assets: { section: 'noncurrent_assets', label: 'Right-of-use assets, net' },
  long_term_investments: { section: 'noncurrent_assets', label: 'Long-term investments' },
  deferred_tax_assets: { section: 'noncurrent_assets', label: 'Deferred tax assets' },
  other_noncurrent_assets: { section: 'noncurrent_assets', label: 'Other non-current assets' },
  accounts_payable: { section: 'current_liabilities', label: 'Accounts payable' },
  short_term_debt: { section: 'current_liabilities', label: 'Short-term borrowings' },
  accrued_liabilities: { section: 'current_liabilities', label: 'Accrued expenses and other current liabilities' },
  taxes_payable: { section: 'current_liabilities', label: 'Income and other taxes payable' },
  deferred_revenue: { section: 'current_liabilities', label: 'Deferred revenue' },
  lease_liabilities_current: { section: 'current_liabilities', label: 'Lease liabilities, current portion' },
  long_term_debt: { section: 'noncurrent_liabilities', label: 'Long-term debt' },
  lease_liabilities: { section: 'noncurrent_liabilities', label: 'Lease liabilities, non-current' },
  deferred_tax_liabilities: { section: 'noncurrent_liabilities', label: 'Deferred tax liabilities' },
  other_long_term_liabilities: { section: 'noncurrent_liabilities', label: 'Other long-term liabilities' },
  paid_in_capital: { section: 'equity', label: 'Common stock and additional paid-in capital' },
  retained_earnings: { section: 'equity', label: 'Retained earnings (accumulated deficit)' },
  accumulated_oci: { section: 'equity', label: 'Accumulated other comprehensive income' },
} as const satisfies Record<string, { section: BsSection; label: string }>;

type IsSection = 'revenue' | 'cost' | 'opex' | 'other' | 'tax';

/** `credit` lines add to income, `debit` lines take from it. */
export const GAAP_IS_LINES = {
  revenue: { section: 'revenue', nature: 'credit', label: 'Revenue, net' },
  cost_of_revenue: { section: 'cost', nature: 'debit', label: 'Cost of revenue' },
  employee_compensation: { section: 'opex', nature: 'debit', label: 'Employee compensation and benefits' },
  selling_marketing: { section: 'opex', nature: 'debit', label: 'Selling and marketing' },
  general_admin: { section: 'opex', nature: 'debit', label: 'General and administrative' },
  credit_losses: { section: 'opex', nature: 'debit', label: 'Provision for credit losses' },
  depreciation: { section: 'opex', nature: 'debit', label: 'Depreciation and amortization' },
  disposal_loss: { section: 'opex', nature: 'debit', label: 'Loss (gain) on disposal of assets' },
  interest_income: { section: 'other', nature: 'credit', label: 'Interest income' },
  interest_expense: { section: 'other', nature: 'debit', label: 'Interest expense' },
  fx_net: { section: 'other', nature: 'credit', label: 'Foreign exchange gain (loss), net' },
  other_income: { section: 'other', nature: 'credit', label: 'Other income (expense), net' },
  income_tax: { section: 'tax', nature: 'debit', label: 'Income tax expense' },
} as const satisfies Record<string, { section: IsSection; nature: 'debit' | 'credit'; label: string }>;

export type GaapBsLine = keyof typeof GAAP_BS_LINES;
export type GaapIsLine = keyof typeof GAAP_IS_LINES;

/**
 * Where an account the CA moved to another Schedule III line goes here: the
 * US GAAP line that covers the same thing.
 */
const FROM_SCHEDULE_III: Record<string, GaapBsLine | GaapIsLine> = {
  share_capital: 'paid_in_capital',
  reserves_surplus: 'retained_earnings',
  long_term_borrowings: 'long_term_debt',
  deferred_tax_liabilities: 'deferred_tax_liabilities',
  other_long_term_liabilities: 'other_long_term_liabilities',
  long_term_provisions: 'other_long_term_liabilities',
  short_term_borrowings: 'short_term_debt',
  trade_payables: 'accounts_payable',
  other_current_liabilities: 'accrued_liabilities',
  short_term_provisions: 'accrued_liabilities',
  ppe: 'ppe_net',
  intangible_assets: 'intangible_assets',
  cwip: 'construction_in_progress',
  non_current_investments: 'long_term_investments',
  deferred_tax_assets: 'deferred_tax_assets',
  long_term_loans_advances: 'other_noncurrent_assets',
  other_non_current_assets: 'other_noncurrent_assets',
  current_investments: 'short_term_investments',
  inventories: 'inventories',
  trade_receivables: 'accounts_receivable',
  cash_equivalents: 'cash',
  short_term_loans_advances: 'prepaid_other_current',
  other_current_assets: 'prepaid_other_current',
  revenue_from_operations: 'revenue',
  other_income: 'other_income',
  cost_of_materials: 'cost_of_revenue',
  purchases_stock_in_trade: 'cost_of_revenue',
  changes_in_inventories: 'cost_of_revenue',
  employee_benefits: 'employee_compensation',
  finance_costs: 'interest_expense',
  depreciation: 'depreciation',
  other_expenses: 'general_admin',
};

const has = (codes: readonly string[], code: string) => codes.includes(code);
const isInterest = (name: string) => /interest/i.test(name);
const isIncomeTax = (name: string) => /income[\s-]*tax|deferred[\s-]*tax/i.test(name) && !isInterest(name);
const isDeferredTax = (name: string) => /deferred[\s-]*tax/i.test(name);

/** Where an account goes on the US GAAP statements when nobody has said otherwise. */
export function defaultGaapLine(a: { code: string; name: string; type: AccountBalance['type']; subtype: string | null }): GaapBsLine | GaapIsLine {
  switch (a.type) {
    case 'asset':
      // The allowance is shown netted against the receivables it provides for.
      if (a.code === CODE.AR || a.code === CODE.DOUBTFUL_DEBTS_PROVISION || a.subtype === 'receivable') return 'accounts_receivable';
      if (a.subtype === 'bank' || a.subtype === 'cash') return 'cash';
      if (a.subtype === 'stock') return 'inventories';
      if (a.subtype === 'current_investment') return 'short_term_investments';
      // Accumulated depreciation is a fixed_asset account with a credit balance: "net".
      if (a.subtype === 'fixed_asset') return 'ppe_net';
      if (a.subtype === 'cwip') return 'construction_in_progress';
      if (a.subtype === 'intangible') return 'intangible_assets';
      // Leased assets (services/leases.ts), net of their depreciation and amortization.
      if (a.subtype === 'right_of_use') return 'rou_assets';
      if (a.subtype === 'investment') return 'long_term_investments';
      if (isDeferredTax(a.name)) return 'deferred_tax_assets';
      // Security deposits are recovered when the lease or connection ends, not within the year.
      if (a.subtype === 'deposit' || a.subtype === 'misc_expense') return 'other_noncurrent_assets';
      // Advances, input GST and TDS receivable, clearing and suspense accounts.
      return 'prepaid_other_current';
    case 'liability':
      if (a.code === CODE.AP || a.subtype === 'payable') return 'accounts_payable';
      // A bank overdraft is a borrowing under US GAAP, not negative cash.
      if (a.subtype === 'credit_card' || a.subtype === 'bank_od') return 'short_term_debt';
      if (a.subtype === 'loan') return 'long_term_debt';
      // The part due within twelve months is moved to current on the date (position, below).
      if (a.subtype === 'lease') return 'lease_liabilities';
      if (a.subtype === 'deferred_revenue') return 'deferred_revenue';
      if (isDeferredTax(a.name)) return 'deferred_tax_liabilities';
      if (a.subtype === 'tax' || a.code === CODE.INCOME_TAX_PROVISION) return 'taxes_payable';
      if (a.code === CODE.UNEARNED) return 'deferred_revenue';
      if (a.subtype === 'deposit') return 'other_long_term_liabilities';
      // Provisions, payroll payables, goods received not billed.
      return 'accrued_liabilities';
    case 'equity':
      // Drawings are shown as a reduction of the capital they come out of.
      return a.code === CODE.CAPITAL || a.subtype === 'drawings' ? 'paid_in_capital' : 'retained_earnings';
    case 'income':
      // A purchase discount reduces what the goods cost (ASC 330), not revenue.
      if (a.code === CODE.DISCOUNT_RECEIVED) return 'cost_of_revenue';
      if (a.code === CODE.PROFIT_ON_ASSET_SALE) return 'disposal_loss';
      if (a.code === CODE.FX_GAIN) return 'fx_net';
      if (isInterest(a.name)) return 'interest_income';
      if (a.code === CODE.OTHER_INCOME) return 'other_income';
      // Sales, services, shipping charged, less discounts allowed (contra-revenue).
      return 'revenue';
    case 'expense':
      if (has([CODE.COGS, CODE.PURCHASES, CODE.FREIGHT], a.code)) return 'cost_of_revenue';
      if (has([CODE.SALARIES, CODE.EMPLOYER_CONTRIBUTIONS, CODE.STAFF_REIMBURSEMENTS, CODE.GRATUITY], a.code)) return 'employee_compensation';
      if (has([CODE.MARKETING, CODE.COMMISSION], a.code)) return 'selling_marketing';
      if (has([CODE.WRITE_OFF, CODE.DOUBTFUL_DEBTS_EXPENSE], a.code)) return 'credit_losses';
      if (a.code === CODE.DEPRECIATION || a.subtype === 'depreciation') return 'depreciation';
      if (a.code === CODE.LOSS_ON_ASSET_SALE) return 'disposal_loss';
      if (a.code === CODE.FX_LOSS) return 'fx_net';
      if (isIncomeTax(a.name)) return 'income_tax';
      // Interest and fees on late TDS, TCS and GST, and interest on borrowings.
      if (a.code === CODE.TAX_INTEREST || isInterest(a.name)) return 'interest_expense';
      return 'general_admin';
  }
}

/**
 * The line for an account: the CA's Schedule III placement when they changed
 * it (translated), otherwise the default above. A placement that only repeats
 * Schedule III's own default says nothing about US GAAP, so it is not used —
 * otherwise every tax payable a CA confirmed would collapse into "accrued".
 */
export function gaapLineOf(row: AccountBalance, over: Map<string, string>): GaapBsLine | GaapIsLine {
  const o = over.get(row.accountId);
  if (o && o !== scheduleIIIDefault(row) && FROM_SCHEDULE_III[o]) {
    const mapped = FROM_SCHEDULE_III[o];
    // Only to a line on the same statement: an income account cannot become a balance.
    const bs = row.type === 'asset' || row.type === 'liability' || row.type === 'equity';
    if (bs === (mapped in GAAP_BS_LINES)) return mapped;
  }
  return defaultGaapLine(row);
}

// ── Shapes ───────────────────────────────────────────────────────────────────

export interface GaapAccount {
  accountId: string;
  /** Empty for a figure worked out rather than posted (closing stock, earnings). */
  code: string;
  name: string;
  currentPaise: Paise;
  previousPaise: Paise;
}

export interface GaapLine {
  key: string;
  section: string;
  label: string;
  currentPaise: Paise;
  previousPaise: Paise;
  accounts: GaapAccount[];
}

type Pair = [Paise, Paise];

const sameDayLastYear = (d: string) => `${Number(d.slice(0, 4)) - 1}${d.slice(4)}`;

/** One account's figure in the direction the line reads (debit lines: debits positive). */
const signed = (r: AccountBalance, lineDebit: boolean): Paise =>
  isDebitNormal(r.type) === lineDebit ? r.balancePaise : -r.balancePaise;

function addAccount(line: GaapLine, which: 'currentPaise' | 'previousPaise', a: { accountId: string; code: string; name: string }, amount: Paise) {
  line[which] += amount;
  let acc = line.accounts.find((x) => x.accountId === a.accountId);
  if (!acc) {
    acc = { accountId: a.accountId, code: a.code, name: a.name, currentPaise: 0, previousPaise: 0 };
    line.accounts.push(acc);
  }
  acc[which] += amount;
}

// ── Balance sheet ────────────────────────────────────────────────────────────

interface Position {
  asOf: string;
  fyStart: string;
  lines: Map<GaapBsLine, GaapLine>;
  balanced: boolean;
}

/** The balance sheet on one date, on the US GAAP lines. */
async function position(
  ex: Executor, orgId: number, asOf: string, branchId: number | undefined, basis: ReportBasis, over: Map<string, string>,
): Promise<Position> {
  const bs = await balanceSheet(ex, orgId, asOf, branchId, basis);
  const lines = new Map<GaapBsLine, GaapLine>();
  for (const key of Object.keys(GAAP_BS_LINES) as GaapBsLine[]) {
    lines.set(key, { key, section: GAAP_BS_LINES[key].section, label: GAAP_BS_LINES[key].label, currentPaise: 0, previousPaise: 0, accounts: [] });
  }
  for (const r of [...bs.assetRows, ...bs.liabilityRows, ...bs.equityRows]) {
    const key = gaapLineOf(r, over) as GaapBsLine;
    const line = lines.get(key);
    if (!line) continue;
    const debitLine = line.section.endsWith('assets');
    addAccount(line, 'currentPaise', r, signed(r, debitLine));
  }
  // Lease liabilities paid off within twelve months of the date are current
  // (ASC 842-20-45-1); the lease schedules say how much that is.
  const leases = lines.get('lease_liabilities')!;
  if (leases.currentPaise) {
    const due = Math.min(await leaseCurrentPortion(ex, orgId, asOf, branchId), leases.currentPaise);
    if (due) {
      addAccount(lines.get('lease_liabilities_current')!, 'currentPaise', { accountId: 'lease-current', code: LEASE_ACCOUNTS.liability.code, name: 'Lease payments due within twelve months, less interest' }, due);
      addAccount(leases, 'currentPaise', { accountId: 'lease-current-less', code: LEASE_ACCOUNTS.liability.code, name: 'Less: current portion' }, -due);
    }
  }
  // Earnings are not posted to any account (statements.ts works them out), so
  // they are shown as their own rows under retained earnings.
  const re = lines.get('retained_earnings')!;
  addAccount(re, 'currentPaise', { accountId: 'prior-years-earnings', code: '', name: 'Earnings of earlier years' }, bs.priorYearsEarnings);
  addAccount(re, 'currentPaise', { accountId: 'current-year-earnings', code: '', name: 'Net income of the current financial year' }, bs.currentPeriodEarnings);
  return { asOf, fyStart: bs.fyStart, lines, balanced: bs.balanced };
}

const lineAt = (p: Position, k: GaapBsLine) => p.lines.get(k)!.currentPaise;

/**
 * What equity holds from opening balances (Opening Balance Equity and the
 * opening stock): entered once when a book is taken on, not earned or paid.
 * The cash flow and equity statements show its movement on a line of its own
 * rather than calling it a distribution.
 */
const openingBalancesAt = (p: Position) => p.lines.get('retained_earnings')!.accounts
  .filter((a) => a.code === CODE.OPENING_BALANCE_EQUITY || a.accountId === 'opening-stock')
  .reduce((t, a) => t + a.currentPaise, 0);

/** Two positions side by side: this date's in currentPaise, the other's in previousPaise. */
function pairLines(now: Position, before: Position): GaapLine[] {
  return (Object.keys(GAAP_BS_LINES) as GaapBsLine[]).map((k) => {
    const a = now.lines.get(k)!;
    const b = before.lines.get(k)!;
    const accounts: GaapAccount[] = a.accounts.map((x) => ({ ...x, previousPaise: 0 }));
    for (const y of b.accounts) {
      const hit = accounts.find((x) => x.accountId === y.accountId);
      if (hit) hit.previousPaise = y.currentPaise;
      else accounts.push({ ...y, currentPaise: 0, previousPaise: y.currentPaise });
    }
    return { ...a, previousPaise: b.currentPaise, accounts };
  });
}

export interface GaapBalanceSheet {
  asOf: string;
  previousAsOf: string;
  fyStart: string;
  lines: GaapLine[];
  totals: {
    currentAssets: Pair;
    totalAssets: Pair;
    currentLiabilities: Pair;
    totalLiabilities: Pair;
    equity: Pair;
    liabilitiesAndEquity: Pair;
  };
  /** Current assets over current liabilities; null where there are none. */
  currentRatio: [number | null, number | null];
  balanced: boolean;
}

function bsTotals(lines: GaapLine[]): GaapBalanceSheet['totals'] {
  const sum = (sections: BsSection[]): Pair => {
    const ls = lines.filter((l) => sections.includes(l.section as BsSection));
    return [ls.reduce((t, l) => t + l.currentPaise, 0), ls.reduce((t, l) => t + l.previousPaise, 0)];
  };
  const currentLiabilities = sum(['current_liabilities']);
  const totalLiabilities = sum(['current_liabilities', 'noncurrent_liabilities']);
  const equity = sum(['equity']);
  return {
    currentAssets: sum(['current_assets']),
    totalAssets: sum(['current_assets', 'noncurrent_assets']),
    currentLiabilities,
    totalLiabilities,
    equity,
    liabilitiesAndEquity: [totalLiabilities[0] + equity[0], totalLiabilities[1] + equity[1]],
  };
}

export async function usGaapBalanceSheet(
  ex: Executor, orgId: number, asOf: string, branchId?: number, basis: ReportBasis = 'accrual',
): Promise<GaapBalanceSheet> {
  const previousAsOf = sameDayLastYear(asOf);
  const over = await scheduleIIIOverrides(ex, orgId);
  const [now, before] = await Promise.all([
    position(ex, orgId, asOf, branchId, basis, over),
    position(ex, orgId, previousAsOf, branchId, basis, over),
  ]);
  const lines = pairLines(now, before);
  const totals = bsTotals(lines);
  const ratio = (a: Paise, l: Paise) => (l > 0 ? Math.round((a / l) * 100) / 100 : null);
  return {
    asOf,
    previousAsOf,
    fyStart: now.fyStart,
    lines,
    totals,
    currentRatio: [ratio(totals.currentAssets[0], totals.currentLiabilities[0]), ratio(totals.currentAssets[1], totals.currentLiabilities[1])],
    balanced: now.balanced && before.balanced
      && totals.totalAssets[0] === totals.liabilitiesAndEquity[0] && totals.totalAssets[1] === totals.liabilitiesAndEquity[1],
  };
}

// ── Income statement ─────────────────────────────────────────────────────────

interface Performance {
  lines: Map<GaapIsLine, GaapLine>;
  /** The ordinary profit and loss's net profit, to prove the two agree. */
  netProfit: Paise;
}

async function performance(
  ex: Executor, orgId: number, from: string, to: string, branchId: number | undefined, basis: ReportBasis, over: Map<string, string>,
): Promise<Performance> {
  const pl = await profitAndLoss(ex, orgId, from, to, branchId, basis);
  const lines = new Map<GaapIsLine, GaapLine>();
  for (const key of Object.keys(GAAP_IS_LINES) as GaapIsLine[]) {
    lines.set(key, { key, section: GAAP_IS_LINES[key].section, label: GAAP_IS_LINES[key].label, currentPaise: 0, previousPaise: 0, accounts: [] });
  }
  for (const r of [...pl.incomeRows, ...pl.expenseRows]) {
    const key = gaapLineOf(r, over) as GaapIsLine;
    const line = lines.get(key);
    if (!line) continue;
    addAccount(line, 'currentPaise', r, signed(r, GAAP_IS_LINES[key].nature === 'debit'));
  }
  // Purchases are expensed when billed; the stock on hand at each end turns
  // them into what the goods sold actually cost.
  const cost = lines.get('cost_of_revenue')!;
  if (pl.openingStockPaise !== 0 || pl.closingStockPaise !== 0) {
    addAccount(cost, 'currentPaise', { accountId: 'opening-stock', code: '', name: 'Opening inventory' }, pl.openingStockPaise);
    addAccount(cost, 'currentPaise', { accountId: 'closing-stock', code: '', name: 'Less: closing inventory' }, -pl.closingStockPaise);
  }
  return { lines, netProfit: pl.netProfit };
}

/** The pieces of the multi-step statement, from its lines. */
function steps(get: (k: GaapIsLine) => Paise) {
  const sectionTotal = (s: IsSection) => (Object.keys(GAAP_IS_LINES) as GaapIsLine[])
    .filter((k) => GAAP_IS_LINES[k].section === s)
    .reduce((t, k) => t + (GAAP_IS_LINES[k].nature === 'credit' ? get(k) : -get(k)), 0);
  const revenue = get('revenue');
  const costOfRevenue = get('cost_of_revenue');
  const grossProfit = revenue - costOfRevenue;
  const operatingExpenses = -sectionTotal('opex');
  const operatingIncome = grossProfit - operatingExpenses;
  const otherIncomeExpense = sectionTotal('other');
  const incomeBeforeTax = operatingIncome + otherIncomeExpense;
  const incomeTax = get('income_tax');
  return { revenue, costOfRevenue, grossProfit, operatingExpenses, operatingIncome, otherIncomeExpense, incomeBeforeTax, incomeTax, netIncome: incomeBeforeTax - incomeTax };
}

export interface GaapIncomeStatement {
  from: string;
  to: string;
  previous: { from: string; to: string };
  /**
   * Every line in its own direction (revenue and costs both positive), except
   * the "other income (expense)" lines, which are given as their effect on
   * income: interest expense negative.
   */
  lines: GaapLine[];
  totals: {
    revenue: Pair;
    costOfRevenue: Pair;
    grossProfit: Pair;
    operatingExpenses: Pair;
    operatingIncome: Pair;
    otherIncomeExpense: Pair;
    incomeBeforeTax: Pair;
    incomeTax: Pair;
    netIncome: Pair;
  };
  /** Gross and net margin, per cent of revenue; null without revenue. */
  margins: { gross: [number | null, number | null]; net: [number | null, number | null] };
  /** Net income equals the ordinary profit and loss's profit in both periods. */
  ties: boolean;
  /** True when no income tax expense is posted in either period (the signatory adds it). */
  noTaxPosted: boolean;
}

export async function usGaapIncomeStatement(
  ex: Executor, orgId: number, from: string, to: string, branchId?: number, basis: ReportBasis = 'accrual',
): Promise<GaapIncomeStatement> {
  const previous = { from: sameDayLastYear(from), to: sameDayLastYear(to) };
  const over = await scheduleIIIOverrides(ex, orgId);
  const [now, before] = await Promise.all([
    performance(ex, orgId, from, to, branchId, basis, over),
    performance(ex, orgId, previous.from, previous.to, branchId, basis, over),
  ]);
  const a = steps((k) => now.lines.get(k)!.currentPaise);
  const b = steps((k) => before.lines.get(k)!.currentPaise);

  const lines = (Object.keys(GAAP_IS_LINES) as GaapIsLine[]).map((k) => {
    const x = now.lines.get(k)!;
    const y = before.lines.get(k)!;
    const accounts: GaapAccount[] = x.accounts.map((acc) => ({ ...acc, previousPaise: 0 }));
    for (const acc of y.accounts) {
      const hit = accounts.find((z) => z.accountId === acc.accountId);
      if (hit) hit.previousPaise = acc.currentPaise;
      else accounts.push({ ...acc, currentPaise: 0, previousPaise: acc.currentPaise });
    }
    const line: GaapLine = { ...x, previousPaise: y.currentPaise, accounts };
    // In "other income (expense)", an expense reads as a deduction.
    if (GAAP_IS_LINES[k].section === 'other' && GAAP_IS_LINES[k].nature === 'debit') {
      line.currentPaise = -line.currentPaise;
      line.previousPaise = -line.previousPaise;
      for (const acc of line.accounts) { acc.currentPaise = -acc.currentPaise; acc.previousPaise = -acc.previousPaise; }
    }
    return line;
  });

  const pair = (k: keyof ReturnType<typeof steps>): Pair => [a[k], b[k]];
  const pct = (n: Paise, d: Paise) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);
  return {
    from, to, previous,
    lines,
    totals: {
      revenue: pair('revenue'),
      costOfRevenue: pair('costOfRevenue'),
      grossProfit: pair('grossProfit'),
      operatingExpenses: pair('operatingExpenses'),
      operatingIncome: pair('operatingIncome'),
      otherIncomeExpense: pair('otherIncomeExpense'),
      incomeBeforeTax: pair('incomeBeforeTax'),
      incomeTax: pair('incomeTax'),
      netIncome: pair('netIncome'),
    },
    margins: {
      gross: [pct(a.grossProfit, a.revenue), pct(b.grossProfit, b.revenue)],
      net: [pct(a.netIncome, a.revenue), pct(b.netIncome, b.revenue)],
    },
    ties: a.netIncome === now.netProfit && b.netIncome === before.netProfit,
    noTaxPosted: a.incomeTax === 0 && b.incomeTax === 0,
  };
}

// ── Cash flows (indirect method) ─────────────────────────────────────────────

export interface GaapCashFlowLine {
  key: string;
  label: string;
  currentPaise: Paise;
  previousPaise: Paise;
  /** An indented working-capital line under "Changes in operating assets and liabilities". */
  change?: boolean;
}

export interface GaapCashFlows {
  from: string;
  to: string;
  previous: { from: string; to: string };
  operating: GaapCashFlowLine[];
  investing: GaapCashFlowLine[];
  financing: GaapCashFlowLine[];
  totals: {
    operating: Pair;
    investing: Pair;
    financing: Pair;
    netChange: Pair;
    cashAtBeginning: Pair;
    cashAtEnd: Pair;
  };
  /** The net change equals the change in the balance sheet's cash, both periods. */
  ties: boolean;
}

interface FlowPeriod {
  operating: { key: string; label: string; v: Paise; change?: boolean }[];
  investing: { key: string; label: string; v: Paise }[];
  financing: { key: string; label: string; v: Paise }[];
  cashAtBeginning: Paise;
  cashAtEnd: Paise;
}

async function flowsFor(
  ex: Executor, orgId: number, from: string, to: string, branchId: number | undefined, basis: ReportBasis, over: Map<string, string>,
): Promise<FlowPeriod> {
  const [open, close, perf] = await Promise.all([
    position(ex, orgId, dayBefore(from), branchId, basis, over),
    position(ex, orgId, to, branchId, basis, over),
    performance(ex, orgId, from, to, branchId, basis, over),
  ]);
  const d = (k: GaapBsLine) => lineAt(close, k) - lineAt(open, k);
  const is = (k: GaapIsLine) => perf.lines.get(k)!.currentPaise;
  const netIncome = steps(is).netIncome;
  const depreciation = is('depreciation');
  const disposal = is('disposal_loss');
  const creditLosses = is('credit_losses');
  // Leases (services/leases.ts). A new lease moves no cash: its right-of-use
  // asset and liability are left out. Finance-lease principal is financing;
  // an operating lease's payments stay in operating activities, as its
  // amortization added back and the change in its liability.
  const lease = await leaseCashFlows(ex, orgId, from, to, branchId);
  const rouDepreciation = perf.lines.get('depreciation')!.accounts
    .filter((a) => a.code === LEASE_ACCOUNTS.depreciation.code).reduce((t, a) => t + a.currentPaise, 0);
  const leaseLiabilityChange = d('lease_liabilities') + d('lease_liabilities_current');
  const operatingLeaseAmortization = lease.newLeasesPaise - d('rou_assets') - rouDepreciation;
  const operatingLeaseLiabilities = leaseLiabilityChange - lease.newLeasesPaise - lease.financePrincipalPaise;

  return {
    operating: [
      { key: 'net_income', label: 'Net income', v: netIncome },
      { key: 'depreciation', label: 'Depreciation and amortization', v: depreciation },
      { key: 'credit_losses', label: 'Provision for credit losses', v: creditLosses },
      { key: 'disposal_loss', label: 'Loss (gain) on disposal of assets', v: disposal },
      { key: 'operating_lease_amortization', label: 'Amortization of operating lease right-of-use assets', v: operatingLeaseAmortization },
      // Receivables before the credit losses charged against them, which are added back above.
      { key: 'accounts_receivable', label: 'Accounts receivable', v: -d('accounts_receivable') - creditLosses, change: true },
      { key: 'inventories', label: 'Inventories', v: -d('inventories'), change: true },
      { key: 'prepaid_other_current', label: 'Prepaid expenses and other current assets', v: -d('prepaid_other_current'), change: true },
      { key: 'deferred_tax_assets', label: 'Deferred tax assets', v: -d('deferred_tax_assets'), change: true },
      { key: 'accounts_payable', label: 'Accounts payable', v: d('accounts_payable'), change: true },
      { key: 'accrued_liabilities', label: 'Accrued expenses and other current liabilities', v: d('accrued_liabilities'), change: true },
      { key: 'taxes_payable', label: 'Income and other taxes payable', v: d('taxes_payable'), change: true },
      { key: 'deferred_revenue', label: 'Deferred revenue', v: d('deferred_revenue'), change: true },
      { key: 'deferred_tax_liabilities', label: 'Deferred tax liabilities', v: d('deferred_tax_liabilities'), change: true },
      { key: 'other_long_term_liabilities', label: 'Other long-term liabilities', v: d('other_long_term_liabilities'), change: true },
      { key: 'operating_lease_liabilities', label: 'Operating lease liabilities', v: operatingLeaseLiabilities, change: true },
    ],
    investing: [
      // The change in the net carrying amount, with this period's depreciation
      // and the loss on what was sold put back: what was spent less what came in.
      {
        key: 'capex',
        label: 'Purchases of property, equipment and intangible assets, net of disposal proceeds',
        // Depreciation of right-of-use assets is not property and equipment's: it is taken out with the leases.
        v: -(d('ppe_net') + d('construction_in_progress') + d('intangible_assets')) - (depreciation - rouDepreciation) - disposal,
      },
      { key: 'investments', label: 'Purchases of investments, net of sales and maturities', v: -(d('short_term_investments') + d('long_term_investments')) },
      { key: 'other_noncurrent_assets', label: 'Deposits and other non-current assets', v: -d('other_noncurrent_assets') },
    ],
    financing: [
      { key: 'short_term_debt', label: 'Net change in short-term borrowings', v: d('short_term_debt') },
      { key: 'long_term_debt', label: 'Proceeds from (repayment of) long-term debt, net', v: d('long_term_debt') },
      { key: 'finance_lease_principal', label: 'Principal payments on finance lease liabilities', v: lease.financePrincipalPaise },
      { key: 'paid_in_capital', label: 'Capital contributed (withdrawn), net', v: d('paid_in_capital') },
      // Balances taken on when the book was opened: no money moved, but the
      // accounts they were entered against (a bank, say) did.
      { key: 'opening_balances', label: 'Opening balances entered in the period', v: openingBalancesAt(close) - openingBalancesAt(open) },
      // Retained earnings moved by anything else than this period's income: dividends, distributions.
      {
        key: 'other_equity',
        label: 'Dividends, distributions and other changes in equity',
        v: d('retained_earnings') - netIncome - (openingBalancesAt(close) - openingBalancesAt(open)) + d('accumulated_oci'),
      },
    ],
    cashAtBeginning: lineAt(open, 'cash'),
    cashAtEnd: lineAt(close, 'cash'),
  };
}

export async function usGaapCashFlows(
  ex: Executor, orgId: number, from: string, to: string, branchId?: number, basis: ReportBasis = 'accrual',
): Promise<GaapCashFlows> {
  const previous = { from: sameDayLastYear(from), to: sameDayLastYear(to) };
  const over = await scheduleIIIOverrides(ex, orgId);
  const [a, b] = await Promise.all([
    flowsFor(ex, orgId, from, to, branchId, basis, over),
    flowsFor(ex, orgId, previous.from, previous.to, branchId, basis, over),
  ]);
  const zip = <T extends { key: string; label: string; v: Paise; change?: boolean }>(xs: T[], ys: T[]): GaapCashFlowLine[] =>
    // `|| 0` turns a negated nothing (-0) into 0, so it never prints as "-0.00".
    xs.map((x, i) => ({ key: x.key, label: x.label, currentPaise: x.v || 0, previousPaise: ys[i].v || 0, ...(x.change ? { change: true } : {}) }));
  const sum = (xs: { v: Paise }[]) => xs.reduce((t, x) => t + x.v, 0);
  const operating: Pair = [sum(a.operating), sum(b.operating)];
  const investing: Pair = [sum(a.investing), sum(b.investing)];
  const financing: Pair = [sum(a.financing), sum(b.financing)];
  const netChange: Pair = [operating[0] + investing[0] + financing[0], operating[1] + investing[1] + financing[1]];
  return {
    from, to, previous,
    operating: zip(a.operating, b.operating),
    investing: zip(a.investing, b.investing),
    financing: zip(a.financing, b.financing),
    totals: {
      operating, investing, financing, netChange,
      cashAtBeginning: [a.cashAtBeginning, b.cashAtBeginning],
      cashAtEnd: [a.cashAtEnd, b.cashAtEnd],
    },
    ties: netChange[0] === a.cashAtEnd - a.cashAtBeginning && netChange[1] === b.cashAtEnd - b.cashAtBeginning,
  };
}

// ── Changes in stockholders' equity ──────────────────────────────────────────

/** Paid-in capital, retained earnings, accumulated OCI, total. */
type EquityRow = [Paise, Paise, Paise, Paise];

export interface GaapEquityPeriod {
  from: string;
  to: string;
  /** The day before `from`: the opening balances are as at its end. */
  openingAsOf: string;
  opening: EquityRow;
  rows: { key: string; label: string; amounts: EquityRow }[];
  closing: EquityRow;
  /** Opening plus the movements equals the closing balance sheet, in every column. */
  ties: boolean;
}

export interface GaapEquityStatement {
  columns: string[];
  previous: GaapEquityPeriod;
  current: GaapEquityPeriod;
}

async function equityFor(
  ex: Executor, orgId: number, from: string, to: string, branchId: number | undefined, basis: ReportBasis, over: Map<string, string>,
): Promise<GaapEquityPeriod> {
  const openingAsOf = dayBefore(from);
  const [open, close, perf] = await Promise.all([
    position(ex, orgId, openingAsOf, branchId, basis, over),
    position(ex, orgId, to, branchId, basis, over),
    performance(ex, orgId, from, to, branchId, basis, over),
  ]);
  const row = (p: Position): EquityRow => {
    const c = lineAt(p, 'paid_in_capital');
    const r = lineAt(p, 'retained_earnings');
    const o = lineAt(p, 'accumulated_oci');
    return [c, r, o, c + r + o];
  };
  const opening = row(open);
  const closing = row(close);
  const netIncome = steps((k) => perf.lines.get(k)!.currentPaise).netIncome;
  const capital = closing[0] - opening[0];
  const openingBalances = openingBalancesAt(close) - openingBalancesAt(open);
  const otherRetained = closing[1] - opening[1] - netIncome - openingBalances;
  const oci = closing[2] - opening[2];
  const rows: GaapEquityPeriod['rows'] = [
    { key: 'net_income', label: 'Net income', amounts: [0, netIncome, 0, netIncome] },
    { key: 'capital', label: 'Capital contributed (withdrawn), net', amounts: [capital, 0, 0, capital] },
    { key: 'opening_balances', label: 'Opening balances entered in the period', amounts: [0, openingBalances, 0, openingBalances] },
    { key: 'other_retained', label: 'Dividends, distributions and other adjustments', amounts: [0, otherRetained, 0, otherRetained] },
    { key: 'oci', label: 'Other comprehensive income', amounts: [0, 0, oci, oci] },
  ];
  const ties = [0, 1, 2, 3].every((i) => opening[i] + rows.reduce((t, r) => t + r.amounts[i], 0) === closing[i]);
  return { from, to, openingAsOf, opening, rows, closing, ties };
}

export async function usGaapEquity(
  ex: Executor, orgId: number, from: string, to: string, branchId?: number, basis: ReportBasis = 'accrual',
): Promise<GaapEquityStatement> {
  const over = await scheduleIIIOverrides(ex, orgId);
  const [current, previous] = await Promise.all([
    equityFor(ex, orgId, from, to, branchId, basis, over),
    equityFor(ex, orgId, sameDayLastYear(from), sameDayLastYear(to), branchId, basis, over),
  ]);
  return {
    columns: ['Common stock and paid-in capital', 'Retained earnings', 'Accumulated other comprehensive income', "Total stockholders' equity"],
    previous,
    current,
  };
}
