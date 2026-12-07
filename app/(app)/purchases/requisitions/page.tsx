'use client';

// Purchase requisitions (migration 165): the ask before the order. Someone
// writes down what they need, submits it; whoever may approve purchases
// approves or declines it; an approved one becomes a purchase order
// (lib/server/services/purchase-requisitions.ts).

import { useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Plus, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, MoneyInput } from '@/components/shared/form-bits';
import { ContactPicker } from '@/components/forms/quick-create';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { useAppStore } from '@/lib/store';
import { usePermission } from '@/lib/store/hooks';
import { formatINR } from '@/lib/money';
import { dayLabel } from '@/lib/date-range';
import { cn } from '@/lib/utils';

type Status = 'draft' | 'submitted' | 'approved' | 'rejected' | 'ordered' | 'cancelled';
interface Row {
  id: string; number: string; purpose: string; neededBy: string | null; vendorId: string | null; vendor: string | null; requestedBy: string | null; requestedByUserId: string | null;
  status: Status; estimatedPaise: number; submittedAt: string | null; reviewedBy: string | null; reviewedAt: string | null; reviewNote: string | null;
  order: { id: string; number: string; status: string } | null; notes: string | null; lines: number; createdAt: string;
}
interface Detail extends Row { lines: never; } // the list row's count is replaced by the lines below
interface Line { id?: string; itemId: string | null; description: string; qty: number; uqc: string | null; estimatedRatePaise: number }
interface DetailFull extends Omit<Row, 'lines'> { lines: (Line & { item: string | null; amountPaise: number })[] }

const today = () => new Date().toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const sel = 'h-9 w-full rounded-[var(--radius-button)] border border-input bg-surface px-2 text-[13px]';
const TONE: Record<Status, string> = {
  draft: '', submitted: 'border-amber-500/50', approved: 'border-emerald-500/40', rejected: 'border-destructive/40 text-destructive', ordered: 'border-sky-500/40', cancelled: 'opacity-60',
};
void (null as unknown as Detail);

