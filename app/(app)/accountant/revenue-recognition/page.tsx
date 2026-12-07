'use client';

// Revenue recognized over time (migration 145): an invoice line for a service
// given over months is spread over its days — moved to Deferred Revenue on
// the invoice date, and recognized month by month (ASC 606, IFRS 15, ASPE
// 3400). The page shows the deferred revenue on a date, current and
// non-current, the next twelve months' recognition, each schedule, and a
// check against the ledger (lib/server/services/revenue-recognition.ts).

import { Fragment, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, CheckCircle2, Plus, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field } from '@/components/shared/form-bits';
import { downloadCsv } from '@/components/shared/report-shell';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { usePermission } from '@/lib/store/hooks';
import { formatINR } from '@/lib/money';
import { dayLabel } from '@/lib/date-range';
import { REVENUE_METHODS, revenueLinesBy, revenuePeriodProblem, type RevenueMethod } from '@/lib/revenue/schedule';
import { cn } from '@/lib/utils';

type Paise = number;
interface Schedule {
  id: string; invoiceId: string; number: string; customer: string; description: string | null; account: string; amountPaise: Paise;
  start: string; end: string; status: 'active' | 'cancelled'; cancelReason: string | null; recognizedPaise: Paise; deferredPaise: Paise; method?: RevenueMethod;
  posted: number; months: number; due: number; lines: { period: string; recognizeOn: string; days: number; amountPaise: Paise; posted: boolean }[];
}
interface Data {
  asOf: string; schedules: Schedule[]; waterfall: { period: string; amountPaise: Paise }[];
  summary: { deferred: Paise; current: Paise; nonCurrent: Paise; recognizedToDate: Paise; ledger: Paise; unposted: number; unpostedPaise: Paise };
  check: { label: string; ok: boolean; books: Paise; schedule: Paise; unposted: number };
}
interface Line { lineId: string; lineNo: number; invoiceId: string; number: string; date: string; customer: string; description: string; amountPaise: Paise; scheduled: boolean }

const money = (p: Paise) => formatINR(p);
const today = () => new Date().toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const monthLabel = (ym: string) => new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });

