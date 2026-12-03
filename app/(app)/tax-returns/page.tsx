'use client';

// A Canadian company's year-end returns (migrations 142, 143): the T5018
// (construction subcontractors), the NR4 (payments to non-residents and the
// Part XIII tax held back), Schedule 8 (capital cost allowance) and the GIFI
// schedules its T2 return carries. Every figure is worked out on the server
// from the books (lib/server/reports/canada-t2.ts); this page shows them,
// says what is missing, and exports each for filing.

import { Suspense, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { toast } from 'sonner';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { downloadCsv } from '@/components/shared/report-shell';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { useAppStore } from '@/lib/store';
import { formatINR, toPaise } from '@/lib/money';
import { CCA_CLASSES, GIFI_NAMES, NR4_RECIPIENT_TYPES } from '@/lib/tax/canada-t2';
import { Schedule1Tab } from '@/components/tax/schedule1-tab';
import { EfileButton } from '@/components/payroll/ca-efile';

/** The GIFI items an account can be reported under: every item that is not a total. */
const GIFI_TOTALS = new Set(['1599', '2008', '2009', '2599', '3139', '3499', '3620', '3640', '8089', '8299', '8518', '8519', '9367', '9368', '9970', '9999', '8300', '8500']);
const GIFI_ITEMS = Object.entries(GIFI_NAMES).filter(([c]) => !GIFI_TOTALS.has(c)).sort(([a], [b]) => a.localeCompare(b));
import { cn } from '@/lib/utils';

type Paise = number;
type Tab = 't5018' | 'nr4' | 'cca' | 'gifi' | 'schedule1';
const TABS: Tab[] = ['t5018', 'nr4', 'cca', 'gifi', 'schedule1'];

interface T5018 {
  year: number; period: { from: string; to: string }; dueDate: string; construction: boolean; periodKind: 'calendar' | 'fiscal';
  slips: { contactId: string; name: string; identifier: string | null; identifierKind: string | null; address: string | null; box22: Paise; beforeTaxPaise: Paise; reportable: boolean; documents: number; problems: string[] }[];
  summary: { line80Slips: number; line82Total: Paise };
}
interface Nr4 {
  year: number; nrAccount: string | null; dueDate: string;
  slips: { contactId: string; name: string; countryCode: string; recipientType: number | null; incomeCode: string; incomeLabel: string; box16: Paise; box17: Paise; ratePct: number; documents: number; problems: string[] }[];
  months: { period: string; dueDate: string; withheldPaise: Paise; paid: { amountPaise: Paise; paidOn: string } | null }[];
  summary: { slips: number; grossPaise: Paise; withheldPaise: Paise; remittedPaise: Paise; balancePaise: Paise };
}
interface Cca {
  year: number; period: { from: string; to: string };
  rows: { classCode: string; label: string; ratePct: number; openingPaise: Paise; additionsPaise: Paise; proceedsPaise: Paise; uccBeforePaise: Paise; basePaise: Paise; firstYearNote: string; ccaPaise: Paise; recapturePaise: Paise; terminalLossPaise: Paise; closingPaise: Paise; assets: { tagNo: string; name: string; costPaise: Paise; availableOn: string }[]; notes: string[] }[];
  totals: { ccaPaise: Paise; recapturePaise: Paise; terminalLossPaise: Paise; closingPaise: Paise };
  unclassed: string[];
}
interface GifiLine { code: string; name: string; amountPaise: Paise; accounts: { accountId?: string; code: string; name: string; amountPaise: Paise }[]; total?: boolean }
interface Gifi { year: number; period: { from: string; to: string }; schedule100: GifiLine[]; schedule125: GifiLine[]; checks: { label: string; ok: boolean; left: Paise; right: Paise }[] }

const money = (p: Paise) => formatINR(p);
const today = () => new Date().toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const sel = 'h-9 rounded-[var(--radius-button)] border border-input bg-surface px-2 text-[13px]';

export default function Page() {
  const country = useAppStore((s) => s.org?.country);
  if (country && country !== 'CA') {
    return (
      <div className="max-w-xl space-y-2 p-2" data-slot="tax-returns-not-canadian">
        <h1 className="text-xl font-semibold">Tax returns</h1>
        <p className="text-sm text-muted-foreground">These are a Canadian company&apos;s year-end returns: T5018, NR4, capital cost allowance and GIFI. This company&apos;s returns are under GST &amp; Taxes.</p>
      </div>
    );
  }
  if (!country) return null;
  return <Suspense fallback={null}><TaxReturns /></Suspense>;
}

function TaxReturns() {
  const params = useSearchParams();
  const router = useRouter();
  const tabOf = (v: string | null): Tab => (TABS.includes(v as Tab) ? (v as Tab) : 't5018');
  const [tab, setTab] = useState<Tab>(() => tabOf(params.get('tab')));
  useEffect(() => { setTab(tabOf(params.get('tab'))); }, [params]);
  const [year, setYear] = useState(new Date().getFullYear());
  const now = new Date().getFullYear();
  return (
    <div className="space-y-4" data-slot="tax-returns">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Tax returns</h1>
          <p className="text-[13px] text-muted-foreground">The year-end returns beside sales tax and payroll, worked out from the books: who to report, what was held back, the capital cost allowance and the T2&apos;s financial schedules.</p>
        </div>
        <select className={cn(sel, 'w-28')} value={year} onChange={(e) => setYear(Number(e.target.value))} aria-label="Year" data-slot="tax-returns-year">
          {[now + 1, now, now - 1, now - 2].map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
      </div>
      <Tabs value={tab} onValueChange={(v) => { setTab(v as Tab); router.replace(`/tax-returns?tab=${v}`); }}>
        <TabsList>
          <TabsTrigger value="t5018">T5018 contract payments</TabsTrigger>
          <TabsTrigger value="nr4">NR4 non-residents</TabsTrigger>
          <TabsTrigger value="cca">CCA (Schedule 8)</TabsTrigger>
          <TabsTrigger value="gifi">GIFI (T2)</TabsTrigger>
          <TabsTrigger value="schedule1" data-slot="tab-schedule1">Schedule 1 &amp; tax</TabsTrigger>
        </TabsList>
        <TabsContent value="t5018"><T5018Tab year={year} /></TabsContent>
        <TabsContent value="nr4"><Nr4Tab year={year} /></TabsContent>
        <TabsContent value="cca"><CcaTab year={year} /></TabsContent>
        <TabsContent value="gifi"><GifiTab year={year} /></TabsContent>
        <TabsContent value="schedule1"><Schedule1Tab year={year} /></TabsContent>
      </Tabs>
    </div>
  );
}

function Problems({ items }: { items: string[] }) {
  if (!items.length) return null;
  return <span className="block text-[11px] text-amber-700 dark:text-amber-400">{items.join(' ')}</span>;
}

// ── T5018 ────────────────────────────────────────────────────────────────────

function T5018Tab({ year }: { year: number }) {
  const data = useApi(() => api.get<T5018>('/api/tax-returns/canada', { view: 't5018', year }), [year]);
  const d = data.data;
  const save = async (patch: Record<string, unknown>) => {
    try { await api.post('/api/tax-returns/canada', { action: 'settings', ...patch }); data.refetch(); } catch (e) { toast.error(errorText(e)); }
  };
  if (!d) return <p className="pt-2 text-sm text-muted-foreground">{data.error ?? 'Working out the return…'}</p>;
  const reported = d.slips.filter((s) => s.reportable);
  const exportCsv = () => downloadCsv(`t5018-${d.period.to}.csv`, [
    ['Recipient', 'Program account number or SIN (box 24)', 'Address', 'Period ending (box 20)', 'Construction subcontractor payments (box 22)'],
    ...reported.map((s) => [s.name, s.identifier ?? '', s.address ?? '', d.period.to, s.box22 / 100]),
  ]);
  return (
    <div className="space-y-3 pt-2">
      <Card className="flex flex-wrap items-center gap-x-6 gap-y-2 p-4 text-[13px]" data-slot="t5018-settings">
        <label className="flex items-center gap-2">
          <input type="checkbox" className="size-3.5 accent-primary" checked={d.construction} onChange={(e) => void save({ construction: e.target.checked })} data-slot="t5018-construction" />
          More than half of this business&apos;s income is from construction
        </label>
        <label className="flex items-center gap-2">Reporting period
          <select className={cn(sel, 'h-8')} value={d.periodKind} onChange={(e) => void save({ t5018Period: e.target.value })} data-slot="t5018-period">
            <option value="calendar">Calendar year</option><option value="fiscal">Fiscal year</option>
          </select>
        </label>
        <span className="text-muted-foreground">Period {d.period.from} to {d.period.to} · file by <span className="font-medium text-foreground" data-slot="t5018-due">{d.dueDate}</span></span>
      </Card>
      {!d.construction && (
        <p className="rounded bg-muted/60 px-3 py-2 text-[13px]" data-slot="t5018-not-construction">
          A T5018 return is filed only by a business whose main income is construction. Tick the box above if that is this business; its flagged subcontractors are listed below either way.
        </p>
      )}
      <div className="flex items-center gap-3">
        <Button variant="outline" size="sm" onClick={exportCsv} disabled={!reported.length} data-slot="t5018-export">Export slips (CSV)</Button>
        <EfileButton kind="t5018" year={year} endpoint="/api/tax-returns/canada" label="T5018 XML for the CRA" disabled={!reported.length} />
        <p className="text-[12px] text-muted-foreground">A subcontractor is flagged on its vendor record (T5018). One is reported when paid more than $500 in the period before GST/HST; box 22 includes GST/HST and PST.</p>
      </div>
      <Card className="overflow-hidden p-0">
        <table className="w-full text-[13px]" data-slot="t5018-slips">
          <thead className="bg-muted/60 text-[11px] uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-3 py-2 text-left">Subcontractor</th><th className="px-3 py-2 text-left">Account no. or SIN (24)</th><th className="px-3 py-2 text-right">Bills</th><th className="px-3 py-2 text-right">Before GST/HST</th><th className="px-3 py-2 text-right">Payments (22)</th><th className="px-3 py-2 text-left">Reported</th></tr>
          </thead>
          <tbody>
            {d.slips.map((s) => (
              <tr key={s.contactId} className="border-t" data-slot="t5018-row">
                <td className="px-3 py-2"><span className="font-medium">{s.name}</span><Problems items={s.reportable ? s.problems : []} /></td>
                <td className="px-3 py-2 font-mono text-[12px]">{s.identifier ?? '—'}</td>
                <td className="px-3 py-2 text-right">{s.documents}</td>
                <td className="px-3 py-2 text-right tabular">{money(s.beforeTaxPaise)}</td>
                <td className="px-3 py-2 text-right tabular">{money(s.box22)}</td>
                <td className="px-3 py-2">{s.reportable ? <span className="text-emerald-700">Yes</span> : <span className="text-muted-foreground">No: $500 or less</span>}</td>
              </tr>
            ))}
            {!d.slips.length && <tr><td colSpan={6} className="px-3 py-4 text-muted-foreground">No vendor is flagged as a construction subcontractor. Tick T5018 on a vendor (Purchases → Vendors → Other Details).</td></tr>}
          </tbody>
          <tfoot className="font-semibold">
            <tr className="border-t"><td className="px-3 py-2" colSpan={4}>T5018 Summary: {d.summary.line80Slips} slip{d.summary.line80Slips === 1 ? '' : 's'} (line 80)</td><td className="px-3 py-2 text-right tabular" data-slot="t5018-total">{money(d.summary.line82Total)}</td><td className="px-3 py-2 text-[11px] font-normal text-muted-foreground">line 82</td></tr>
          </tfoot>
        </table>
      </Card>
    </div>
  );
}

// ── NR4 ──────────────────────────────────────────────────────────────────────

function Nr4Tab({ year }: { year: number }) {
  const data = useApi(() => api.get<Nr4>('/api/tax-returns/canada', { view: 'nr4', year }), [year]);
  const allBanks = useAppStore((s) => s.bankAccounts);
  const banks = useMemo(() => allBanks.filter((b) => b.kind === 'bank' && !b.isArchived), [allBanks]);
  const [account, setAccount] = useState<string | null>(null);
  const d = data.data;
  if (!d) return <p className="pt-2 text-sm text-muted-foreground">{data.error ?? 'Working out the return…'}</p>;
  const nr = account ?? d.nrAccount ?? '';
  const post = async (bodyJson: Record<string, unknown>, ok: string) => {
    try { await api.post('/api/tax-returns/canada', bodyJson); toast.success(ok); setAccount(null); data.refetch(); } catch (e) { toast.error(errorText(e)); }
  };
  const remit = (period: string) => {
    const bank = banks[0];
    if (!bank) { toast.error('Add a bank account first (Banking).'); return; }
    const paidOn = prompt(`Paid on (yyyy-mm-dd), from ${bank.name}:`, today());
    if (paidOn) void post({ action: 'remit-nr4', period, bankAccountId: Number(bank.id), paidOn }, 'Remittance recorded');
  };
  const exportCsv = () => downloadCsv(`nr4-${year}.csv`, [
    ['Recipient', 'Year (10)', 'Recipient code (11)', 'Country (12)', 'Income code (14)', 'Currency (15)', 'Gross income (16)', 'Non-resident tax withheld (17)'],
    ...d.slips.map((s) => [s.name, year, s.recipientType ?? '', s.countryCode, s.incomeCode, 'CAD', s.box16 / 100, s.box17 / 100]),
  ]);
  const S = d.summary;
  return (
    <div className="space-y-3 pt-2">
      <Card className="flex flex-wrap items-center gap-3 p-4 text-[13px]" data-slot="nr4-settings">
        <label className="flex items-center gap-2">Non-resident account number
          <Input className="h-8 w-36 font-mono" value={nr} placeholder="NRA123456" onChange={(e) => setAccount(e.target.value.toUpperCase())} data-slot="nr4-account" />
        </label>
        {account !== null && account !== (d.nrAccount ?? '') && <Button size="sm" variant="outline" onClick={() => void post({ action: 'settings', nrAccount: account || null }, 'Account number saved')}>Save</Button>}
        <span className="text-muted-foreground">NR4 slips and the NR4 Summary for {year} are filed by <span className="font-medium text-foreground" data-slot="nr4-due">{d.dueDate}</span>. Part XIII tax is 25% unless a treaty lowers it, and is remitted by the 15th of the month after payment.</span>
      </Card>
      <div className="flex items-center gap-3">
        <Button variant="outline" size="sm" onClick={exportCsv} disabled={!d.slips.length} data-slot="nr4-export">Export slips (CSV)</Button>
        <EfileButton kind="nr4" year={year} endpoint="/api/tax-returns/canada" label="NR4 XML for the CRA" disabled={!d.slips.length} />
        <p className="text-[12px] text-muted-foreground">A non-resident vendor carries its NR4 income code and rate (Purchases → Vendors → Other Details); each bill or expense paid to it holds the tax back.</p>
      </div>
      <Card className="overflow-hidden p-0">
        <table className="w-full text-[13px]" data-slot="nr4-slips">
          <thead className="bg-muted/60 text-[11px] uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-3 py-2 text-left">Recipient</th><th className="px-3 py-2 text-left">Type (11)</th><th className="px-3 py-2 text-left">Country (12)</th><th className="px-3 py-2 text-left">Income (14)</th><th className="px-3 py-2 text-right">Gross (16)</th><th className="px-3 py-2 text-right">Rate</th><th className="px-3 py-2 text-right">Tax withheld (17)</th></tr>
          </thead>
          <tbody>
            {d.slips.map((s) => (
              <tr key={`${s.contactId}${s.incomeCode}`} className="border-t" data-slot="nr4-row">
                <td className="px-3 py-2"><span className="font-medium">{s.name}</span><Problems items={s.problems} /></td>
                <td className="px-3 py-2">{s.recipientType ? `${s.recipientType} · ${NR4_RECIPIENT_TYPES.find((t) => t.code === s.recipientType)?.label.split(' (')[0]}` : '—'}</td>
                <td className="px-3 py-2">{s.countryCode || '—'}</td>
                <td className="px-3 py-2">{s.incomeCode} · {s.incomeLabel}</td>
                <td className="px-3 py-2 text-right tabular">{money(s.box16)}</td>
                <td className="px-3 py-2 text-right">{s.ratePct}%</td>
                <td className="px-3 py-2 text-right tabular">{money(s.box17)}</td>
              </tr>
            ))}
            {!d.slips.length && <tr><td colSpan={7} className="px-3 py-4 text-muted-foreground">No Part XIII tax was held back in {year}.</td></tr>}
          </tbody>
          {d.slips.length > 0 && (
            <tfoot className="font-semibold"><tr className="border-t"><td className="px-3 py-2" colSpan={4}>NR4 Summary: {S.slips} slip{S.slips === 1 ? '' : 's'}</td><td className="px-3 py-2 text-right tabular">{money(S.grossPaise)}</td><td /><td className="px-3 py-2 text-right tabular" data-slot="nr4-withheld">{money(S.withheldPaise)}</td></tr></tfoot>
          )}
        </table>
      </Card>
      {d.months.length > 0 && (
        <Card className="overflow-hidden p-0">
          <table className="w-full text-[13px]" data-slot="nr4-months">
            <thead className="bg-muted/60 text-[11px] uppercase tracking-wide text-muted-foreground"><tr><th className="px-3 py-2 text-left">Month paid</th><th className="px-3 py-2 text-left">Remit by</th><th className="px-3 py-2 text-right">Part XIII tax</th><th className="px-3 py-2 text-left">Remitted</th></tr></thead>
            <tbody>
              {d.months.map((m) => {
                const late = !m.paid && m.dueDate < today();
                return (
                  <tr key={m.period} className="border-t" data-slot="nr4-month">
                    <td className="px-3 py-2">{m.period}</td>
                    <td className={cn('px-3 py-2', late && 'font-medium text-destructive')}>{m.dueDate}{late ? ' · overdue' : ''}</td>
                    <td className="px-3 py-2 text-right tabular">{money(m.withheldPaise)}</td>
                    <td className="px-3 py-2">{m.paid ? <span className="text-emerald-700">{m.paid.paidOn}</span> : <Button size="sm" variant="outline" onClick={() => remit(m.period)} data-slot="nr4-remit">Record payment</Button>}</td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot><tr className="border-t font-semibold"><td className="px-3 py-2" colSpan={2}>Remitted {money(S.remittedPaise)} of {money(S.withheldPaise)}</td><td className="px-3 py-2 text-right tabular" data-slot="nr4-balance">{money(S.balancePaise)}</td><td className="px-3 py-2 text-[11px] font-normal text-muted-foreground">still to remit</td></tr></tfoot>
          </table>
        </Card>
      )}
    </div>
  );
}

// ── CCA ──────────────────────────────────────────────────────────────────────

function CcaTab({ year }: { year: number }) {
  const data = useApi(() => api.get<Cca>('/api/tax-returns/canada', { view: 'cca', year }), [year]);
  const [cls, setCls] = useState('8');
  const [ucc, setUcc] = useState('');
  const d = data.data;
  if (!d) return <p className="pt-2 text-sm text-muted-foreground">{data.error ?? 'Working out the schedule…'}</p>;
  const setOpening = async () => {
    try {
      await api.post('/api/tax-returns/canada', { action: 'cca-opening', classCode: cls, taxYear: year, openingPaise: toPaise(ucc || '0') });
      toast.success(`Opening UCC of class ${cls} set`);
      setUcc('');
      data.refetch();
    } catch (e) { toast.error(errorText(e)); }
  };
  const exportCsv = () => downloadCsv(`schedule-8-cca-${year}.csv`, [
    ['Class', 'Description', 'UCC at start (2)', 'Additions (3)', 'Proceeds of dispositions (5)', 'UCC before CCA', 'Rate %', 'CCA', 'Recapture', 'Terminal loss', 'UCC at end'],
    ...d.rows.map((r) => [r.classCode, r.label, r.openingPaise / 100, r.additionsPaise / 100, r.proceedsPaise / 100, r.uccBeforePaise / 100, r.ratePct, r.ccaPaise / 100, r.recapturePaise / 100, r.terminalLossPaise / 100, r.closingPaise / 100]),
  ]);
  return (
    <div className="space-y-3 pt-2">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" size="sm" onClick={exportCsv} disabled={!d.rows.length} data-slot="cca-export">Export Schedule 8 (CSV)</Button>
        <p className="text-[12px] text-muted-foreground">Tax year {d.period.from} to {d.period.to}. Additions and disposals come from the fixed-asset register (Accountant → Fixed Assets); a class&apos;s CCA class and rate are set on the asset class. CCA is a maximum: a smaller claim can be made on the return.</p>
      </div>
      {d.unclassed.length > 0 && (
        <p className="flex items-start gap-2 rounded bg-amber-500/10 px-3 py-2 text-[12px] text-amber-800 dark:text-amber-300" data-slot="cca-unclassed"><AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          No CCA class on: {d.unclassed.join(', ')}. Set the class number (for example 8 or 50) as the income-tax block of the asset class; its assets are left out until then.
        </p>
      )}
      <Card className="overflow-x-auto p-0">
        <table className="w-full min-w-[1000px] text-[13px]" data-slot="cca-schedule">
          <thead className="bg-muted/60 text-[11px] uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-3 py-2 text-left">Class</th><th className="px-3 py-2 text-right">UCC at start</th><th className="px-3 py-2 text-right">Additions</th><th className="px-3 py-2 text-right">Proceeds</th><th className="px-3 py-2 text-right">Rate</th><th className="px-3 py-2 text-right">CCA</th><th className="px-3 py-2 text-right">Recapture</th><th className="px-3 py-2 text-right">Terminal loss</th><th className="px-3 py-2 text-right">UCC at end</th></tr>
          </thead>
          <tbody>
            {d.rows.map((r) => (
              <tr key={r.classCode} className="border-t align-top" data-slot="cca-row" data-class={r.classCode}>
                <td className="px-3 py-2"><span className="font-medium">Class {r.classCode}</span> <span className="text-muted-foreground">{r.label}</span>
                  {r.assets.map((a) => <span key={a.tagNo} className="block text-[11px] text-muted-foreground">+ {a.name} ({a.tagNo}), available {a.availableOn}</span>)}
                  {r.firstYearNote && <span className="block text-[11px] text-muted-foreground">First year: {r.firstYearNote}</span>}
                  {r.notes.map((n) => <span key={n} className="block text-[11px] text-amber-700">{n}</span>)}
                </td>
                <td className="px-3 py-2 text-right tabular">{money(r.openingPaise)}</td>
                <td className="px-3 py-2 text-right tabular">{money(r.additionsPaise)}</td>
                <td className="px-3 py-2 text-right tabular">{money(r.proceedsPaise)}</td>
                <td className="px-3 py-2 text-right">{r.ratePct}%</td>
                <td className="px-3 py-2 text-right font-medium tabular" data-slot="cca-amount">{money(r.ccaPaise)}</td>
                <td className="px-3 py-2 text-right tabular">{r.recapturePaise ? money(r.recapturePaise) : '—'}</td>
                <td className="px-3 py-2 text-right tabular">{r.terminalLossPaise ? money(r.terminalLossPaise) : '—'}</td>
                <td className="px-3 py-2 text-right tabular">{money(r.closingPaise)}</td>
              </tr>
            ))}
            {!d.rows.length && <tr><td colSpan={9} className="px-3 py-4 text-muted-foreground">No depreciable property yet. Add assets under Accountant → Fixed Assets, or enter a class&apos;s opening UCC below.</td></tr>}
          </tbody>
          {d.rows.length > 0 && (
            <tfoot className="font-semibold"><tr className="border-t"><td className="px-3 py-2" colSpan={5}>Total</td><td className="px-3 py-2 text-right tabular" data-slot="cca-total">{money(d.totals.ccaPaise)}</td><td className="px-3 py-2 text-right tabular">{money(d.totals.recapturePaise)}</td><td className="px-3 py-2 text-right tabular">{money(d.totals.terminalLossPaise)}</td><td className="px-3 py-2 text-right tabular">{money(d.totals.closingPaise)}</td></tr></tfoot>
          )}
        </table>
      </Card>
      <Card className="flex flex-wrap items-end gap-3 p-4 text-[13px]" data-slot="cca-opening">
        <label className="space-y-1"><span className="block text-muted-foreground">Opening UCC for {year}: class</span>
          <select className={cn(sel, 'w-72')} value={cls} onChange={(e) => setCls(e.target.value)} data-slot="cca-opening-class">{CCA_CLASSES.map((c) => <option key={c.code} value={c.code}>{c.code} · {c.ratePct}% · {c.label}</option>)}</select>
        </label>
        <label className="space-y-1"><span className="block text-muted-foreground">Undepreciated capital cost</span>
          <Input className="w-40" inputMode="decimal" value={ucc} placeholder="0.00" onChange={(e) => setUcc(e.target.value)} data-slot="cca-opening-amount" />
        </label>
        <Button variant="outline" onClick={() => void setOpening()} data-slot="cca-opening-save">Set</Button>
        <p className="w-full text-[12px] text-muted-foreground">For property owned before these books began: the UCC from last year&apos;s Schedule 8. Later years open with the balance this schedule works out.</p>
      </Card>
    </div>
  );
}

// ── GIFI ─────────────────────────────────────────────────────────────────────

function GifiTab({ year }: { year: number }) {
  const data = useApi(() => api.get<Gifi>('/api/tax-returns/canada', { view: 'gifi', year }), [year]);
  const [open, setOpen] = useState<string | null>(null);
  const d = data.data;
  if (!d) return <p className="pt-2 text-sm text-muted-foreground">{data.error ?? 'Working out the schedules…'}</p>;
  /** Report an account under another GIFI item. */
  const move = async (accountId: string, gifiCode: string) => {
    try {
      await api.post('/api/tax-returns/canada', { action: 'gifi-code', accountId: Number(accountId), gifiCode });
      toast.success(`Reported under ${gifiCode} from now on`);
      data.refetch();
    } catch (e) { toast.error(errorText(e)); }
  };
  const exportFile = () => downloadCsv(`gifi-${year}.csv`, [...d.schedule100, ...d.schedule125].filter((l) => l.amountPaise !== 0 || l.total).map((l) => [l.code, Math.round(l.amountPaise / 100)]));
  const table = (title: string, lines: GifiLine[], slot: string) => (
    <Card className="overflow-hidden p-0">
      <p className="border-b bg-muted/60 px-3 py-2 text-[12px] font-semibold uppercase tracking-wide">{title}</p>
      <table className="w-full text-[13px]" data-slot={slot}>
        <tbody>
          {lines.map((l, i) => (
            <FragmentRow key={`${l.code}-${i}`} line={l} open={open === `${slot}${l.code}`} toggle={() => setOpen(open === `${slot}${l.code}` ? null : `${slot}${l.code}`)} move={move} />
          ))}
        </tbody>
      </table>
    </Card>
  );
  return (
    <div className="space-y-3 pt-2">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" size="sm" onClick={exportFile} data-slot="gifi-export">Export GIFI (code, amount)</Button>
        <p className="text-[12px] text-muted-foreground">Tax year {d.period.from} to {d.period.to}. The T2 return is filed with certified tax software, which takes these figures (whole dollars). Click an item to see the accounts in it, and to report an account under another item.</p>
      </div>
      <div className="space-y-1.5">
        {d.checks.map((c) => (
          <p key={c.label} className={cn('flex items-start gap-2 rounded px-3 py-2 text-[13px]', c.ok ? 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-300' : 'bg-destructive/10 text-destructive')} data-slot="gifi-check">
            {c.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0" /> : <AlertTriangle className="mt-0.5 size-4 shrink-0" />}
            <span>{c.ok ? c.label : `${c.label}: ${money(c.left)} against ${money(c.right)}.`}</span>
          </p>
        ))}
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        {table('Schedule 100 · balance sheet', d.schedule100, 'gifi-100')}
        {table('Schedule 125 · income statement', d.schedule125, 'gifi-125')}
      </div>
    </div>
  );
}

function FragmentRow({ line, open, toggle, move }: { line: GifiLine; open: boolean; toggle: () => void; move: (accountId: string, gifiCode: string) => void }) {
  return (
    <>
      <tr className={cn('border-b last:border-0', line.total ? 'bg-muted/40 font-semibold' : 'cursor-pointer hover:bg-muted/30')} onClick={line.total ? undefined : toggle} data-slot="gifi-line" data-code={line.code}>
        <td className="w-16 px-3 py-1.5 font-mono text-[12px] text-muted-foreground">{line.code}</td>
        <td className="px-3 py-1.5">{line.name}</td>
        <td className="w-40 px-3 py-1.5 text-right tabular">{money(line.amountPaise)}</td>
      </tr>
      {open && line.accounts.map((a, i) => (
        <tr key={i} className="border-b bg-muted/20 text-[12px] text-muted-foreground">
          <td />
          <td className="px-3 py-1 pl-8">
            {a.code ? `${a.code} · ` : ''}{a.name}
            {a.accountId && (
              <select className="ml-2 h-6 max-w-[220px] rounded border border-input bg-surface px-1 text-[11px]" value={line.code} aria-label={`GIFI item for ${a.name}`}
                onChange={(e) => move(a.accountId!, e.target.value)} onClick={(e) => e.stopPropagation()} data-slot="gifi-move">
                {GIFI_ITEMS.map(([c, n]) => <option key={c} value={c}>{c} · {n}</option>)}
              </select>
            )}
          </td>
          <td className="px-3 py-1 text-right tabular">{money(a.amountPaise)}</td>
        </tr>
      ))}
    </>
  );
}
