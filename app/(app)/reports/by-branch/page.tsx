'use client';

// The profit and loss and the balance sheet with a column for each branch and
// the company's total (lib/server/reports/by-branch.ts).

import { useState } from 'react';
import { BasisSelect, downloadCsv, ReportShell, ReportTable, useReportRange, type ReportBasis } from '@/components/shared/report-shell';
import { AsyncPage } from '@/components/shared/async-state';
import { Money } from '@/components/shared/money';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { toRupees } from '@/lib/money';

type Row = { code: string; name: string; type: string; by: Record<string, number>; total: number };
interface Report {
  from: string; to: string; branches: { id: string; name: string }[];
  profitAndLoss: { income: Row[]; expense: Row[]; totalIncome: Record<string, number>; totalExpense: Record<string, number>; netProfit: Record<string, number> };
  balanceSheet: { assets: Row[]; liabilities: Row[]; equity: Row[]; totalAssets: Record<string, number>; totalLiabilities: Record<string, number>; totalEquity: Record<string, number> };
}

export default function ByBranchPage() {
  const [range, setRange] = useReportRange();
  const [basis, setBasis] = useState<ReportBasis>('accrual');
  const state = useApi<Report>(() => api.get('/api/reports', { report: 'by-branch', from: range.from, to: range.to, basis }), [range.from, range.to, basis]);
  const cols = (d: Report) => [...d.branches.map((b) => b.id), 'total'];
  const section = (d: Report, title: string, rows: Row[], totalLabel: string, totals: Record<string, number>) => (
    <>
      <tr className="bg-muted/30 font-semibold"><td className="px-3 py-1.5" colSpan={d.branches.length + 2}>{title}</td></tr>
      {rows.map((r) => <tr key={`${title}-${r.code}`}><td className="px-3 py-1.5">{r.name}</td>{cols(d).map((c) => <td key={c} className="px-3 py-1.5 text-right tabular"><Money value={c === 'total' ? r.total : r.by[c] ?? 0} /></td>)}</tr>)}
      <tr className="font-semibold"><td className="px-3 py-1.5">{totalLabel}</td>{cols(d).map((c) => <td key={c} className="px-3 py-1.5 text-right tabular"><Money value={totals[c] ?? 0} /></td>)}</tr>
    </>
  );
  return (
    <ReportShell
      title="Statements by Branch"
      description="The profit and loss over the period and the balance sheet on its last day, one column for each branch and the company's total. Branches are one legal entity, so nothing is eliminated between them."
      range={range}
      onRangeChange={setRange}
      extraActions={<BasisSelect value={basis} onChange={setBasis} />}
      onExport={() => {
        const d = state.data;
        if (!d) return;
        const head = ['', ...d.branches.map((b) => b.name), 'Total'];
        const line = (r: Row) => [`${r.code} ${r.name}`, ...cols(d).map((c) => toRupees(c === 'total' ? r.total : r.by[c] ?? 0))];
        const tot = (label: string, t: Record<string, number>) => [label, ...cols(d).map((c) => toRupees(t[c] ?? 0))];
        downloadCsv(`by-branch-${d.from}-${d.to}.csv`, [head, ['PROFIT AND LOSS'], ...d.profitAndLoss.income.map(line), tot('Total income', d.profitAndLoss.totalIncome), ...d.profitAndLoss.expense.map(line), tot('Total expense', d.profitAndLoss.totalExpense), tot('Net profit', d.profitAndLoss.netProfit),
          ['BALANCE SHEET'], ...d.balanceSheet.assets.map(line), tot('Total assets', d.balanceSheet.totalAssets), ...d.balanceSheet.liabilities.map(line), tot('Total liabilities', d.balanceSheet.totalLiabilities), ...d.balanceSheet.equity.map(line), tot('Total equity', d.balanceSheet.totalEquity)]);
      }}
    >
      <AsyncPage state={state}>
        {(d) => (
          <ReportTable>
            <thead><tr><th className="px-3 py-2 text-left"></th>{d.branches.map((b) => <th key={b.id} className="px-3 py-2 text-right">{b.name}</th>)}<th className="px-3 py-2 text-right">Total</th></tr></thead>
            <tbody data-slot="by-branch">
              <tr className="bg-muted/60 font-semibold uppercase text-[11px]"><td className="px-3 py-1.5" colSpan={d.branches.length + 2}>Profit and loss, {d.from} to {d.to}</td></tr>
              {section(d, 'Income', d.profitAndLoss.income, 'Total income', d.profitAndLoss.totalIncome)}
              {section(d, 'Expenses', d.profitAndLoss.expense, 'Total expenses', d.profitAndLoss.totalExpense)}
              <tr className="border-t-2 font-semibold"><td className="px-3 py-1.5">Net profit</td>{cols(d).map((c) => <td key={c} className="px-3 py-1.5 text-right tabular"><Money value={d.profitAndLoss.netProfit[c] ?? 0} /></td>)}</tr>
              <tr className="bg-muted/60 font-semibold uppercase text-[11px]"><td className="px-3 py-1.5" colSpan={d.branches.length + 2}>Balance sheet as at {d.to}</td></tr>
              {section(d, 'Assets', d.balanceSheet.assets, 'Total assets', d.balanceSheet.totalAssets)}
              {section(d, 'Liabilities', d.balanceSheet.liabilities, 'Total liabilities', d.balanceSheet.totalLiabilities)}
              {section(d, 'Equity', d.balanceSheet.equity, 'Total equity', d.balanceSheet.totalEquity)}
            </tbody>
          </ReportTable>
        )}
      </AsyncPage>
    </ReportShell>
  );
}
