'use client';

// Official donation receipts (migration 168; Income Tax Regulations 3501):
// serially numbered, the donor, the day the gift was received, its amount,
// any advantage and the eligible amount; issued, cancelled or replaced,
// never deleted (lib/server/services/npo.ts).

import { useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Plus, Printer } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, MoneyInput } from '@/components/shared/form-bits';
import { ContactPicker } from '@/components/forms/quick-create';
import { downloadCsv } from '@/components/shared/report-shell';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { usePermission } from '@/lib/store/hooks';
import { formatINR } from '@/lib/money';
import { dayLabel } from '@/lib/date-range';
import { cn } from '@/lib/utils';

interface Receipt {
  id: string; number: string; donorId: string; donor: string; receivedOn: string; issuedOn: string; kind: 'cash' | 'in_kind'; amountPaise: number; advantagePaise: number; eligiblePaise: number;
  description: string | null; appraiser: string | null; fund: string | null; fundId: string | null; payment: { id: string; number: string } | null; placeIssued: string | null;
  status: 'issued' | 'cancelled' | 'replaced'; replaces: string | null; cancelReason: string | null; issuedBy: string | null;
}
interface Fund { id: string; name: string; isActive: boolean }
const today = () => new Date().toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const sel = 'h-9 w-full rounded-[var(--radius-button)] border border-input bg-surface px-2 text-[13px]';