export default function RevenueRecognitionPage() {
  const canCreate = usePermission('accountant', 'create');
  const [asOf, setAsOf] = useState(today());
  const data = useApi(() => api.get<Data>('/api/revenue-schedules', { view: 'list', asOf }), [asOf]);
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const d = data.data;

  const recognize = async (id?: string) => {
    setBusy(true);
    try {
      const r = await api.post<{ entries: number; amountPaise: Paise }>('/api/revenue-schedules', { action: 'recognize', through: asOf, ...(id ? { id } : {}) });
      toast.success(r.entries ? `Revenue recognized up to ${dayLabel(asOf)}` : 'Nothing was due', { description: r.entries ? `${r.entries} month${r.entries === 1 ? '' : 's'}, ${money(r.amountPaise)}.` : undefined });
      data.refetch();
    } catch (e) { toast.error('Not recognized', { description: errorText(e) }); } finally { setBusy(false); }
  };
  const cancel = async (s: Schedule) => {
    setBusy(true);
    try {
      await api.post('/api/revenue-schedules', { action: 'cancel', id: s.id, reason: 'Cancelled from Revenue Recognition' });
      toast.success(`The schedule on ${s.number} is cancelled`, { description: 'Its entries are reversed; the invoice can change again.' });
      data.refetch();
    } catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };
  const exportCsv = () => d && downloadCsv(`revenue-schedules-${asOf}.csv`, [
    ['Invoice', 'Customer', 'Service', 'Revenue account', 'Amount', 'From', 'To', 'Recognized', 'Deferred', 'Status'],
    ...d.schedules.map((s) => [s.number, s.customer, s.description ?? '', s.account, s.amountPaise / 100, s.start, s.end, s.recognizedPaise / 100, s.deferredPaise / 100, s.status]),
  ]);

  return (
    <div className="space-y-4" data-slot="revenue-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold">Revenue Recognition</h1>
          <p className="max-w-3xl text-[13px] text-muted-foreground">
            Revenue for a service given over months — a maintenance contract, a subscription, a support plan — is earned as it is given. Spread an invoice line over
            its service: its revenue moves to Deferred Revenue on the invoice date and comes back month by month, by the days in each.
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="As of"><Input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value || today())} className="w-40" data-slot="revenue-asof" /></Field>
          <Button variant="outline" onClick={exportCsv} disabled={!d?.schedules.length}>Export CSV</Button>
          {canCreate && <Button variant="outline" onClick={() => recognize()} disabled={busy} data-slot="revenue-recognize"><RefreshCw className="mr-1 size-3.5" />Recognize up to {dayLabel(asOf)}</Button>}
          {canCreate && <Button onClick={() => setAdding(true)} data-slot="revenue-new"><Plus className="mr-1 size-3.5" />Spread an invoice line</Button>}
        </div>
      </div>
      {d && (
        <div className="grid gap-3 lg:grid-cols-[1fr_1.4fr]">
          <Card className="space-y-1 p-4 text-[13px]" data-slot="revenue-summary">
            <p className="font-semibold">Deferred revenue, {dayLabel(d.asOf)}</p>
            <Row label="Recognized within twelve months (current)" v={d.summary.current} />
            <Row label="After twelve months (non-current)" v={d.summary.nonCurrent} />
            <Row label="Deferred revenue" v={d.summary.deferred} strong />
            <Row label="Recognized so far" v={d.summary.recognizedToDate} />
            {d.summary.unposted > 0 && (
              <p className="flex items-center gap-1.5 pt-1 text-[12.5px] text-amber-700 dark:text-amber-400" data-slot="revenue-due">
                <AlertTriangle className="size-3.5" />{d.summary.unposted} month{d.summary.unposted === 1 ? '' : 's'} due and not yet recognized ({money(d.summary.unpostedPaise)}).
              </p>
            )}
            <p className="flex items-center gap-1.5 pt-1 text-[12.5px]" data-slot="revenue-check">
              {d.check.ok ? <CheckCircle2 className="size-3.5 text-emerald-600" /> : <AlertTriangle className="size-3.5 text-amber-600" />}
              {d.check.label}{!d.check.ok && <span className="text-muted-foreground"> — books {money(d.check.books)}, schedules {money(d.check.schedule)}</span>}
            </p>
          </Card>
          <Card className="p-4 text-[13px]" data-slot="revenue-waterfall">
            <p className="mb-2 font-semibold">To be recognized, the next twelve months</p>
            <div className="grid grid-cols-3 gap-x-6 gap-y-1 sm:grid-cols-4">
              {d.waterfall.map((w) => <p key={w.period} className="flex justify-between gap-2"><span className="text-muted-foreground">{monthLabel(w.period)}</span><span className="tabular">{money(w.amountPaise)}</span></p>)}
            </div>
          </Card>
        </div>
      )}
      <Card className="overflow-x-auto p-0">
        <table className="w-full min-w-[1000px] text-[12.5px]" data-slot="revenue-table">
          <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-3 py-2 text-left">Invoice</th><th className="px-3 py-2 text-left">Service</th><th className="px-3 py-2 text-left">Over</th>
              <th className="px-3 py-2 text-right">Amount</th><th className="px-3 py-2 text-right">Recognized</th><th className="px-3 py-2 text-right">Deferred</th><th className="px-3 py-2 text-left">Status</th><th />
            </tr>
          </thead>
          <tbody>
            {(d?.schedules ?? []).map((s) => (
              <Fragment key={s.id}>
                <tr className={cn('cursor-pointer border-t hover:bg-muted/40', s.status === 'cancelled' && 'text-muted-foreground')} onClick={() => setOpen(open === s.id ? null : s.id)} data-slot="revenue-row">
                  <td className="px-3 py-2"><a className="text-link hover:underline" href={`/sales/invoices/${s.invoiceId}`} onClick={(e) => e.stopPropagation()}>{s.number}</a><p className="text-[11.5px] text-muted-foreground">{s.customer}</p></td>
                  <td className="px-3 py-2">{s.description}<p className="text-[11.5px] text-muted-foreground">{s.account}</p></td>
                  <td className="px-3 py-2">{dayLabel(s.start)} – {dayLabel(s.end)}<p className="text-[11.5px] text-muted-foreground">{s.months} months · {s.posted} recognized{s.method === 'months' ? ' · equal monthly' : ''}</p></td>
                  <td className="px-3 py-2 text-right tabular">{money(s.amountPaise)}</td>
                  <td className="px-3 py-2 text-right tabular">{money(s.recognizedPaise)}</td>
                  <td className="px-3 py-2 text-right tabular">{money(s.deferredPaise)}</td>
                  <td className="px-3 py-2">{s.status === 'active' ? (s.due ? <span className="text-amber-700 dark:text-amber-400">{s.due} due</span> : 'Running') : <span title={s.cancelReason ?? ''}>Cancelled</span>}</td>
                  <td className="px-3 py-2 text-right">{canCreate && s.status === 'active' && <Button size="xs" variant="ghost" disabled={busy} onClick={(e) => { e.stopPropagation(); void cancel(s); }}>Cancel</Button>}</td>
                </tr>
                {open === s.id && (
                  <tr key={`${s.id}-lines`} className="bg-muted/20"><td colSpan={8} className="px-3 py-2">
                    <div className="grid grid-cols-2 gap-x-6 gap-y-0.5 text-[12px] sm:grid-cols-4 lg:grid-cols-6" data-slot="revenue-lines">
                      {s.lines.map((l) => (
                        <p key={l.period} className="flex justify-between gap-2"><span className="text-muted-foreground">{monthLabel(l.period)} · {l.days}d</span><span className={cn('tabular', l.posted && 'text-emerald-700 dark:text-emerald-400')}>{money(l.amountPaise)}</span></p>
                      ))}
                    </div>
                  </td></tr>
                )}
              </Fragment>
            ))}
            {d && !d.schedules.length && <tr><td colSpan={8} className="px-3 py-6 text-center text-muted-foreground">No revenue is spread over time yet.</td></tr>}
          </tbody>
        </table>
      </Card>
      {adding && <SpreadDialog onClose={() => setAdding(false)} onDone={() => { setAdding(false); data.refetch(); }} />}
    </div>
  );
}