export default function RequisitionsPage() {
  const canCreate = usePermission('purchases', 'create');
  const canApprove = usePermission('purchases', 'approve');
  const me = useAppStore((s) => s.session?.userId);
  const [status, setStatus] = useState<'open' | 'all'>('open');
  const list = useApi(() => api.get<{ requisitions: Row[] }>('/api/purchase-requisitions', status === 'open' ? { status: 'open' } : {}), [status]);
  const [editing, setEditing] = useState<DetailFull | 'new' | null>(null);
  const [converting, setConverting] = useState<Row | null>(null);
  const [busy, setBusy] = useState(false);
  const rows = list.data?.requisitions ?? [];
  const act = async (payload: Record<string, unknown>, ok: string) => {
    setBusy(true);
    try { const r = await api.post<Record<string, unknown>>('/api/purchase-requisitions', payload); toast.success(ok); list.refetch(); return r; } catch (e) { toast.error('Not done', { description: errorText(e) }); return null; } finally { setBusy(false); }
  };
  const open = async (r: Row) => {
    try { setEditing(await api.get<DetailFull>('/api/purchase-requisitions', { id: r.id })); } catch (e) { toast.error('Could not open it', { description: errorText(e) }); }
  };
  const reject = (r: Row) => { const note = window.prompt(`Decline ${r.number}? Say why, for the person who asked.`); if (note?.trim()) void act({ action: 'reject', id: r.id, note: note.trim() }, 'Declined'); };
  const waiting = rows.filter((r) => r.status === 'submitted');
  return (
    <div className="space-y-4" data-slot="requisitions-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold">Purchase Requisitions</h1>
          <p className="max-w-3xl text-[13px] text-muted-foreground">What someone needs bought, submitted for approval before an order is placed. An approved requisition becomes a <Link className="text-link hover:underline" href="/purchases/purchase-orders">purchase order</Link> with its lines.</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <select className="h-9 rounded-md border bg-background px-2 text-[13px]" value={status} onChange={(e) => setStatus(e.target.value as 'open' | 'all')} aria-label="Show" data-slot="requisitions-filter">
            <option value="open">Open</option><option value="all">All</option>
          </select>
          {canCreate && <Button onClick={() => setEditing('new')} data-slot="requisition-new"><Plus className="mr-1 size-3.5" />New requisition</Button>}
        </div>
      </div>
      {canApprove && waiting.length > 0 && (
        <p className="rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-[13px]" data-slot="requisitions-waiting">{waiting.length} requisition{waiting.length === 1 ? '' : 's'} waiting for approval.</p>
      )}
      <Card className="overflow-x-auto p-0">
        <table className="w-full min-w-[960px] text-[12.5px]" data-slot="requisitions-table">
          <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-3 py-2 text-left">Requisition</th><th className="px-3 py-2 text-left">For</th><th className="px-3 py-2 text-left">Asked by</th><th className="px-3 py-2 text-left">Needed by</th><th className="px-3 py-2 text-left">Vendor</th><th className="px-3 py-2 text-right">Estimate</th><th className="px-3 py-2 text-left">Status</th><th /></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t align-top" data-slot="requisition-row" data-status={r.status}>
                <td className="px-3 py-2 whitespace-nowrap"><button type="button" className="font-mono text-link hover:underline" onClick={() => void open(r)}>{r.number}</button><span className="block text-[11px] text-muted-foreground">{r.lines} line{r.lines === 1 ? '' : 's'}</span></td>
                <td className="px-3 py-2">{r.purpose}{r.reviewNote && <span className="block text-[11px] text-muted-foreground">{r.reviewedBy ? `${r.reviewedBy}: ` : ''}{r.reviewNote}</span>}</td>
                <td className="px-3 py-2">{r.requestedBy ?? '—'}</td>
                <td className="px-3 py-2 whitespace-nowrap">{r.neededBy ? dayLabel(r.neededBy) : '—'}</td>
                <td className="px-3 py-2">{r.vendor ?? '—'}</td>
                <td className="px-3 py-2 text-right tabular">{formatINR(r.estimatedPaise)}</td>
                <td className="px-3 py-2">
                  <Badge variant="outline" className={cn('text-[10px] capitalize', TONE[r.status])}>{r.status}</Badge>
                  {r.order && <Link href="/purchases/purchase-orders" className="block text-[11px] text-link hover:underline">{r.order.number}</Link>}
                </td>
                <td className="px-3 py-2 text-right whitespace-nowrap space-x-1">
                  {canCreate && (r.status === 'draft' || r.status === 'rejected') && <Button size="xs" variant="ghost" disabled={busy} onClick={() => void open(r)}>Edit</Button>}
                  {canCreate && r.status === 'draft' && <Button size="xs" disabled={busy} onClick={() => void act({ action: 'submit', id: r.id }, 'Submitted for approval')} data-slot="requisition-submit">Submit</Button>}
                  {canApprove && r.status === 'submitted' && r.requestedByUserId !== me && <>
                    <Button size="xs" disabled={busy} onClick={() => void act({ action: 'approve', id: r.id }, 'Approved')} data-slot="requisition-approve">Approve</Button>
                    <Button size="xs" variant="outline" disabled={busy} onClick={() => reject(r)}>Decline</Button>
                  </>}
                  {canCreate && r.status === 'approved' && <Button size="xs" disabled={busy} onClick={() => setConverting(r)} data-slot="requisition-convert">Make order</Button>}
                  {canCreate && (r.status === 'submitted' || r.status === 'approved' || r.status === 'rejected') && <Button size="xs" variant="ghost" disabled={busy} onClick={() => { if (window.confirm(`Cancel ${r.number}?`)) void act({ action: 'cancel', id: r.id }, 'Cancelled'); }}>Cancel</Button>}
                  {canCreate && r.status === 'draft' && <Button size="xs" variant="ghost" disabled={busy} onClick={() => { if (window.confirm(`Delete draft ${r.number}?`)) void act({ action: 'delete', id: r.id }, 'Deleted'); }} aria-label="Delete"><Trash2 className="size-3.5" /></Button>}
                </td>
              </tr>
            ))}
            {list.data && !rows.length && <tr><td colSpan={8} className="px-3 py-6 text-center text-muted-foreground">No requisition {status === 'open' ? 'open' : 'yet'}.</td></tr>}
          </tbody>
        </table>
      </Card>
      {editing && <RequisitionDialog existing={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onDone={() => { setEditing(null); list.refetch(); }} />}
      {converting && <ConvertDialog r={converting} busy={busy} onClose={() => setConverting(null)} act={act} />}
    </div>
  );
}