export default function ReceiptsPage() {
  const canCreate = usePermission('accountant', 'create');
  const [year, setYear] = useState(Number(today().slice(0, 4)));
  const data = useApi(() => api.get<{ receipts: Receipt[] }>('/api/npo', { view: 'receipts', year }), [year]);
  const funds = useApi(() => api.get<{ funds: Fund[] }>('/api/npo', { view: 'funds' }), []);
  const [issuing, setIssuing] = useState<{ replaces: Receipt | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const rows = data.data?.receipts ?? [];
  const issued = rows.filter((r) => r.status === 'issued');
  const cancel = async (r: Receipt) => {
    const reason = window.prompt(`Cancel receipt ${r.number}? Say why. It is kept, marked cancelled; ask the donor to destroy their copy.`);
    if (!reason?.trim()) return;
    setBusy(true);
    try { await api.post('/api/npo', { action: 'cancel', id: r.id, reason }); toast.success(`${r.number} cancelled`); data.refetch(); } catch (e) { toast.error('Not cancelled', { description: errorText(e) }); } finally { setBusy(false); }
  };
  const exportCsv = () => downloadCsv(`donation-receipts-${year}.csv`, [
    ['Receipt', 'Donor', 'Received', 'Issued', 'Kind', 'Amount', 'Advantage', 'Eligible', 'Fund', 'Status', 'Replaces'],
    ...rows.map((r) => [r.number, r.donor, r.receivedOn, r.issuedOn, r.kind, r.amountPaise / 100, r.advantagePaise / 100, r.eligiblePaise / 100, r.fund ?? '', r.status, r.replaces ?? '']),
  ]);
  return (
    <div className="space-y-4" data-slot="receipts-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold">Donation Receipts</h1>
          <p className="max-w-3xl text-[13px] text-muted-foreground">
            Official receipts for income tax purposes, numbered in series by year, with the charity&apos;s registration number (Settings → Organization Profile). A receipt is never deleted: one issued in error is cancelled and kept, one with a mistake is replaced by a new one that names it.
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Year"><Input type="number" value={year} onChange={(e) => setYear(Number(e.target.value) || Number(today().slice(0, 4)))} className="w-28" /></Field>
          <Button variant="outline" onClick={exportCsv} disabled={!rows.length}>Export CSV</Button>
          {canCreate && <Button onClick={() => setIssuing({ replaces: null })} data-slot="receipt-new"><Plus className="mr-1 size-3.5" />Issue a receipt</Button>}
        </div>
      </div>
      <Card className="flex flex-wrap gap-6 p-4 text-[13px]" data-slot="receipts-summary">
        <span><span className="text-muted-foreground">Issued in {year}</span> <b>{issued.length}</b></span>
        <span><span className="text-muted-foreground">Eligible amounts</span> <b className="tabular">{formatINR(issued.reduce((t, r) => t + r.eligiblePaise, 0))}</b></span>
        <span><span className="text-muted-foreground">Gifts</span> <b className="tabular">{formatINR(issued.reduce((t, r) => t + r.amountPaise, 0))}</b></span>
      </Card>
      <Card className="overflow-x-auto p-0">
        <table className="w-full min-w-[900px] text-[12.5px]" data-slot="receipts-table">
          <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-3 py-2 text-left">Receipt</th><th className="px-3 py-2 text-left">Donor</th><th className="px-3 py-2 text-left">Gift</th><th className="px-3 py-2 text-right">Amount</th><th className="px-3 py-2 text-right">Advantage</th><th className="px-3 py-2 text-right">Eligible</th><th className="px-3 py-2 text-left">Status</th><th /></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className={cn('border-t align-top', r.status !== 'issued' && 'opacity-70')} data-slot="receipt-row" data-status={r.status}>
                <td className="px-3 py-2 whitespace-nowrap"><span className="font-mono">{r.number}</span><span className="block text-[11px] text-muted-foreground">Received {dayLabel(r.receivedOn)} · issued {dayLabel(r.issuedOn)}</span></td>
                <td className="px-3 py-2">{r.donor}{r.fund && <span className="block text-[11px] text-muted-foreground">{r.fund}</span>}</td>
                <td className="px-3 py-2">{r.kind === 'in_kind' ? `In kind: ${r.description ?? ''}${r.appraiser ? ` (appraised by ${r.appraiser})` : ''}` : r.description ?? 'Cash'}{r.payment && <span className="block text-[11px] text-muted-foreground">{r.payment.number}</span>}</td>
                <td className="px-3 py-2 text-right tabular">{formatINR(r.amountPaise)}</td>
                <td className="px-3 py-2 text-right tabular">{r.advantagePaise ? formatINR(r.advantagePaise) : '—'}</td>
                <td className="px-3 py-2 text-right tabular font-medium">{formatINR(r.eligiblePaise)}</td>
                <td className="px-3 py-2">
                  <Badge variant="outline" className={cn('text-[10px] capitalize', r.status === 'issued' && 'border-emerald-500/40', r.status === 'cancelled' && 'border-destructive/40 text-destructive')}>{r.status}</Badge>
                  {r.replaces && <span className="block text-[11px] text-muted-foreground">Replaces {r.replaces}</span>}
                  {r.cancelReason && <span className="block text-[11px] text-muted-foreground">{r.cancelReason}</span>}
                </td>
                <td className="px-3 py-2 text-right whitespace-nowrap">
                  <Link href={`/npo/receipts/${r.id}/print`} className="inline-flex items-center gap-1 text-[12px] text-link hover:underline" data-slot="receipt-print"><Printer className="size-3.5" />Print</Link>
                  {canCreate && r.status === 'issued' && <>
                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => setIssuing({ replaces: r })}>Replace</Button>
                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => void cancel(r)}>Cancel</Button>
                  </>}
                </td>
              </tr>
            ))}
            {data.data && !rows.length && <tr><td colSpan={8} className="px-3 py-6 text-center text-muted-foreground">No receipt issued in {year}.</td></tr>}
          </tbody>
        </table>
      </Card>
      {issuing && <IssueDialog replaces={issuing.replaces} funds={(funds.data?.funds ?? []).filter((f) => f.isActive)} onClose={() => setIssuing(null)} onDone={() => { setIssuing(null); data.refetch(); }} />}
    </div>
  );
}

