'use client';

// A Canadian company's sales tax returns (migration 140): the CRA's GST/HST
// return, line by line as on the GST34; Revenu Québec's QST return; and each
// province's PST return. Every figure is worked out from the invoices, credit
// notes, bills, expenses and vendor credits of the period
// (lib/server/reports/canada-sales-tax.ts), and the return is checked against
// the ledger: what it says was collected against GST/HST Payable, what it
// claims against the input tax credit accounts.
//
// The lines the books cannot know — adjustments, instalments paid, rebates,
// tax on real property — are typed in, and the return works the rest out.

import { Suspense, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { CheckCircle2, AlertTriangle } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ReportShell, downloadCsv } from '@/components/shared/report-shell';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { formatINR, toPaise } from '@/lib/money';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/lib/store';

type Paise = number;
interface Check { label: string; documents: Paise; ledger: Paise; ok: boolean }
interface SalesTaxResponse {
  period: { from: string; to: string };
  frequency: 'monthly' | 'quarterly' | 'annual';
  periods: { from: string; to: string; label: string }[];
  provincialRegistrations: Record<string, string>;
  gstHst: {
    dueDate: string; businessNumber: string | null;
    lines: Record<string, Paise>;
    detail: {
      gstCollected: Paise; hstCollected: Paise; gstItc: Paise; hstItc: Paise; exports: Paise; exempt: Paise; zeroRatedDomestic: Paise;
      byProvince: { province: string; name: string; taxable: Paise; gst: Paise; hst: Paise; provincial: Paise }[];
    };
    checks: Check[];
    /** Sales through marketplaces that collect the tax themselves (migration 147). */
    marketplace?: { invoices: number; sales: Paise; charged: Paise; collectedByMarketplace: Paise; byKind: { kind: 'provincial' | 'all'; invoices: number; sales: Paise; collectedByMarketplace: Paise }[] };
  };
  qst: { registered: string | null; lines: Record<string, Paise>; checks: Check[] };
  pst: { province: string; name: string; tax: string; registered: string | null; taxableSales: Paise; collected: Paise; commission: Paise; remit: Paise; marketplaceSales?: Paise; marketplaceTax?: Paise }[];
}

type Tab = 'gst' | 'qst' | 'pst';
const ENTERED = ['line104', 'line107', 'line110', 'line111', 'line205', 'line405', 'qst207'] as const;
type Entered = Partial<Record<(typeof ENTERED)[number], string>>;

const dateLabel = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString('en-CA', { day: 'numeric', month: 'short', year: 'numeric' });

export default function Page() {
  // Canada's returns: an Indian company files GST returns under GST & Taxes instead.
  const country = useAppStore((s) => s.org?.country);
  if (country && country !== 'CA') {
    return (
      <div className="max-w-xl space-y-2 p-2" data-slot="sales-tax-not-canadian">
        <h1 className="text-xl font-semibold">Sales tax returns</h1>
        <p className="text-sm text-muted-foreground">These are a Canadian company&apos;s GST/HST, QST and PST returns. This company files its GST returns under GST &amp; Taxes.</p>
      </div>
    );
  }
  if (!country) return null;
  return <Suspense fallback={null}><SalesTaxPage /></Suspense>;
}

