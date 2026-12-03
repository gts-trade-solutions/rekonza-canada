'use client';

// FINTRAC large cash transaction reports (migration 147): each day a payer
// paid $10,000 or more in cash, when its report is due (15 calendar days), the
// report made for it with FINTRAC's reference, and receipts kept just under
// the threshold, for a person to consider (lib/server/services/fintrac.ts).

import { useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { AlertTriangle } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { usePermission } from '@/lib/store/hooks';
import { formatINR } from '@/lib/money';
import { dayLabel } from '@/lib/date-range';
import { cn } from '@/lib/utils';

type Paise = number;
interface Row {
  contactId: string; contact: string; date: string; amountPaise: Paise; payments: { id: string; number: string; amountPaise: Paise }[]; single: boolean;
  dueBy: string; overdue: boolean; report: { id: string; reportedOn: string; reference: string; notes: string | null; by: string | null; keepUntil: string } | null;
}
interface Register {
  from: string; to: string; settings: { sector: string; reportingEntity: boolean }; sectors: { value: string; label: string }[];
  threshold: Paise; days: number; keepYears: number; rows: Row[];
  hints: { contactId: string; contact: string; from: string; to: string; count: number; amountPaise: Paise; payments: string[] }[];
  summary: { cashReceipts: number; cashPaise: Paise; toReport: number; overdue: number; reported: number };
}

const today = () => new Date().toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');

export default function FintracPage() {
  const canEdit = usePermission('accountant', 'edit');
  const [range, setRange] = useState<{ from?: string; to?: string }>({});
  const data = useApi(() => api.get<Register>('/api/fintrac', range), [range.from, range.to]);
  const [reporting, setReporting] = useState<{ key: string; reportedOn: string; reference: string; notes: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const d = data.data;
  const post = async (payload: Record<string, unknown>, ok: string) => {
    setBusy(true);
    try { await api.post('/api/fintrac', payload); toast.success(ok); data.refetch(); return true; } catch (e) { toast.error('Not done', { description: errorText(e) }); return false; } finally { setBusy(false); }
  };
  return (
    <div className="space-y-4" data-slot="fintrac-page">
      <div>
        <h1 className="text-[22px] font-semibold">FINTRAC Cash Reports</h1>
        <p className="max-w-3xl text-[13px] text-muted-foreground">
          A reporting entity reports to FINTRAC each receipt of $10,000 or more in cash, and several from the same payer within 24 hours that add up to it,
          within 15 calendar days, and keeps the report and its records at least five years. The register is worked out from payments received in cash
          (mode Cash, or into a cash account); the 24 hours are the calendar day of the payment.
        </p>
      </div>

      {d && (
        <Card className="flex flex-wrap items-end gap-4 p-4 text-[13px]" data-slot="fintrac-settings">
          <label className="space-y-1">
            <span className="block text-[11px] font-medium uppercase tracking-wide text-muted-foreground">This business is</span>
            <select className="h-9 rounded-md border bg-background px-2 text-[13px]" value={d.settings.sector} disabled={!canEdit || busy} data-slot="fintrac-sector"
              onChange={(e) => void post({ action: 'settings', sector: e.target.value }, 'Saved')}>
              {d.sectors.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </label>
          <label className="space-y-1">
            <span className="block text-[11px] font-medium uppercase tracking-wide text-muted-foreground">From</span>
            <Input type="date" className="h-9 w-40" value={range.from ?? d.from} onChange={(e) => setRange({ ...range, from: e.target.value })} />
          </label>
          <label className="space-y-1">
            <span className="block text-[11px] font-medium uppercase tracking-wide text-muted-foreground">To</span>
            <Input type="date" className="h-9 w-40" value={range.to ?? d.to} onChange={(e) => setRange({ ...range, to: e.target.value })} />
          </label>
          <div className="ml-auto grid grid-cols-2 gap-x-6 gap-y-0.5 text-[12.5px]" data-slot="fintrac-summary">
            <span className="text-muted-foreground">Cash received</span><span className="text-right tabular">{d.summary.cashReceipts} · {formatINR(d.summary.cashPaise)}</span>
            <span className="text-muted-foreground">Days to report</span><span className={cn('text-right tabular', d.summary.overdue > 0 && 'text-destructive')}>{d.summary.toReport}{d.summary.overdue ? ` (${d.summary.overdue} late)` : ''}</span>
            <span className="text-muted-foreground">Reported</span><span className="text-right tabular">{d.summary.reported}</span>
          </div>
          {!d.settings.reportingEntity && (
            <p className="basis-full text-[12px] text-muted-foreground" data-slot="fintrac-not-entity">
              Set as not a reporting entity: the register is shown for information. Most businesses that are not in a FINTRAC sector do not file these reports.
            </p>
          )}
        </Card>
      )}

      {d && (
        <Card className="overflow-x-auto p-0">
          <table className="w-full text-[12.5px]" data-slot="fintrac-register">
            <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground">
              <tr><th className="px-3 py-2 text-left">Day</th><th className="px-3 py-2 text-left">Payer</th><th className="px-3 py-2 text-left">Receipts</th><th className="px-3 py-2 text-right">Cash</th><th className="px-3 py-2 text-left">Report</th></tr>
            </thead>
            <tbody>
              {d.rows.map((r) => {
                const key = `${r.contactId}|${r.date}`;
                return (
                  <tr key={key} className="border-t align-top" data-slot="fintrac-row" data-reported={r.report ? '1' : '0'}>
                    <td className="px-3 py-2 whitespace-nowrap">{dayLabel(r.date)}</td>
                    <td className="px-3 py-2">{r.contact}<span className="block text-[11px] text-muted-foreground">{r.single ? 'One receipt of $10,000 or more' : `${r.payments.length} receipts in the day add up to $10,000 or more`}</span></td>
                    <td className="px-3 py-2 text-[11.5px]">{r.payments.map((p) => `${p.number} ${formatINR(p.amountPaise)}`).join(' · ')}</td>
                    <td className="px-3 py-2 text-right tabular">{formatINR(r.amountPaise)}</td>
                    <td className="px-3 py-2">
                      {r.report ? (
                        <span className="text-[12px]">
                          <Badge variant="outline" className="border-emerald-500/40 text-[10px]">Reported {dayLabel(r.report.reportedOn)}</Badge>{' '}
                          <span className="font-mono">{r.report.reference}</span>
                          <span className="block text-[11px] text-muted-foreground">Kept until {dayLabel(r.report.keepUntil)}{r.report.by ? ` · by ${r.report.by}` : ''}</span>
                        </span>
                      ) : reporting?.key === key ? (
                        <span className="flex flex-wrap items-center gap-1" data-slot="fintrac-report-form">
                          <Input type="date" className="h-8 w-36 text-xs" value={reporting.reportedOn} onChange={(e) => setReporting({ ...reporting, reportedOn: e.target.value })} aria-label="Reported on" />
                          <Input className="h-8 w-40 text-xs" placeholder="FINTRAC reference" value={reporting.reference} onChange={(e) => setReporting({ ...reporting, reference: e.target.value })} aria-label="Reference" />
                          <Button size="xs" disabled={busy || !reporting.reference.trim()} data-slot="fintrac-report-save"
                            onClick={() => void post({ action: 'report', contactId: r.contactId, date: r.date, reportedOn: reporting.reportedOn, reference: reporting.reference, notes: reporting.notes || null }, 'Report recorded').then((ok) => ok && setReporting(null))}>Save</Button>
                          <Button size="xs" variant="ghost" onClick={() => setReporting(null)}>Cancel</Button>
                        </span>
                      ) : (
                        <span className="flex flex-wrap items-center gap-1">
                          <Badge variant="outline" className={cn('text-[10px]', r.overdue ? 'border-destructive/40 text-destructive' : 'border-amber-500/50')}>{r.overdue ? 'Late: was due' : 'Due by'} {dayLabel(r.dueBy)}</Badge>
                          {canEdit && <Button size="xs" variant="outline" data-slot="fintrac-report" onClick={() => setReporting({ key, reportedOn: today(), reference: '', notes: '' })}>Record report</Button>}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
              {!d.rows.length && <tr><td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">No day with $10,000 or more in cash from one payer in this period.</td></tr>}
            </tbody>
          </table>
        </Card>
      )}

      {d && d.hints.length > 0 && (
        <Card className="space-y-2 border-amber-500/40 bg-amber-500/5 p-4" data-slot="fintrac-hints">
          <p className="flex items-center gap-2 text-sm font-medium"><AlertTriangle className="size-4 text-amber-600" />Cash kept just under $10,000</p>
          <p className="text-[12px] text-muted-foreground">
            Several cash receipts of $8,000 to $9,999.99 from one payer within seven days, none reaching the threshold in a day. It may be innocent.
            If you have reasonable grounds to suspect money laundering or terrorist financing, a suspicious transaction report has no threshold and is sent as soon as practicable. Only a person can make that call.
          </p>
          <ul className="space-y-1 text-[12.5px]">
            {d.hints.map((h) => (
              <li key={`${h.contactId}-${h.from}`} data-slot="fintrac-hint">
                <span className="font-medium">{h.contact}</span>: {h.count} receipts, {formatINR(h.amountPaise)}, {dayLabel(h.from)} to {dayLabel(h.to)} ({h.payments.join(', ')})
              </li>
            ))}
          </ul>
        </Card>
      )}
      <p className="text-[11.5px] text-muted-foreground">
        Reports are made in FINTRAC&apos;s own system (FWR or batch); record each one&apos;s reference here. Cash is a payment received with mode Cash or into a cash account under <Link className="text-link hover:underline" href="/banking">Banking</Link>.
      </p>
    </div>
  );
}
