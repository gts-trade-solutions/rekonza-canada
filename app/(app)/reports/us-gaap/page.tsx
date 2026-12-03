'use client';

// The financial statements in the US GAAP layout, on their own page.
//
// Schedule III (/reports/schedule-iii) stays as the Companies Act layout; this
// is a second presentation of the same books for a reader who works to US
// GAAP: a classified balance sheet in order of liquidity, a multi-step income
// statement, cash flows by the indirect method and the changes in
// stockholders' equity, each with the previous period beside it. The lines and
// why each account lands where it does are in lib/server/reports/us-gaap.ts.
//
// Amounts are in the company's currency with thousands grouping and negatives in brackets, as
// US statements are read; every account line opens its ledger.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Scale } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { BasisSelect, BranchSelect, downloadCsv, ReportShell, ReportTable, useReportRange, type ReportBasis } from '@/components/shared/report-shell';
import { AsyncPage, LoadingRows } from '@/components/shared/async-state';
import {
  reports, type UsGaapBalanceSheetReport, type UsGaapCashFlowLine, type UsGaapCashFlowsReport, type UsGaapEquityPeriod,
  type UsGaapEquityReport, type UsGaapIncomeStatementReport, type UsGaapLine,
} from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { currencySymbol, toRupees } from '@/lib/money';
import { FormatSwitch } from '@/components/reports/statement-formats';
import { ledgerHref } from '@/lib/source-links';
import { cn } from '@/lib/utils';

type Tab = 'bs' | 'is' | 'cf' | 'eq';
const TABS: Tab[] = ['bs', 'is', 'cf', 'eq'];

