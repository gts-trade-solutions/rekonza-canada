'use client';

// A not-for-profit's statement of operations by fund (migration 168): income
// and expense under each fund over the period, the excess of each, and the
// net assets of each at the start and end (lib/server/services/npo.ts).

import { downloadCsv, ReportShell, ReportTable, useReportRange } from '@/components/shared/report-shell';
import { AsyncPage } from '@/components/shared/async-state';
import { Money } from '@/components/shared/money';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { toRupees } from '@/lib/money';

type Row = { code: string; name: string; by: Record<string, number>; total: number };
interface Statement {
  from: string; to: string; columns: { id: string; name: string; kind: string }[];
  income: Row[]; expense: Row[];
  totals: { income: Record<string, number>; expense: Record<string, number>; excess: Record<string, number>; opening: Record<string, number>; closing: Record<string, number> };
}

export default function FundStatementPage() {
  const [range, setRange] = useReportRange();
  const state = useApi<Statement>(() => api.get('/api/npo', { view: 'statement', from: range.from, to: range.to }), [range.from, range.to]);
  const cols = (d: Statement) => [...d.columns.map((c) => c.id), 'total'];
  return (
    <ReportShell
      title="Statement of Operations by Fund"
      description="Income and expense under each fund, the excess of revenue over expenses, and each fund's net assets at the start and the end of the period. Lines on documents that carry no fund are shown apart, so the columns add up to the whole."
      range={range}
      onRangeChange={setRange}
      onExport={() => {
        const d = state.data;
        if (!d) return;
        const head = ['', ...d.columns.map((c) => c.name), 'Total'];
        const line = (r: Row) => [`${r.code} ${r.name}`, ...cols(d).map((c) => toRupees(c === 'total' ? r.total : r.by[c] ?? 0))];
        const tot = (label: string, t: Record<string, number>) => [label, ...cols(d).map((c) => toRupees(t[c] ?? 0))];
        downloadCsv(`fund-statement-${d.from}-${d.to}.csv`, [head, ['Revenue'], ...d.income.map(line), tot('Total revenue', d.totals.income), ['Expenses'], ...d.expense.map(line), tot('Total expenses', d.totals.expense),
          tot('Excess of revenue over expenses', d.totals.excess), tot('Net assets, start', d.totals.opening), tot('Net assets, end', d.totals.closing)]);
      }}
    >
      <AsyncPage state={state}>
        {(d) => (
          <ReportTable>
            <thead>
              <tr><th className="px-3 py-2 text-left"></th>{d.columns.map((c) => <th key={c.id} className="px-3 py-2 text-right">{c.name}<span className="block text-[10px] font-normal capitalize text-muted-foreground">{c.kind === 'untagged' ? '' : c.kind}</span></th>)}<th className="px-3 py-2 text-right">Total</th></tr>
            </thead>
            <tbody data-slot="fund-statement">
              <tr className="bg-muted/30 font-semibold"><td className="px-3 py-1.5" colSpan={d.columns.length + 2}>Revenue</td></tr>
              {d.income.map((r) => <tr key={r.code}><td className="px-3 py-1.5">{r.name}</td>{cols(d).map((c) => <td key={c} className="px-3 py-1.5 text-right tabular"><Money value={c === 'total' ? r.total : r.by[c] ?? 0} /></td>)}</tr>)}
              <tr className="font-semibold"><td className="px-3 py-1.5">Total revenue</td>{cols(d).map((c) => <td key={c} className="px-3 py-1.5 text-right tabular"><Money value={d.totals.income[c] ?? 0} /></td>)}</tr>
              <tr className="bg-muted/30 font-semibold"><td className="px-3 py-1.5" colSpan={d.columns.length + 2}>Expenses</td></tr>
              {d.expense.map((r) => <tr key={r.code}><td className="px-3 py-1.5">{r.name}</td>{cols(d).map((c) => <td key={c} className="px-3 py-1.5 text-right tabular"><Money value={c === 'total' ? r.total : r.by[c] ?? 0} /></td>)}</tr>)}
              <tr className="font-semibold"><td className="px-3 py-1.5">Total expenses</td>{cols(d).map((c) => <td key={c} className="px-3 py-1.5 text-right tabular"><Money value={d.totals.expense[c] ?? 0} /></td>)}</tr>
              <tr className="border-t-2 font-semibold"><td className="px-3 py-1.5">Excess of revenue over expenses</td>{cols(d).map((c) => <td key={c} className="px-3 py-1.5 text-right tabular"><Money value={d.totals.excess[c] ?? 0} /></td>)}</tr>
              <tr><td className="px-3 py-1.5">Net assets at the start</td>{cols(d).map((c) => <td key={c} className="px-3 py-1.5 text-right tabular"><Money value={d.totals.opening[c] ?? 0} /></td>)}</tr>
              <tr className="font-semibold"><td className="px-3 py-1.5">Net assets at the end</td>{cols(d).map((c) => <td key={c} className="px-3 py-1.5 text-right tabular"><Money value={d.totals.closing[c] ?? 0} /></td>)}</tr>
            </tbody>
          </ReportTable>
        )}
      </AsyncPage>
    </ReportShell>
  );
}
