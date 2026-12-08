import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Statements with a column for each branch: the profit and loss over a period
// and the balance sheet on its last day, every branch side by side and the
// company's total at the end, account by account. The same figures as the
// statements filtered by branch, laid out together so a franchise or a
// company with several locations sees them at once. Nothing is eliminated:
// branches are the same legal entity, and what one owes another is already
// one book (the consolidated statements, across companies, are
// consolidated.ts).
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor } from '../db';
import type { Paise } from '../../types';
import { balanceSheet, profitAndLoss, type AccountBalance, type ReportBasis } from './statements';

export interface BranchColumnRow { code: string; name: string; type: string; by: Record<string, Paise>; total: Paise }
export interface BranchColumns {
  from: string; to: string; basis: ReportBasis;
  branches: { id: string; name: string }[];
  profitAndLoss: { income: BranchColumnRow[]; expense: BranchColumnRow[]; totalIncome: Record<string, Paise>; totalExpense: Record<string, Paise>; netProfit: Record<string, Paise> };
  balanceSheet: { assets: BranchColumnRow[]; liabilities: BranchColumnRow[]; equity: BranchColumnRow[]; totalAssets: Record<string, Paise>; totalLiabilities: Record<string, Paise>; totalEquity: Record<string, Paise> };
}

function merge(sets: { id: string; rows: AccountBalance[] }[]): BranchColumnRow[] {
  const by = new Map<string, BranchColumnRow>();
  for (const s of sets) {
    for (const r of s.rows) {
      const k = r.code || r.name;
      const row = by.get(k) ?? { code: r.code, name: r.name, type: r.type, by: {}, total: 0 };
      row.by[s.id] = (row.by[s.id] ?? 0) + r.balancePaise;
      row.total += r.balancePaise;
      by.set(k, row);
    }
  }
  return [...by.values()].filter((r) => r.total !== 0 || Object.values(r.by).some((v) => v !== 0)).sort((a, b) => (a.code || 'zzzz').localeCompare(b.code || 'zzzz'));
}

const totals = (rows: BranchColumnRow[], ids: string[]): Record<string, Paise> => {
  const out: Record<string, Paise> = { total: 0 };
  for (const id of ids) out[id] = rows.reduce((t, r) => t + (r.by[id] ?? 0), 0);
  out.total = rows.reduce((t, r) => t + r.total, 0);
  return out;
};

export async function statementsByBranch(ex: Executor, orgId: number, from: string, to: string, basis: ReportBasis = 'accrual'): Promise<BranchColumns> {
  const branches = await ex.selectFrom('branches').select(['id', 'name']).where('org_id', '=', orgId).where('is_active', '=', 1).orderBy('is_primary', 'desc').orderBy('name').execute();
  const ids = branches.map((b) => String(b.id));
  // Every branch's profit and loss and balance sheet at once, not the one round after the other:
  // on a busy year each statement takes a second or two (docs/performance.md).
  const [pls, bss] = await Promise.all([
    Promise.all(branches.map(async (b) => ({ id: String(b.id), pl: await profitAndLoss(ex, orgId, from, to, b.id, basis) }))),
    Promise.all(branches.map(async (b) => ({ id: String(b.id), bs: await balanceSheet(ex, orgId, to, b.id, basis) }))),
  ]);
  const income = merge(pls.map((x) => ({ id: x.id, rows: x.pl.incomeRows })));
  const expense = merge(pls.map((x) => ({ id: x.id, rows: x.pl.expenseRows })));
  const totalIncome = totals(income, ids);
  const totalExpense = totals(expense, ids);
  const netProfit: Record<string, Paise> = {};
  for (const k of Object.keys(totalIncome)) netProfit[k] = (totalIncome[k] ?? 0) - (totalExpense[k] ?? 0);
  const assets = merge(bss.map((x) => ({ id: x.id, rows: x.bs.assetRows })));
  const liabilities = merge(bss.map((x) => ({ id: x.id, rows: x.bs.liabilityRows })));
  const equity = merge(bss.map((x) => ({ id: x.id, rows: x.bs.equityRows })));
  return {
    from, to, basis, branches: branches.map((b) => ({ id: String(b.id), name: b.name })),
    profitAndLoss: { income, expense, totalIncome, totalExpense, netProfit },
    balanceSheet: { assets, liabilities, equity, totalAssets: totals(assets, ids), totalLiabilities: totals(liabilities, ids), totalEquity: totals(equity, ids) },
  };
}