const fmt = (iso: string) =>
  new Date(`${iso}T00:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const period = (from: string, to: string) => `${fmt(from)} – ${fmt(to)}`;
const th = 'px-3 py-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground';

const num = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** $1,234,567.00 (or ₹ for an Indian company), and ($1,234.00) for a negative, as US statements show a deduction. */
const gaapText = (paise: number) => (paise < 0 ? `(${currencySymbol()}${num.format(-paise / 100)})` : `${currencySymbol()}${num.format(paise / 100)}`);

function Amt({ value, dim, blank }: { value: number; dim?: boolean; blank?: boolean }) {
  if (blank && value === 0) return <span className="num text-muted-foreground">—</span>;
  return <span className={cn('num whitespace-nowrap', dim && 'text-muted-foreground')}>{gaapText(value)}</span>;
}

const empty = (l: { currentPaise: number; previousPaise: number }) => l.currentPaise === 0 && l.previousPaise === 0;

// ── Shared rows ──────────────────────────────────────────────────────────────

function Heading({ children, cols = 3 }: { children: React.ReactNode; cols?: number }) {
  return (
    <tr className="rpt-head" data-slot="rpt-heading">
      <td colSpan={cols} className="px-3 py-2 text-xs font-bold uppercase tracking-wide">{children}</td>
    </tr>
  );
}

function Sub({ children, cols = 3 }: { children: React.ReactNode; cols?: number }) {
  return (
    <tr className="rpt-sub" data-slot="rpt-heading">
      <td colSpan={cols} className="px-3 py-1.5 pl-5 text-[13px]">{children}</td>
    </tr>
  );
}

function Total({ label, values, strong, result }: { label: string; values: [number, number]; strong?: boolean; result?: boolean }) {
  const cls = result ? (strong ? 'rpt-result-strong border-t-2' : 'rpt-result border-t') : 'rpt-total border-t';
  return (
    <tr className={cls} data-slot={result ? 'rpt-result' : 'rpt-total'}>
      <td className={cn('px-3 py-2.5', strong && 'font-semibold')}>{label}</td>
      <td className="px-3 py-2.5 text-right"><Amt value={values[0]} /></td>
      <td className="px-3 py-2.5 text-right"><Amt value={values[1]} /></td>
    </tr>
  );
}

function Note({ children, cols = 3 }: { children: React.ReactNode; cols?: number }) {
  return (
    <tr>
      <td colSpan={cols} className="px-3 py-2 text-xs text-muted-foreground">{children}</td>
    </tr>
  );
}

/** A statement line with the accounts that make it up under it, each opening its ledger. */
function LineRows({ line, ledger, label }: { line: UsGaapLine; ledger: { from: string; to: string }; label?: string }) {
  const accounts = line.accounts.filter((a) => a.currentPaise !== 0 || a.previousPaise !== 0);
  return (
    <>
      <tr className="border-b border-dashed" data-slot="gaap-line" data-line={line.key}>
        <td className="px-3 py-2 pl-7 text-sm font-medium">{label ?? line.label}</td>
        <td className="px-3 py-2 text-right font-medium"><Amt value={line.currentPaise} /></td>
        <td className="px-3 py-2 text-right"><Amt value={line.previousPaise} dim /></td>
      </tr>
      {accounts.map((a) => (
        <tr key={a.accountId} className="rpt-line border-b border-dashed text-xs hover:bg-accent/40" data-slot="rpt-account">
          <td className="px-3 py-1.5 pl-12">
            {a.code ? <Link href={ledgerHref(a.accountId, ledger.from, ledger.to)} className="hover:underline">{a.name}</Link> : a.name}
          </td>
          <td className="px-3 py-1.5 text-right"><Amt value={a.currentPaise} /></td>
          <td className="px-3 py-1.5 text-right"><Amt value={a.previousPaise} dim /></td>
        </tr>
      ))}
    </>
  );
}

function Section({ lines, ledger, title }: { lines: UsGaapLine[]; ledger: { from: string; to: string }; title?: string }) {
  const shown = lines.filter((l) => !empty(l));
  if (!shown.length) return null;
  return (
    <>
      {title && <Sub>{title}</Sub>}
      {shown.map((l) => <LineRows key={l.key} line={l} ledger={ledger} />)}
    </>
  );
}

function Head({ a, b }: { a: string; b: string }) {
  return (
    <thead>
      <tr className="border-b bg-muted/50">
        <th className={`${th} text-left`}>Particulars</th>
        <th className={`${th} text-right`}>{a}</th>
        <th className={`${th} text-right`}>{b}</th>
      </tr>
    </thead>
  );
}

function Check({ ok, good, bad }: { ok: boolean; good: string; bad: string }) {
  return (
    <Card className={`flex items-center gap-3 p-4 ${ok ? 'border-emerald-500/40 bg-emerald-500/5' : 'border-destructive bg-destructive/5'}`} data-slot="gaap-check">
      <Scale className="size-5 shrink-0" />
      <p className="text-sm">{ok ? good : bad}</p>
    </Card>
  );
}

const of = (lines: UsGaapLine[], section: string) => lines.filter((l) => l.section === section);

// ── Balance sheet ────────────────────────────────────────────────────────────

function BalanceSheet({ d }: { d: UsGaapBalanceSheetReport }) {
  const ledger = { from: d.fyStart, to: d.asOf };
  const t = d.totals;
  const longTerm = of(d.lines, 'noncurrent_liabilities').some((l) => !empty(l));
  return (
    <>
      <Check
        ok={d.balanced}
        good="Total assets equal total liabilities and stockholders' equity on both dates."
        bad="The balance sheet does NOT balance — investigate before relying on it."
      />
      <ReportTable>
        <Head a={`As at ${fmt(d.asOf)}`} b={`As at ${fmt(d.previousAsOf)}`} />
        <tbody>
          <Heading>Assets</Heading>
          <Section title="Current assets" lines={of(d.lines, 'current_assets')} ledger={ledger} />
          <Total label="Total current assets" values={t.currentAssets} />
          <Section title="Non-current assets" lines={of(d.lines, 'noncurrent_assets')} ledger={ledger} />
          <Total label="Total assets" values={t.totalAssets} result strong />

          <Heading>Liabilities and stockholders&apos; equity</Heading>
          <Section title="Current liabilities" lines={of(d.lines, 'current_liabilities')} ledger={ledger} />
          <Total label="Total current liabilities" values={t.currentLiabilities} />
          {longTerm && <Section title="Long-term liabilities" lines={of(d.lines, 'noncurrent_liabilities')} ledger={ledger} />}
          <Total label="Total liabilities" values={t.totalLiabilities} />
          <Section title="Stockholders' equity" lines={of(d.lines, 'equity')} ledger={ledger} />
          <Total label="Total stockholders' equity" values={t.equity} />
          <Total label="Total liabilities and stockholders' equity" values={t.liabilitiesAndEquity} result strong />
          <Note>
            Current ratio: {d.currentRatio[0] ?? '—'} ({fmt(d.asOf)}) and {d.currentRatio[1] ?? '—'} ({fmt(d.previousAsOf)}).
            The current portion of long-term debt is not split out by the books; reclassify it if repayments fall due within twelve months.
          </Note>
        </tbody>
      </ReportTable>
    </>
  );
}

// ── Income statement ─────────────────────────────────────────────────────────

const pct = (v: number | null) => (v === null ? '—' : `${v}%`);
/** "28.5% of revenue (previous period 26.1%)". */
const margin = (name: string, v: [number | null, number | null]) => `${name}: ${pct(v[0])} of revenue (previous period ${pct(v[1])}).`;

function IncomeStatement({ d }: { d: UsGaapIncomeStatementReport }) {
  const ledger = { from: d.from, to: d.to };
  const line = (k: string) => d.lines.find((l) => l.key === k)!;
  const t = d.totals;
  return (
    <>
      <Check
        ok={d.ties}
        good="Net income agrees with the profit and loss for both periods."
        bad="Net income differs from the profit and loss — investigate before relying on it."
      />
      <ReportTable>
        <Head a={period(d.from, d.to)} b={period(d.previous.from, d.previous.to)} />
        <tbody>
          <LineRows line={line('revenue')} ledger={ledger} />
          <LineRows line={line('cost_of_revenue')} ledger={ledger} />
          <Total label="Gross profit" values={t.grossProfit} />
          <Note>{margin('Gross margin', d.margins.gross)}</Note>
          <Section title="Operating expenses" lines={of(d.lines, 'opex')} ledger={ledger} />
          <Total label="Total operating expenses" values={t.operatingExpenses} />
          <Total label="Operating income (loss)" values={t.operatingIncome} result />
          <Section title="Other income (expense)" lines={of(d.lines, 'other')} ledger={ledger} />
          <Total label="Total other income (expense), net" values={t.otherIncomeExpense} />
          <Total label="Income (loss) before income taxes" values={t.incomeBeforeTax} />
          <LineRows line={line('income_tax')} ledger={ledger} />
          <Total label="Net income (loss)" values={t.netIncome} result strong />
          <Note>{margin('Net margin', d.margins.net)}</Note>
          {d.noTaxPosted && (
            <Note>Income tax expense is not posted in the books; current and deferred tax (ASC 740) are added by the signatory.</Note>
          )}
          <Note>
            There are no items of other comprehensive income, so comprehensive income equals net income and no separate statement is
            needed (ASC 220-10-15-3). Earnings per share is required only of public entities (ASC 260) and is not shown.
          </Note>
        </tbody>
      </ReportTable>
    </>
  );
}

// ── Cash flows ───────────────────────────────────────────────────────────────

function FlowRows({ lines, indent }: { lines: UsGaapCashFlowLine[]; indent?: boolean }) {
  return (
    <>
      {lines.map((l) => (
        <tr key={l.key} className="rpt-line border-b border-dashed" data-slot="gaap-flow" data-line={l.key}>
          <td className={cn('px-3 py-2 text-sm', indent ? 'pl-12' : 'pl-7')}>{l.label}</td>
          <td className="px-3 py-2 text-right"><Amt value={l.currentPaise} /></td>
          <td className="px-3 py-2 text-right"><Amt value={l.previousPaise} dim /></td>
        </tr>
      ))}
    </>
  );
}

function CashFlows({ d }: { d: UsGaapCashFlowsReport }) {
  const op = d.operating;
  const netIncome = op.filter((l) => l.key === 'net_income');
  const adjustments = op.filter((l) => l.key !== 'net_income' && !l.change && !empty(l));
  const changes = op.filter((l) => l.change && !empty(l));
  const t = d.totals;
  return (
    <>
      <Check
        ok={d.ties}
        good="The net change in cash agrees with the cash on the balance sheet for both periods."
        bad="The net change in cash differs from the balance sheet — investigate before relying on it."
      />
      <ReportTable>
        <Head a={period(d.from, d.to)} b={period(d.previous.from, d.previous.to)} />
        <tbody>
          <Heading>Cash flows from operating activities</Heading>
          <FlowRows lines={netIncome} />
          {adjustments.length > 0 && <Sub>Adjustments to reconcile net income to net cash from operating activities:</Sub>}
          <FlowRows lines={adjustments} indent />
          {changes.length > 0 && <Sub>Changes in operating assets and liabilities:</Sub>}
          <FlowRows lines={changes} indent />
          <Total label="Net cash provided by (used in) operating activities" values={t.operating} />

          <Heading>Cash flows from investing activities</Heading>
          <FlowRows lines={d.investing.filter((l) => !empty(l))} />
          <Total label="Net cash provided by (used in) investing activities" values={t.investing} />

          <Heading>Cash flows from financing activities</Heading>
          <FlowRows lines={d.financing.filter((l) => !empty(l))} />
          <Total label="Net cash provided by (used in) financing activities" values={t.financing} />

          <Total label="Net increase (decrease) in cash and cash equivalents" values={t.netChange} result />
          <Total label="Cash and cash equivalents at beginning of period" values={t.cashAtBeginning} />
          <Total label="Cash and cash equivalents at end of period" values={t.cashAtEnd} result strong />
          <Note>
            Indirect method (ASC 230). Bank overdrafts and credit cards are borrowings, shown under financing, not part of cash.
            Opening balances entered in the period are not money received; they are shown so the statement reaches the balance sheet cash.
          </Note>
        </tbody>
      </ReportTable>
    </>
  );
}

// ── Stockholders' equity ─────────────────────────────────────────────────────

function EquityBlock({ p, showOpening }: { p: UsGaapEquityPeriod; showOpening: boolean }) {
  const cell = (v: number, i: number) => (
    <td key={i} className={cn('px-3 py-2 text-right', i === 3 && 'font-medium')}><Amt value={v} blank={i === 2} /></td>
  );
  const rows = p.rows.filter((r) => r.key === 'net_income' || r.amounts.some((v) => v !== 0));
  return (
    <>
      {showOpening && (
        <tr className="rpt-total border-t" data-slot="rpt-total">
          <td className="px-3 py-2.5">Balance at {fmt(p.openingAsOf)}</td>
          {p.opening.map(cell)}
        </tr>
      )}
      {rows.map((r) => (
        <tr key={r.key} className="rpt-line border-b border-dashed" data-slot="gaap-equity-row">
          <td className="px-3 py-2 pl-7 text-sm">{r.label}</td>
          {r.amounts.map(cell)}
        </tr>
      ))}
      <tr className="rpt-result border-t" data-slot="rpt-result">
        <td className="px-3 py-2.5 font-semibold">Balance at {fmt(p.to)}</td>
        {p.closing.map(cell)}
      </tr>
    </>
  );
}

function Equity({ d }: { d: UsGaapEquityReport }) {
  // When the previous period ends the day before this one opens, its closing
  // balance is this one's opening: shown once, as a continuous statement.
  const continuous = d.previous.to === d.current.openingAsOf;
  return (
    <>
      <Check
        ok={d.previous.ties && d.current.ties}
        good="Opening equity plus the movements equals the balance sheet at each date."
        bad="The movements do not reach the balance sheet's equity — investigate before relying on it."
      />
      <ReportTable>
        <thead>
          <tr className="border-b bg-muted/50">
            <th className={`${th} text-left`}>Particulars</th>
            {d.columns.map((c) => <th key={c} className={`${th} text-right`}>{c}</th>)}
          </tr>
        </thead>
        <tbody>
          <EquityBlock p={d.previous} showOpening />
          <EquityBlock p={d.current} showOpening={!continuous} />
          <Note cols={5}>
            Changes in stockholders&apos; equity (ASC 505). Drawings and capital brought in are shown net. Opening balances are the
            balances entered when the books were taken on (Opening Balance Equity and opening stock).
          </Note>
        </tbody>
      </ReportTable>
    </>
  );
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default function UsGaapPage() {
  const [range, setRange] = useReportRange();
  const [tab, setTab] = useState<Tab>('bs');
  // Opened from a link or the format switch, it starts on the statement asked for.
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    if (t === 'pl') setTab('is');
    else if (TABS.includes(t as Tab)) setTab(t as Tab);
  }, []);
  const [basis, setBasis] = useState<ReportBasis>('accrual');
  const [branch, setBranch] = useState('');
  const b = branch || undefined;
  const bs = useApi<UsGaapBalanceSheetReport>(() => reports.usGaapBalanceSheet(range.to, b, basis), [range.to, basis, branch]);
  const is = useApi<UsGaapIncomeStatementReport>(() => reports.usGaapIncomeStatement(range.from, range.to, b, basis), [range.from, range.to, basis, branch]);
  const cf = useApi<UsGaapCashFlowsReport>(() => reports.usGaapCashFlows(range.from, range.to, b, basis), [range.from, range.to, basis, branch]);
  const eq = useApi<UsGaapEquityReport>(() => reports.usGaapEquity(range.from, range.to, b, basis), [range.from, range.to, basis, branch]);

  const exportCsv = () => {
    const r = (paise: number) => toRupees(paise);
    const withAccounts = (ls: UsGaapLine[]) => ls.filter((l) => !empty(l)).flatMap((l) => [
      ['', l.label, r(l.currentPaise), r(l.previousPaise)],
      ...l.accounts.filter((a) => a.currentPaise !== 0 || a.previousPaise !== 0).map((a) => ['', `    ${a.name}`, r(a.currentPaise), r(a.previousPaise)]),
    ]);
    const total = (label: string, v: [number, number]) => ['', label, r(v[0]), r(v[1])];
    if (tab === 'bs' && bs.data) {
      const d = bs.data;
      const t = d.totals;
      downloadCsv(`us-gaap-balance-sheet-${d.asOf}.csv`, [
        ['', 'Particulars', `As at ${d.asOf}`, `As at ${d.previousAsOf}`],
        ['', 'ASSETS', '', ''],
        ['', 'Current assets', '', ''], ...withAccounts(of(d.lines, 'current_assets')), total('Total current assets', t.currentAssets),
        ['', 'Non-current assets', '', ''], ...withAccounts(of(d.lines, 'noncurrent_assets')), total('Total assets', t.totalAssets),
        ['', "LIABILITIES AND STOCKHOLDERS' EQUITY", '', ''],
        ['', 'Current liabilities', '', ''], ...withAccounts(of(d.lines, 'current_liabilities')), total('Total current liabilities', t.currentLiabilities),
        ['', 'Long-term liabilities', '', ''], ...withAccounts(of(d.lines, 'noncurrent_liabilities')), total('Total liabilities', t.totalLiabilities),
        ['', "Stockholders' equity", '', ''], ...withAccounts(of(d.lines, 'equity')), total("Total stockholders' equity", t.equity),
        total("Total liabilities and stockholders' equity", t.liabilitiesAndEquity),
      ]);
    } else if (tab === 'is' && is.data) {
      const d = is.data;
      const t = d.totals;
      const one = (k: string) => withAccounts(d.lines.filter((l) => l.key === k));
      downloadCsv(`us-gaap-income-statement-${d.from}-${d.to}.csv`, [
        ['', 'Particulars', `${d.from} to ${d.to}`, `${d.previous.from} to ${d.previous.to}`],
        ...one('revenue'), ...one('cost_of_revenue'), total('Gross profit', t.grossProfit),
        ['', 'Operating expenses', '', ''], ...withAccounts(of(d.lines, 'opex')), total('Total operating expenses', t.operatingExpenses),
        total('Operating income (loss)', t.operatingIncome),
        ['', 'Other income (expense)', '', ''], ...withAccounts(of(d.lines, 'other')), total('Total other income (expense), net', t.otherIncomeExpense),
        total('Income (loss) before income taxes', t.incomeBeforeTax),
        total('Income tax expense', t.incomeTax),
        total('Net income (loss)', t.netIncome),
      ]);
    } else if (tab === 'cf' && cf.data) {
      const d = cf.data;
      const t = d.totals;
      const flows = (ls: UsGaapCashFlowLine[]) => ls.filter((l) => l.key === 'net_income' || !empty(l)).map((l) => ['', l.label, r(l.currentPaise), r(l.previousPaise)]);
      downloadCsv(`us-gaap-cash-flows-${d.from}-${d.to}.csv`, [
        ['', 'Particulars', `${d.from} to ${d.to}`, `${d.previous.from} to ${d.previous.to}`],
        ['', 'Cash flows from operating activities', '', ''], ...flows(d.operating), total('Net cash provided by (used in) operating activities', t.operating),
        ['', 'Cash flows from investing activities', '', ''], ...flows(d.investing), total('Net cash provided by (used in) investing activities', t.investing),
        ['', 'Cash flows from financing activities', '', ''], ...flows(d.financing), total('Net cash provided by (used in) financing activities', t.financing),
        total('Net increase (decrease) in cash and cash equivalents', t.netChange),
        total('Cash and cash equivalents at beginning of period', t.cashAtBeginning),
        total('Cash and cash equivalents at end of period', t.cashAtEnd),
      ]);
    } else if (tab === 'eq' && eq.data) {
      const d = eq.data;
      const block = (p: UsGaapEquityPeriod) => [
        [`Balance at ${p.openingAsOf}`, ...p.opening.map(r)],
        ...p.rows.filter((x) => x.key === 'net_income' || x.amounts.some((v) => v !== 0)).map((x) => [x.label, ...x.amounts.map(r)]),
        [`Balance at ${p.to}`, ...p.closing.map(r)],
      ];
      downloadCsv(`us-gaap-stockholders-equity-${d.current.from}-${d.current.to}.csv`, [
        ['Particulars', ...d.columns], ...block(d.previous), ...block(d.current),
      ]);
    }
  };

  return (
    <ReportShell
      title="US GAAP financial statements"
      description="The same books in the US GAAP format: classified balance sheet, multi-step income statement, cash flows and changes in stockholders' equity, with the previous period beside them."
      range={range}
      onRangeChange={setRange}
      extraActions={<div className="flex gap-2"><div className="w-32"><BasisSelect value={basis} onChange={setBasis} /></div><div className="w-40"><BranchSelect value={branch} onChange={setBranch} /></div></div>}
      onExport={exportCsv}
    >
      <FormatSwitch value="us-gaap" statement={tab === 'bs' ? 'bs' : 'pl'} base={tab === 'bs' ? '/reports/balance-sheet' : '/reports/profit-and-loss'} />
      <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
        <TabsList>
          <TabsTrigger value="bs">Balance sheet</TabsTrigger>
          <TabsTrigger value="is">Income statement</TabsTrigger>
          <TabsTrigger value="cf">Cash flows</TabsTrigger>
          <TabsTrigger value="eq">Stockholders&apos; equity</TabsTrigger>
        </TabsList>
        <TabsContent value="bs" className="mt-4 space-y-4">
          <AsyncPage state={bs} loading={<LoadingRows rows={12} />}>{(d) => <BalanceSheet d={d} />}</AsyncPage>
        </TabsContent>
        <TabsContent value="is" className="mt-4 space-y-4">
          <AsyncPage state={is} loading={<LoadingRows rows={12} />}>{(d) => <IncomeStatement d={d} />}</AsyncPage>
        </TabsContent>
        <TabsContent value="cf" className="mt-4 space-y-4">
          <AsyncPage state={cf} loading={<LoadingRows rows={12} />}>{(d) => <CashFlows d={d} />}</AsyncPage>
        </TabsContent>
        <TabsContent value="eq" className="mt-4 space-y-4">
          <AsyncPage state={eq} loading={<LoadingRows rows={8} />}>{(d) => <Equity d={d} />}</AsyncPage>
        </TabsContent>
      </Tabs>
    </ReportShell>
  );
}