function RequisitionDialog({ existing, onClose, onDone }: { existing: DetailFull | null; onClose: () => void; onDone: () => void }) {
  const items = useAppStore((s) => s.items);
  const [f, setF] = useState({ purpose: existing?.purpose ?? '', neededBy: existing?.neededBy ?? '', vendorId: existing?.vendorId ?? '', notes: existing?.notes ?? '' });
  const [lines, setLines] = useState<Line[]>(existing?.lines.map((l) => ({ itemId: l.itemId, description: l.description, qty: l.qty, uqc: l.uqc, estimatedRatePaise: l.estimatedRatePaise })) ?? [{ itemId: null, description: '', qty: 1, uqc: null, estimatedRatePaise: 0 }]);
  const [busy, setBusy] = useState(false);
  const estimate = lines.reduce((t, l) => t + Math.round(l.qty * l.estimatedRatePaise), 0);
  const setLine = (i: number, patch: Partial<Line>) => setLines(lines.map((l, k) => (k === i ? { ...l, ...patch } : l)));
  const pickItem = (i: number, itemId: string) => {
    const it = items.find((x) => x.id === itemId);
    setLine(i, { itemId: itemId || null, description: it ? it.name : lines[i].description, estimatedRatePaise: it && lines[i].estimatedRatePaise === 0 ? it.purchasePricePaise ?? 0 : lines[i].estimatedRatePaise });
  };
  const save = async (submit: boolean) => {
    setBusy(true);
    try {
      const r = await api.post<{ id: string; number: string }>('/api/purchase-requisitions', {
        action: 'save', id: existing?.id, requisition: { purpose: f.purpose, neededBy: f.neededBy || null, vendorId: f.vendorId || null, notes: f.notes || null, lines: lines.map((l) => ({ itemId: l.itemId, description: l.description, qty: l.qty, uqc: l.uqc, estimatedRatePaise: l.estimatedRatePaise })) },
      });
      if (submit) await api.post('/api/purchase-requisitions', { action: 'submit', id: r.id });
      toast.success(submit ? `${r.number} submitted for approval` : `${r.number} saved as a draft`);
      onDone();
    } catch (e) { toast.error('Not saved', { description: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-3xl" data-slot="requisition-dialog">
        <DialogHeader><DialogTitle>{existing ? existing.number : 'New requisition'}</DialogTitle><DialogDescription>What is needed, by when, and roughly what it costs. Save it as a draft, or submit it for approval.</DialogDescription></DialogHeader>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="What is it for" required className="sm:col-span-3"><Input value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })} placeholder="Racking for the new bay" data-slot="requisition-purpose" /></Field>
          <Field label="Needed by"><Input type="date" value={f.neededBy} onChange={(e) => setF({ ...f, neededBy: e.target.value })} /></Field>
          <Field label="Vendor (if known)" className="sm:col-span-2"><ContactPicker kind="vendor" value={f.vendorId} onChange={(v) => setF({ ...f, vendorId: v })} canCreate={false} /></Field>
        </div>
        <table className="w-full text-[12.5px]" data-slot="requisition-lines">
          <thead className="text-[10px] uppercase tracking-wide text-muted-foreground"><tr><th className="py-1 text-left">Item</th><th className="py-1 text-left">Description</th><th className="py-1 text-right">Qty</th><th className="py-1 text-right">Est. price</th><th className="py-1 text-right">Amount</th><th /></tr></thead>
          <tbody>
            {lines.map((l, i) => (
              <tr key={i} className="align-top">
                <td className="py-1 pr-2"><select className={sel} value={l.itemId ?? ''} onChange={(e) => pickItem(i, e.target.value)} aria-label="Item"><option value="">— none —</option>{items.filter((x) => !x.isArchived).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></td>
                <td className="py-1 pr-2"><Input value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} data-slot="requisition-line-description" /></td>
                <td className="py-1 pr-2"><Input type="number" min={0} step="any" className="w-20 text-right" value={l.qty} onChange={(e) => setLine(i, { qty: Number(e.target.value) })} aria-label="Quantity" /></td>
                <td className="py-1 pr-2"><MoneyInput valuePaise={l.estimatedRatePaise} onChangePaise={(v) => setLine(i, { estimatedRatePaise: v })} /></td>
                <td className="py-1 text-right tabular">{formatINR(Math.round(l.qty * l.estimatedRatePaise))}</td>
                <td className="py-1 text-right"><Button size="xs" variant="ghost" disabled={lines.length === 1} onClick={() => setLines(lines.filter((_, k) => k !== i))} aria-label="Remove line"><Trash2 className="size-3.5" /></Button></td>
              </tr>
            ))}
          </tbody>
          <tfoot><tr><td colSpan={4} className="py-1 text-right font-medium">Estimated total</td><td className="py-1 text-right tabular font-semibold">{formatINR(estimate)}</td><td /></tr></tfoot>
        </table>
        <Button size="sm" variant="outline" className="w-fit" onClick={() => setLines([...lines, { itemId: null, description: '', qty: 1, uqc: null, estimatedRatePaise: 0 }])}><Plus className="mr-1 size-3.5" />Add a line</Button>
        <Field label="Notes"><Input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="outline" disabled={busy || !f.purpose.trim()} onClick={() => void save(false)} data-slot="requisition-save-draft">Save draft</Button>
          <Button disabled={busy || !f.purpose.trim()} onClick={() => void save(true)} data-slot="requisition-save-submit">Submit for approval</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ConvertDialog({ r, busy, onClose, act }: { r: Row; busy: boolean; onClose: () => void; act: (p: Record<string, unknown>, ok: string) => Promise<Record<string, unknown> | null> }) {
  const [f, setF] = useState({ vendorId: r.vendorId ?? '', date: today(), expectedDate: r.neededBy ?? '' });
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent data-slot="requisition-convert-dialog">
        <DialogHeader><DialogTitle>Make a purchase order from {r.number}</DialogTitle><DialogDescription>The order takes the requisition&apos;s lines at their estimated prices; change them on the order if the quote differs.</DialogDescription></DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Vendor" required className="sm:col-span-2"><ContactPicker kind="vendor" value={f.vendorId} onChange={(v) => setF({ ...f, vendorId: v })} /></Field>
          <Field label="Order date"><Input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field>
          <Field label="Expected by"><Input type="date" value={f.expectedDate} onChange={(e) => setF({ ...f, expectedDate: e.target.value })} /></Field>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button disabled={busy || !f.vendorId} data-slot="requisition-convert-save" onClick={() => void act({ action: 'convert', id: r.id, vendorId: f.vendorId, date: f.date, expectedDate: f.expectedDate || null }, 'Purchase order made').then((x) => { if (x) onClose(); })}>Make order</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