function SalesTaxPage() {
  const params = useSearchParams();
  const [tab, setTab] = useState<Tab>(() => (['gst', 'qst', 'pst'].includes(params.get('tab') ?? '') ? params.get('tab') as Tab : 'gst'));
  useEffect(() => {
    const t = params.get('tab');
    if (t && ['gst', 'qst', 'pst'].includes(t)) setTab(t as Tab);
  }, [params]);
  const [period, setPeriod] = useState<{ from: string; to: string } | null>(null);
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [entered, setEntered] = useState<Entered>({});
  const [onTime, setOnTime] = useState(true);
  // What is typed is sent a moment after typing stops.
  const [sent, setSent] = useState<Entered>({});
  useEffect(() => {
    const t = setTimeout(() => setSent(entered), 400);
    return () => clearTimeout(t);
  }, [entered]);

  const query = useMemo(() => {
    const q: Record<string, string | number> = { year };
    if (period) { q.from = period.from; q.to = period.to; }
    for (const k of ENTERED) {
      const v = sent[k];
      if (v && v.trim() && Number.isFinite(Number(v))) q[k] = toPaise(v);
    }
    q.onTime = onTime ? '1' : '0';
    return q;
  }, [period, year, sent, onTime]);
  const data = useApi<SalesTaxResponse>(() => api.get<SalesTaxResponse>('/api/sales-tax', query), [JSON.stringify(query)]);
  const r = data.data;
  const current = r?.period;

  const exportCsv = () => {
    if (!r) return;
    const L = r.gstHst.lines;
    const rows: (string | number)[][] = [['Line', 'Description', 'Amount']];
    for (const [k, label] of GST_LINES) rows.push([k.replace('line', ''), label, (L[k] ?? 0) / 100]);
    downloadCsv(`gst-hst-return-${r.period.from}-to-${r.period.to}.csv`, rows);
  };

  return (
    <ReportShell
      title="Sales tax returns"
      description="The GST/HST return, the QST return and the PST returns for a period, worked out from your invoices, credit notes, bills and expenses, and checked against the ledger."
      showRange={false}
      onExport={exportCsv}
      extraActions={(
        <div className="flex flex-wrap items-center gap-2" data-slot="sales-tax-period">
          <select className="h-8 rounded border border-input bg-surface px-2 text-[13px]" value={year} onChange={(e) => { setYear(Number(e.target.value)); setPeriod(null); }} aria-label="Year">
            {[0, 1, 2, 3].map((d) => <option key={d} value={new Date().getFullYear() - d}>{new Date().getFullYear() - d}</option>)}
          </select>
          <select className="h-8 min-w-[220px] rounded border border-input bg-surface px-2 text-[13px]" aria-label="Reporting period"
            value={current ? `${current.from}|${current.to}` : ''}
            onChange={(e) => { const [from, to] = e.target.value.split('|'); setPeriod({ from, to }); }}>
            {(r?.periods ?? []).map((p) => <option key={`${p.from}|${p.to}`} value={`${p.from}|${p.to}`}>{p.label}</option>)}
          </select>
        </div>
      )}
    >
      {data.error && <p className="text-sm text-destructive" data-slot="sales-tax-error">{data.error}</p>}
      {!r && !data.error && <p className="text-sm text-muted-foreground">Working out the returns…</p>}
      {r && (
        <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
          <TabsList>
            <TabsTrigger value="gst">GST/HST return</TabsTrigger>
            <TabsTrigger value="qst">QST return (Quebec)</TabsTrigger>
            <TabsTrigger value="pst">PST returns</TabsTrigger>
          </TabsList>

          <TabsContent value="gst" className="space-y-4" data-slot="gst-hst-return">
            <p className="text-[13px] text-muted-foreground">
              {dateLabel(r.period.from)} to {dateLabel(r.period.to)} · {r.frequency} filer · GST/HST number {r.gstHst.businessNumber ?? 'not on file (Settings → Organization)'} ·
              {' '}due <span className="font-medium text-foreground" data-slot="gst-hst-due">{dateLabel(r.gstHst.dueDate)}</span>
            </p>
            <Checks checks={r.gstHst.checks} slot="gst-hst-check" />
            <Card className="overflow-hidden p-0">
              <table className="w-full text-sm">
                <tbody>
                  {GST_LINES.map(([k, label, kind]) => (
                    <tr key={k} className={cn('border-b last:border-0', kind === 'total' && 'bg-muted/40 font-semibold')} data-slot={`gst-${k}`}>
                      <td className="w-20 px-3 py-2 font-mono text-[12px] text-muted-foreground">{k.replace('line', '')}</td>
                      <td className="px-3 py-2">{label}</td>
                      <td className="w-48 px-3 py-1.5 text-right">
                        {kind === 'entered' ? (
                          <Input className="h-8 text-right tabular" inputMode="decimal" placeholder="0.00" aria-label={`Line ${k.replace('line', '')}`}
                            value={entered[k as keyof Entered] ?? ''} onChange={(e) => setEntered((x) => ({ ...x, [k]: e.target.value }))} />
                        ) : (
                          <span className="tabular">{formatINR(r.gstHst.lines[k] ?? 0)}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
            <Card className="p-4">
              <p className="mb-2 text-[13px] font-semibold">Where the figures come from</p>
              <table className="w-full text-[13px]" data-slot="gst-by-province">
                <thead>
                  <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                    <th className="py-1">Place of supply</th><th className="py-1 text-right">Sales</th><th className="py-1 text-right">GST</th><th className="py-1 text-right">HST</th><th className="py-1 text-right">PST / QST</th>
                  </tr>
                </thead>
                <tbody>
                  {r.gstHst.detail.byProvince.map((p) => (
                    <tr key={p.province} className="border-t">
                      <td className="py-1">{p.name}</td>
                      <td className="py-1 text-right tabular">{formatINR(p.taxable)}</td>
                      <td className="py-1 text-right tabular">{formatINR(p.gst)}</td>
                      <td className="py-1 text-right tabular">{formatINR(p.hst)}</td>
                      <td className="py-1 text-right tabular">{formatINR(p.provincial)}</td>
                    </tr>
                  ))}
                  {!r.gstHst.detail.byProvince.length && <tr><td colSpan={5} className="py-2 text-muted-foreground">No sales in this period.</td></tr>}
                </tbody>
              </table>
              <p className="mt-3 text-[12px] text-muted-foreground">
                GST collected {formatINR(r.gstHst.detail.gstCollected)}, HST collected {formatINR(r.gstHst.detail.hstCollected)};
                ITCs: GST {formatINR(r.gstHst.detail.gstItc)}, HST {formatINR(r.gstHst.detail.hstItc)}.
                Zero-rated exports {formatINR(r.gstHst.detail.exports)}, exempt supplies {formatINR(r.gstHst.detail.exempt)}.
                A PST or RST paid on purchases is part of their cost and is never claimed here.
              </p>
            </Card>
            {!!r.gstHst.marketplace?.invoices && (
              <Card className="mt-3 space-y-2 p-4 text-[13px]" data-slot="gst-hst-marketplace">
                <p className="font-semibold">Sales through marketplaces that collect the tax</p>
                <dl className="space-y-1">
                  {r.gstHst.marketplace.byKind.map((k) => (
                    <Row key={k.kind} label={`${k.invoices} invoice${k.invoices === 1 ? '' : 's'} to marketplaces collecting ${k.kind === 'all' ? 'all the sales tax' : 'the provincial tax'}`} value={k.sales} />
                  ))}
                  <Row label="Tax these invoices charged (in line 103)" value={r.gstHst.marketplace.charged} />
                  <Row label="Tax the marketplaces collect instead (not in this return)" value={r.gstHst.marketplace.collectedByMarketplace} />
                </dl>
                <p className="text-[12px] text-muted-foreground">
                  Their sales are counted in line 101 with the rest. Whether a marketplace is the deemed supplier of a sale, and so whether it belongs in your
                  return at all, depends on the marketplace and the rules of the province: confirm with the CRA, Revenu Québec or the province, or an accountant.
                </p>
              </Card>
            )}
          </TabsContent>

          <TabsContent value="qst" className="space-y-4" data-slot="qst-return">
            {!r.qst.registered && (
              <p className="rounded border border-amber-500/40 bg-amber-500/5 p-3 text-[13px]">
                Not registered for the QST. A business outside Quebec registers once its sales to Quebec consumers pass $30,000 in twelve months; add the QST number in Settings → Organization to charge it and claim input tax refunds.
              </p>
            )}
            {r.qst.registered && <p className="text-[13px] text-muted-foreground">QST number {r.qst.registered}</p>}
            <Checks checks={r.qst.checks} slot="qst-check" />
            <Card className="overflow-hidden p-0">
              <table className="w-full text-sm">
                <tbody>
                  {QST_LINES.map(([k, label, kind]) => (
                    <tr key={k} className={cn('border-b last:border-0', kind === 'total' && 'bg-muted/40 font-semibold')} data-slot={`qst-${k}`}>
                      <td className="w-24 px-3 py-2 font-mono text-[12px] text-muted-foreground">{k === 'suppliesInQuebec' ? '' : k.replace('line', '')}</td>
                      <td className="px-3 py-2">{label}</td>
                      <td className="w-48 px-3 py-1.5 text-right">
                        {kind === 'entered' ? (
                          <Input className="h-8 text-right tabular" inputMode="decimal" placeholder="0.00" aria-label="QST line 207"
                            value={entered.qst207 ?? ''} onChange={(e) => setEntered((x) => ({ ...x, qst207: e.target.value }))} />
                        ) : (
                          <span className="tabular">{formatINR(r.qst.lines[k] ?? 0)}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          </TabsContent>

          <TabsContent value="pst" className="space-y-4" data-slot="pst-returns">
            <label className="flex items-center gap-2 text-[13px]">
              <input type="checkbox" className="size-3.5 accent-primary" checked={onTime} onChange={(e) => setOnTime(e.target.checked)} data-slot="pst-on-time" />
              Filed and paid on time (British Columbia keeps a commission)
            </label>
            {!r.pst.length && (
              <p className="text-[13px] text-muted-foreground">No PST registration and no PST charged in this period. Add a British Columbia, Manitoba or Saskatchewan number in Settings → Organization to charge it.</p>
            )}
            <div className="grid gap-4 md:grid-cols-2">
              {r.pst.map((p) => (
                <Card key={p.province} className="space-y-2 p-4" data-slot={`pst-${p.province}`}>
                  <p className="font-semibold">{p.name} — {p.tax}</p>
                  <p className="text-[12px] text-muted-foreground">{p.registered ? `Registration ${p.registered}` : 'Not registered: tax was charged without a registration on file'}</p>
                  <dl className="space-y-1 text-[13px]">
                    <Row label="Taxable sales" value={p.taxableSales} />
                    <Row label={`${p.tax} collected`} value={p.collected} />
                    {p.province === 'BC' && <Row label="Less commission" value={-p.commission} />}
                    <Row label="To remit" value={p.remit} strong />
                  </dl>
                  {!!p.marketplaceSales && (
                    <p className="text-[12px] text-muted-foreground" data-slot={`pst-${p.province}-marketplace`}>
                      Not in the figures above: {formatINR(p.marketplaceSales)} of sales through marketplaces that collect the {p.tax} themselves, about {formatINR(p.marketplaceTax ?? 0)} of it. They remit that, not you.
                    </p>
                  )}
                </Card>
              ))}
            </div>
          </TabsContent>
        </Tabs>
      )}
    </ReportShell>
  );
}

const GST_LINES: [string, string, 'figure' | 'entered' | 'total'][] = [
  ['line90', 'Taxable supplies made in Canada (zero-rated ones included, exports not)', 'figure'],
  ['line91', 'Exempt supplies, zero-rated exports and other revenue', 'figure'],
  ['line101', 'Sales and other revenue', 'total'],
  ['line103', 'GST/HST collected or collectible', 'figure'],
  ['line104', 'Adjustments', 'entered'],
  ['line105', 'Total GST/HST and adjustments for period', 'total'],
  ['line106', 'Input tax credits (ITCs) for the current period', 'figure'],
  ['line107', 'Adjustments', 'entered'],
  ['line108', 'Total ITCs and adjustments', 'total'],
  ['line109', 'Net tax', 'total'],
  ['line110', 'Instalments and other annual filer payments', 'entered'],
  ['line111', 'Rebates', 'entered'],
  ['line112', 'Total other credits', 'total'],
  ['line113A', 'Balance', 'total'],
  ['line205', 'GST/HST due on acquisition of taxable real property', 'entered'],
  ['line405', 'Other GST/HST to be self-assessed', 'entered'],
  ['line113B', 'Total other debits', 'total'],
  ['line113C', 'Balance', 'total'],
  ['line114', 'Refund claimed', 'total'],
  ['line115', 'Payment enclosed', 'total'],
];

const QST_LINES: [string, string, 'figure' | 'entered' | 'total'][] = [
  ['suppliesInQuebec', 'Taxable supplies made in Quebec', 'figure'],
  ['line205', 'QST collected or collectible', 'figure'],
  ['line206', 'Input tax refunds (ITRs)', 'figure'],
  ['line207', 'Adjustments to ITRs', 'entered'],
  ['line208', 'Total ITRs and adjustments', 'total'],
  ['line209', 'Net QST', 'total'],
];

function Row({ label, value, strong }: { label: string; value: Paise; strong?: boolean }) {
  return (
    <div className={cn('flex justify-between', strong && 'border-t pt-1 font-semibold')}>
      <dt className={cn(!strong && 'text-muted-foreground')}>{label}</dt>
      <dd className="tabular">{formatINR(value)}</dd>
    </div>
  );
}

function Checks({ checks, slot }: { checks: Check[]; slot: string }) {
  if (!checks.length) return null;
  return (
    <div className="space-y-1.5">
      {checks.map((c) => (
        <p key={c.label} className={cn('flex items-start gap-2 rounded px-3 py-2 text-[13px]', c.ok ? 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-300' : 'bg-destructive/10 text-destructive')} data-slot={slot}>
          {c.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0" /> : <AlertTriangle className="mt-0.5 size-4 shrink-0" />}
          <span>{c.ok ? c.label : `${c.label}: the documents say ${formatINR(c.documents)}, the ledger ${formatINR(c.ledger)}.`}</span>
        </p>
      ))}
    </div>
  );
}