function IssueDialog({ replaces, funds, onClose, onDone }: { replaces: Receipt | null; funds: Fund[]; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({
    donorId: replaces?.donorId ?? '', receivedOn: replaces?.receivedOn ?? today(), issuedOn: today(), kind: replaces?.kind ?? 'cash', amount: replaces?.amountPaise ?? 0, advantage: replaces?.advantagePaise ?? 0,
    description: replaces?.description ?? '', appraiser: replaces?.appraiser ?? '', fundId: replaces?.fundId ?? '', placeIssued: replaces?.placeIssued ?? '',
  });
  const [busy, setBusy] = useState(false);
  const eligible = Math.max(0, f.amount - (f.advantage <= f.amount * 0.1 && f.advantage <= 75_00 ? 0 : f.advantage));
  const tooMuch = f.amount > 0 && f.advantage > f.amount * 0.8;
  const save = async () => {
    setBusy(true);
    const receipt = { donorId: f.donorId, receivedOn: f.receivedOn, issuedOn: f.issuedOn || null, kind: f.kind, amountPaise: f.amount, advantagePaise: f.advantage, description: f.description || null, appraiser: f.appraiser || null, fundId: f.fundId || null, placeIssued: f.placeIssued || null };
    try {
      const r = await api.post<{ number: string }>('/api/npo', replaces ? { action: 'replace', id: replaces.id, receipt } : { action: 'issue', receipt });
      toast.success(`Receipt ${r.number} issued`);
      onDone();
    } catch (e) { toast.error('Not issued', { description: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-xl" data-slot="receipt-dialog">
        <DialogHeader><DialogTitle>{replaces ? `Replace receipt ${replaces.number}` : 'Issue a donation receipt'}</DialogTitle><DialogDescription>The donor must be on the books (as a customer). The eligible amount is the gift less any advantage the donor received.</DialogDescription></DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Donor" required className="sm:col-span-2"><ContactPicker kind="customer" value={f.donorId} onChange={(v) => setF({ ...f, donorId: v })} /></Field>
          <Field label="Gift received on"><Input type="date" value={f.receivedOn} onChange={(e) => setF({ ...f, receivedOn: e.target.value })} data-slot="receipt-received" /></Field>
          <Field label="Issued on"><Input type="date" value={f.issuedOn} onChange={(e) => setF({ ...f, issuedOn: e.target.value })} /></Field>
          <Field label="Kind"><select className={sel} value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as 'cash' | 'in_kind' })} data-slot="receipt-kind"><option value="cash">Cash, cheque or transfer</option><option value="in_kind">Gift in kind (property)</option></select></Field>
          <Field label="Fund"><select className={sel} value={f.fundId} onChange={(e) => setF({ ...f, fundId: e.target.value })}><option value="">—</option>{funds.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
          <Field label={f.kind === 'in_kind' ? 'Fair market value' : 'Amount'} required><MoneyInput valuePaise={f.amount} onChangePaise={(v) => setF({ ...f, amount: v })} /></Field>
          <Field label="Advantage received" hint="A dinner, a ticket: its value"><MoneyInput valuePaise={f.advantage} onChangePaise={(v) => setF({ ...f, advantage: v })} /></Field>
          <Field label={f.kind === 'in_kind' ? 'Description of the property' : 'Description'} className="sm:col-span-2"><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} data-slot="receipt-description" /></Field>
          {f.kind === 'in_kind' && <Field label="Appraised by" hint="Name and address of the appraiser, for property over $1,000"><Input value={f.appraiser} onChange={(e) => setF({ ...f, appraiser: e.target.value })} /></Field>}
          <Field label="Place issued"><Input value={f.placeIssued} onChange={(e) => setF({ ...f, placeIssued: e.target.value })} placeholder="Toronto, Ontario" /></Field>
          <p className={cn('sm:col-span-2 text-[13px]', tooMuch && 'text-destructive')} data-slot="receipt-eligible">
            {tooMuch ? 'The advantage is more than 80% of the gift: the CRA treats this as no gift, so no receipt can be issued.' : <>Eligible amount: <b className="tabular">{formatINR(eligible)}</b></>}
          </p>
        </div>
        <DialogFooter><Button variant="ghost" onClick={onClose}>Cancel</Button><Button disabled={busy || !f.donorId || !(f.amount > 0) || tooMuch} onClick={() => void save()} data-slot="receipt-save">Issue</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
