'use client';

// A Canadian company's tax deadlines (lib/server/tax/canada-calendar.ts): the
// GST/HST and QST returns, payroll source deductions, T4 and RL-1 slips, the
// T5018 and NR4 returns and the T2, each with its due date. Remittances show as
// remitted once Payroll records them. Returns are filed with the CRA outside
// Rekonza, so whoever files one marks it filed here; one past its day and not
// marked is shown as not marked filed, never called overdue on a guess.

import { useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { CalendarClock, CheckCircle2, AlertTriangle, Clock, CircleHelp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { ReportShell, downloadCsv } from '@/components/shared/report-shell';
import { EmptyState } from '@/components/shared/empty-state';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { formatINR } from '@/lib/money';
import { useAppStore } from '@/lib/store';
import { usePermission } from '@/lib/store/hooks';
import { today } from '@/lib/selectors';

interface Deadline {
  key: string; title: string; periodLabel: string; dueDate: string;
  status: 'done' | 'overdue' | 'unmarked' | 'due_soon' | 'upcoming'; daysLeft: number; tracked: boolean;
  done: { on: string; reference: string | null } | null;
  amountPaise?: number; note?: string; href: string; area: 'sales_tax' | 'payroll' | 'slips' | 'income_tax';
}
interface DeadlinesResponse { today: string; from: string; to: string; payroll: boolean; rows: Deadline[] }

const dateLabel = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString('en-CA', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const AREA: Record<Deadline['area'], string> = { sales_tax: 'Sales tax', payroll: 'Payroll', slips: 'Slips and returns', income_tax: 'Income tax' };

const shortDay = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString('en-CA', { day: 'numeric', month: 'short', year: 'numeric' });
const doneWord = (d: Deadline) => (d.tracked ? 'Remitted' : 'Filed');

function StatusBadge({ d }: { d: Deadline }) {
  if (d.status === 'done') {
    return (
      <Badge variant="outline" className="gap-1 border-emerald-500/40" title={d.done?.reference ? `Confirmation ${d.done.reference}` : undefined}>
        <CheckCircle2 className="size-3" /> {doneWord(d)} {d.done ? shortDay(d.done.on) : ''}
      </Badge>
    );
  }
  if (d.status === 'unmarked') return <Badge variant="outline" className="gap-1 border-amber-500/50"><CircleHelp className="size-3" /> Not marked filed · due {-d.daysLeft} day{d.daysLeft === -1 ? '' : 's'} ago</Badge>;
  if (d.status === 'overdue') return <Badge variant="destructive" className="gap-1"><AlertTriangle className="size-3" /> Overdue by {-d.daysLeft} day{d.daysLeft === -1 ? '' : 's'}</Badge>;
  if (d.status === 'due_soon') return <Badge variant="secondary" className="gap-1"><Clock className="size-3" /> {d.daysLeft === 0 ? 'Due today' : `Due in ${d.daysLeft} day${d.daysLeft === 1 ? '' : 's'}`}</Badge>;
  return <Badge variant="outline">In {d.daysLeft} days</Badge>;
}

export default function TaxDeadlinesPage() {
  const country = useAppStore((s) => s.org?.country);
  const state = useApi(() => (country === 'CA' ? api.get<DeadlinesResponse>('/api/sales-tax/deadlines') : Promise.resolve(null)), [country]);
  const d = state.data;
  const canMark = usePermission('gst', 'edit');
  const [marking, setMarking] = useState<Deadline | null>(null);
  const overdue = d?.rows.filter((r) => r.status === 'overdue').length ?? 0;
  const unmarked = d?.rows.filter((r) => r.status === 'unmarked').length ?? 0;
  const soon = d?.rows.filter((r) => r.status === 'due_soon').length ?? 0;
  const unfile = async (r: Deadline) => {
    try {
      await api.post('/api/sales-tax/deadlines', { action: 'unfile', key: r.key });
      toast.success(`${r.title} is no longer marked filed`);
      void state.refetch();
    } catch (err) { toast.error((err as Error).message); }
  };

  const exportCsv = () => {
    if (!d) return;
    downloadCsv(`tax-deadlines-${d.today}.csv`, [
      ['What', 'For', 'Due', 'Status', 'Amount'],
      ...d.rows.map((r) => [r.title, r.periodLabel, r.dueDate,
        r.status === 'done' ? `${doneWord(r)} ${r.done?.on ?? ''}${r.done?.reference ? ` (${r.done.reference})` : ''}` : r.status === 'unmarked' ? 'Not marked filed' : r.status.replace('_', ' '),
        r.amountPaise ? (r.amountPaise / 100).toFixed(2) : '']),
    ]);
  };

  return (
    <ReportShell
      title="Tax deadlines"
      description="What the business owes the CRA and Revenu Québec, and by when: GST/HST and QST returns, payroll remittances, slips and the corporation return."
      showRange={false}
      onExport={exportCsv}
    >
      {country && country !== 'CA' ? (
        <Card className="p-5 text-sm text-muted-foreground">These deadlines are a Canadian company’s. Yours are in the <Link className="text-primary underline" href="/gst/compliance-calendar">Compliance Calendar</Link>.</Card>
      ) : state.loading && !d ? (
        <Card className="p-5 text-sm text-muted-foreground">Working out the deadlines…</Card>
      ) : state.error ? (
        <Card className="p-5 text-sm text-destructive">{state.error}</Card>
      ) : !d?.rows.length ? (
        <EmptyState icon={CalendarClock} title="Nothing falls due in the next six months" description="Returns appear here as their periods end, and remittances as pay runs are posted." />
      ) : (
        <div className="space-y-4" data-slot="tax-deadlines">
          <div className="grid gap-3 sm:grid-cols-3">
            <Card className="p-4">
              <p className="text-xs text-muted-foreground">Overdue</p>
              <p className={overdue ? 'text-2xl font-semibold text-destructive' : 'text-2xl font-semibold'}>{overdue}</p>
              {unmarked > 0 && <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-400">and {unmarked} past return{unmarked === 1 ? '' : 's'} not marked filed</p>}
            </Card>
            <Card className="p-4"><p className="text-xs text-muted-foreground">Due within a week</p><p className="text-2xl font-semibold">{soon}</p></Card>
            <Card className="p-4"><p className="text-xs text-muted-foreground">Window</p><p className="text-sm font-medium">{dateLabel(d.from)} to {dateLabel(d.to)}</p></Card>
          </div>
          <Card className="overflow-x-auto p-0">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-2 font-semibold">Due</th>
                  <th className="px-4 py-2 font-semibold">What</th>
                  <th className="px-4 py-2 font-semibold">For</th>
                  <th className="px-4 py-2 text-right font-semibold">Amount</th>
                  <th className="px-4 py-2 font-semibold">Status</th>
                </tr>
              </thead>
              <tbody>
                {d.rows.map((r) => (
                  <tr key={r.key} className="border-b last:border-0 align-top" data-slot="tax-deadline">
                    <td className="whitespace-nowrap px-4 py-2.5">{dateLabel(r.dueDate)}</td>
                    <td className="px-4 py-2.5">
                      <Link href={r.href} className="font-medium text-primary hover:underline">{r.title}</Link>
                      <p className="text-[11px] text-muted-foreground">{AREA[r.area]}{r.note ? ` · ${r.note}` : ''}</p>
                    </td>
                    <td className="px-4 py-2.5">{r.periodLabel}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{r.amountPaise ? formatINR(r.amountPaise) : '—'}</td>
                    <td className="px-4 py-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <StatusBadge d={r} />
                        {canMark && !r.tracked && (r.done
                          ? <button type="button" className="text-[11px] text-muted-foreground underline-offset-2 hover:underline" onClick={() => void unfile(r)} data-slot="unmark-filed">Undo</button>
                          : <Button size="sm" variant="outline" className="h-6 px-2 text-[11px]" onClick={() => setMarking(r)} data-slot="mark-filed">Mark filed</Button>)}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
          <p className="text-xs text-muted-foreground">
            Returns are filed with the CRA and Revenu Québec outside Rekonza, which does not hear back: mark each one filed here, with the confirmation number the CRA gives.
            Remittances show as remitted once recorded under Payroll → Remittances.{!d.payroll && ' Payroll remittances are not shown: your role does not include payroll.'}
          </p>
        </div>
      )}
      {marking && <MarkFiledDialog deadline={marking} onClose={() => setMarking(null)} onDone={() => { setMarking(null); void state.refetch(); }} />}
    </ReportShell>
  );
}

/** Mark a return filed: the day it went in, and the CRA's confirmation number if there is one. */
function MarkFiledDialog({ deadline, onClose, onDone }: { deadline: Deadline; onClose: () => void; onDone: () => void }) {
  const day = today();
  const [filedOn, setFiledOn] = useState(deadline.dueDate < day ? deadline.dueDate : day);
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/sales-tax/deadlines', { action: 'file', key: deadline.key, filedOn, confirmation: confirmation.trim() || null });
      toast.success(`${deadline.title} marked filed`);
      onDone();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent data-slot="mark-filed-dialog">
        <DialogHeader>
          <DialogTitle>Mark filed</DialogTitle>
          <DialogDescription>{deadline.title} · {deadline.periodLabel}, due {shortDay(deadline.dueDate)}.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <label className="block text-sm">
            <span className="mb-1 block text-xs font-medium text-muted-foreground">Filed on</span>
            <Input type="date" value={filedOn} max={day} onChange={(e) => setFiledOn(e.target.value)} data-slot="filed-on" />
          </label>
          <label className="block text-sm">
            <span className="mb-1 block text-xs font-medium text-muted-foreground">Confirmation number (optional)</span>
            <Input value={confirmation} maxLength={40} onChange={(e) => setConfirmation(e.target.value)} placeholder="As the CRA or Revenu Québec gave it" data-slot="filed-confirmation" />
          </label>
          {filedOn > deadline.dueDate && <p className="text-xs text-amber-700 dark:text-amber-400">That is after the due date: the CRA may charge a late-filing penalty and interest.</p>}
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={() => void save()} disabled={busy || !filedOn} data-slot="mark-filed-save">{busy ? 'Saving…' : 'Mark filed'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