function Row({ label, v, strong }: { label: string; v: Paise; strong?: boolean }) {
  return <p className={cn('flex justify-between gap-4', strong && 'font-semibold')}><span className={cn(!strong && 'text-muted-foreground')}>{label}</span><span className="tabular">{money(v)}</span></p>;
}

function SpreadDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [search, setSearch] = useState('');
  const lines = useApi(() => api.get<{ lines: Line[] }>('/api/revenue-schedules', { view: 'lines', search }), [search]);
  const [pick, setPick] = useState<Line | null>(null);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [method, setMethod] = useState<RevenueMethod>('days');
  const [busy, setBusy] = useState(false);
  const problem = pick ? revenuePeriodProblem(start, end) : null;
  const months = useMemo(() => (pick && !problem ? revenueLinesBy(method, pick.amountPaise, start, end) : []), [pick, problem, start, end, method]);
  const choose = (l: Line) => {
    setPick(l);
    setStart(l.date);
    // A year of service from the invoice date, to start from.
    const [y, m, dd] = l.date.split('-').map(Number);
    setEnd(new Date(Date.UTC(y + 1, m - 1, dd - 1)).toISOString().slice(0, 10));
  };
  const save = async () => {
    if (!pick || problem) return;
    setBusy(true);
    try {
      const r = await api.post<{ months: number }>('/api/revenue-schedules', { action: 'create', invoiceLineId: pick.lineId, startDate: start, endDate: end, method });
      toast.success(`${pick.number}: spread over ${r.months} months`, { description: 'Its revenue is in Deferred Revenue; recognize it month by month.' });
      onDone();
    } catch (e) { toast.error('Not spread', { description: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-2xl" data-slot="revenue-dialog">
        <DialogHeader>
          <DialogTitle>Spread an invoice line</DialogTitle>
          <DialogDescription>Choose a line of an invoice in the books, and the days its service covers.</DialogDescription>
        </DialogHeader>
        <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search by invoice number or customer" data-slot="revenue-search" />
        <div className="max-h-56 overflow-auto rounded-md border">
          {(lines.data?.lines ?? []).map((l) => (
            <button key={l.lineId} type="button" disabled={l.scheduled} onClick={() => choose(l)} data-slot="revenue-line-option"
              className={cn('flex w-full items-center justify-between gap-3 border-b px-3 py-1.5 text-left text-[12.5px] last:border-0 hover:bg-muted/50 disabled:opacity-50', pick?.lineId === l.lineId && 'bg-primary/10')}>
              <span><b>{l.number}</b> · {l.customer} · {l.description}<span className="block text-[11px] text-muted-foreground">{dayLabel(l.date)} · line {l.lineNo}{l.scheduled ? ' · already spread' : ''}</span></span>
              <span className="tabular">{money(l.amountPaise)}</span>
            </button>
          ))}
          {lines.data && !lines.data.lines.length && <p className="px-3 py-3 text-[12.5px] text-muted-foreground">No invoice in the books matches.</p>}
        </div>
        {pick && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Service from"><Input type="date" value={start} onChange={(e) => setStart(e.target.value)} data-slot="revenue-start" /></Field>
            <Field label="Service to"><Input type="date" value={end} onChange={(e) => setEnd(e.target.value)} data-slot="revenue-end" /></Field>
            <Field label="Spread" hint="By days, or the same amount every month">
              <select value={method} onChange={(e) => setMethod(e.target.value as RevenueMethod)} className="h-9 w-full rounded-[var(--radius-button)] border border-input bg-surface px-2 text-[13px]" data-slot="revenue-method">
                {REVENUE_METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
            </Field>
            <p className="text-[12.5px] sm:col-span-2" data-slot="revenue-preview">
              {problem ? <span className="text-destructive">{problem}</span>
                : <>{money(pick.amountPaise)} over {months.length} months: {months.slice(0, 3).map((m) => `${monthLabel(m.period)} ${money(m.amountCents)}`).join(', ')}{months.length > 3 ? ' …' : ''}</>}
            </p>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={save} disabled={busy || !pick || !!problem} data-slot="revenue-save">{busy ? 'Saving…' : 'Spread it'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
