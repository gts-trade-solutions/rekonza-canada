'use client';

// Contract management (migration 146): contracts with customers and vendors,
// their term and value, what has been billed or bought under each, the ones
// within their notice period, and each one's documents and history
// (lib/server/services/contracts.ts).

import { useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, MoneyInput } from '@/components/shared/form-bits';
import { ContactPicker } from '@/components/forms/quick-create';
import { downloadCsv } from '@/components/shared/report-shell';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { useAppStore } from '@/lib/store';
import { usePermission } from '@/lib/store/hooks';
import { formatINR } from '@/lib/money';
import { dayLabel } from '@/lib/date-range';
import { cn } from '@/lib/utils';

type Paise = number;
type Kind = 'customer' | 'vendor';
type Billing = 'none' | 'monthly' | 'quarterly' | 'annual' | 'milestones';
interface Row {
  id: string; number: string; title: string; kind: Kind; partyId: string; party: string; startDate: string; endDate: string | null; valuePaise: Paise | null; billing: Billing;
  autoRenew: boolean; renewalMonths: number | null; noticeDays: number; status: 'draft' | 'active' | 'expired' | 'terminated'; owner: string | null; terminatedOn: string | null;
  usedPaise: Paise; leftPaise: Paise | null; documents: number; daysLeft: number | null; noticeDue: boolean; overUsed: boolean;
}
interface DetailFull extends Omit<Row, 'documents'> {
  terms: string | null; terminationReason: string | null;
  documents: { docType: string; docId: string; number: string; date: string; totalPaise: Paise; status: string }[];
  events: { event: string; detail: string | null; from: string | null; to: string | null; by: string | null; at: string }[];
}
interface Linkable { docType: string; docId: string; number: string; date: string; totalPaise: Paise; status: string }

const money = (p: Paise) => formatINR(p);
const today = () => new Date().toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const sel = 'h-9 w-full rounded-[var(--radius-button)] border border-input bg-surface px-2 text-[13px]';
const STATUS: Record<Row['status'], string> = { draft: 'Draft', active: 'Active', expired: 'Expired', terminated: 'Terminated' };
const BILLING: Record<Billing, string> = { none: 'As agreed', monthly: 'Monthly', quarterly: 'Quarterly', annual: 'Yearly', milestones: 'By milestones' };
const docHref = (t: string, id: string) => ({
  invoice: `/sales/invoices/${id}`, credit_note: `/sales/credit-notes/${id}`, estimate: '/sales/estimates', sales_order: '/sales/sales-orders',
  bill: `/purchases/bills/${id}`, vendor_credit: '/purchases/vendor-credits', purchase_order: '/purchases/purchase-orders',
}[t] ?? '#');

export default function ContractsPage() {
  const canCreate = usePermission('sales', 'create');
  const [asOf, setAsOf] = useState(today());
  const list = useApi(() => api.get<{ asOf: string; contracts: Row[] }>('/api/contracts', { view: 'list', asOf }), [asOf]);
  const [editing, setEditing] = useState<DetailFull | 'new' | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const rows = list.data?.contracts ?? [];
  const notice = rows.filter((r) => r.noticeDue);
  const exportCsv = () => downloadCsv(`contracts-${asOf}.csv`, [
    ['Number', 'Title', 'With', 'Party', 'From', 'To', 'Value', 'Used', 'Left', 'Billing', 'Renews', 'Notice days', 'Status'],
    ...rows.map((r) => [r.number, r.title, r.kind, r.party, r.startDate, r.endDate ?? '', r.valuePaise == null ? '' : r.valuePaise / 100, r.usedPaise / 100, r.leftPaise == null ? '' : r.leftPaise / 100, BILLING[r.billing], r.autoRenew ? `every ${r.renewalMonths} months` : 'no', r.noticeDays, r.status]),
  ]);
  return (
    <div className="space-y-4" data-slot="contracts-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold">Contracts</h1>
          <p className="max-w-3xl text-[13px] text-muted-foreground">Contracts with customers and vendors: their term and value, what has been billed or bought under each, and when to decide on renewal.</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="As of"><Input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value || today())} className="w-40" data-slot="contracts-asof" /></Field>
          <Button variant="outline" onClick={exportCsv} disabled={!rows.length}>Export CSV</Button>
          {canCreate && <Button onClick={() => setEditing('new')} data-slot="contract-new"><Plus className="mr-1 size-3.5" />New contract</Button>}
        </div>
      </div>
      {notice.length > 0 && (
        <p className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-[13px]" data-slot="contracts-notice">
          <AlertTriangle className="size-4 text-amber-600" />
          {notice.length} contract{notice.length === 1 ? '' : 's'} within {notice.length === 1 ? 'its' : 'their'} notice period: {notice.map((r) => `${r.number} (ends ${dayLabel(r.endDate!)})`).join(', ')}. Renew, or give notice.
        </p>
      )}
      <Card className="overflow-x-auto p-0">
        <table className="w-full min-w-[1050px] text-[12.5px]" data-slot="contracts-table">
          <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-3 py-2 text-left">Contract</th><th className="px-3 py-2 text-left">Party</th><th className="px-3 py-2 text-left">Term</th>
              <th className="px-3 py-2 text-right">Value</th><th className="px-3 py-2 text-right">Used</th><th className="px-3 py-2 text-right">Left</th><th className="px-3 py-2 text-left">Renewal</th><th className="px-3 py-2 text-left">Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className={cn('cursor-pointer border-t hover:bg-muted/40', open === r.id && 'bg-muted/40')} onClick={() => setOpen(open === r.id ? null : r.id)} data-slot="contract-row">
                <td className="px-3 py-2"><p className="font-medium">{r.title}</p><p className="text-[11.5px] text-muted-foreground">{r.number} · {BILLING[r.billing]}</p></td>
                <td className="px-3 py-2">{r.party}<p className="text-[11.5px] capitalize text-muted-foreground">{r.kind}</p></td>
                <td className="px-3 py-2">{dayLabel(r.startDate)} – {r.endDate ? dayLabel(r.endDate) : 'open-ended'}{r.daysLeft != null && r.status === 'active' && <p className={cn('text-[11.5px]', r.noticeDue ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground')}>{r.daysLeft < 0 ? 'past its end' : `${r.daysLeft} days left`}</p>}</td>
                <td className="px-3 py-2 text-right tabular">{r.valuePaise == null ? '—' : money(r.valuePaise)}</td>
                <td className="px-3 py-2 text-right tabular">{money(r.usedPaise)}<p className="text-[11.5px] text-muted-foreground">{r.documents} doc{r.documents === 1 ? '' : 's'}</p></td>
                <td className={cn('px-3 py-2 text-right tabular', r.overUsed && 'text-destructive')}>{r.leftPaise == null ? '—' : money(r.leftPaise)}</td>
                <td className="px-3 py-2">{r.autoRenew ? `Every ${r.renewalMonths} months` : 'No'}<p className="text-[11.5px] text-muted-foreground">{r.noticeDays} days&apos; notice</p></td>
                <td className="px-3 py-2"><span className={cn('rounded px-1.5 py-0.5 text-[11px]', r.status === 'active' ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' : 'bg-muted text-muted-foreground')}>{STATUS[r.status]}</span></td>
              </tr>
            ))}
            {list.data && !rows.length && <tr><td colSpan={8} className="px-3 py-6 text-center text-muted-foreground">No contracts yet.</td></tr>}
          </tbody>
        </table>
      </Card>
      {open && <ContractPanel id={open} canEdit={canCreate} onEdit={(d) => setEditing(d)} onChanged={() => list.refetch()} />}
      {editing && <ContractDialog existing={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={(id) => { setEditing(null); setOpen(id); list.refetch(); }} />}
    </div>
  );
}

function ContractPanel({ id, canEdit, onEdit, onChanged }: { id: string; canEdit: boolean; onEdit: (d: DetailFull) => void; onChanged: () => void }) {
  const detail = useApi(() => api.get<DetailFull>('/api/contracts', { view: 'detail', id }), [id]);
  const linkable = useApi(() => api.get<{ documents: Linkable[] }>('/api/contracts', { view: 'linkable', id }), [id]);
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState('');
  const d = detail.data;
  const act = async (body: Record<string, unknown>, ok: string) => {
    setBusy(true);
    try { await api.post('/api/contracts', { ...body, id }); toast.success(ok); detail.refetch(); linkable.refetch(); onChanged(); } catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };
  if (!d) return null;
  return (
    <Card className="mt-3 space-y-3 p-4" data-slot="contract-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-[15px] font-semibold">{d.title} <span className="text-muted-foreground">{d.number}</span></p>
          <p className="text-[12.5px] text-muted-foreground">{d.kind === 'customer' ? 'Customer' : 'Vendor'}: {d.party} · {dayLabel(d.startDate)} to {d.endDate ? dayLabel(d.endDate) : 'open-ended'} · {BILLING[d.billing]}{d.owner ? ` · owner ${d.owner}` : ''}</p>
          {d.terms && <p className="mt-1 whitespace-pre-line text-[12.5px]">{d.terms}</p>}
          {d.terminationReason && <p className="text-[12.5px] text-destructive">Terminated {d.terminatedOn ? dayLabel(d.terminatedOn) : ''}: {d.terminationReason}</p>}
        </div>
        {canEdit && (
          <div className="flex flex-wrap gap-2">
            {(d.status === 'draft' || d.status === 'active') && <Button size="sm" variant="outline" onClick={() => onEdit(d)} data-slot="contract-edit">Edit</Button>}
            {d.status === 'draft' && <Button size="sm" disabled={busy} onClick={() => act({ action: 'activate' }, 'Contract started')} data-slot="contract-activate">Start</Button>}
            {(d.status === 'active' || d.status === 'expired') && d.endDate && <Button size="sm" variant="outline" disabled={busy} onClick={() => {
              const until = window.prompt('Renew until (yyyy-mm-dd); leave blank for the renewal term:', '');
              if (until !== null) void act({ action: 'renew', until: until.trim() || null }, 'Contract renewed');
            }} data-slot="contract-renew">Renew</Button>}
            {d.status === 'active' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => {
              const reason = window.prompt('Why is the contract being terminated?');
              if (reason?.trim()) void act({ action: 'terminate', on: today(), reason: reason.trim() }, 'Contract terminated');
            }}>Terminate</Button>}
          </div>
        )}
      </div>
      <div className="grid gap-3 lg:grid-cols-2">
        <div>
          <p className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Documents under it</p>
          <table className="w-full text-[12px]" data-slot="contract-docs">
            <tbody>
              {d.documents.map((x) => (
                <tr key={`${x.docType}-${x.docId}`} className="border-t">
                  <td className="py-1 capitalize">{x.docType.replace('_', ' ')}</td>
                  <td className="py-1"><a className="text-link hover:underline" href={docHref(x.docType, x.docId)}>{x.number}</a></td>
                  <td className="py-1">{dayLabel(x.date)}</td><td className="py-1 text-right tabular">{money(x.totalPaise)}</td><td className="py-1 capitalize text-muted-foreground">{x.status.replace('_', ' ')}</td>
                  {canEdit && <td className="py-1 text-right"><Button size="xs" variant="ghost" disabled={busy} onClick={() => act({ action: 'unlink', docType: x.docType, docId: x.docId }, 'Taken off the contract')}>Remove</Button></td>}
                </tr>
              ))}
              {!d.documents.length && <tr><td className="py-2 text-muted-foreground">None yet.</td></tr>}
            </tbody>
          </table>
          {canEdit && (linkable.data?.documents.length ?? 0) > 0 && (
            <div className="mt-2 flex gap-2">
              <select className={sel} value={pick} onChange={(e) => setPick(e.target.value)} data-slot="contract-link-pick">
                <option value="">Put a document under it…</option>
                {linkable.data!.documents.map((x) => <option key={`${x.docType}:${x.docId}`} value={`${x.docType}:${x.docId}`}>{x.docType.replace('_', ' ')} {x.number} · {dayLabel(x.date)} · {money(x.totalPaise)}</option>)}
              </select>
              <Button size="sm" disabled={!pick || busy} onClick={() => { const [docType, docId] = pick.split(':'); void act({ action: 'link', docType, docId }, 'Put under the contract').then(() => setPick('')); }} data-slot="contract-link">Add</Button>
            </div>
          )}
        </div>
        <div>
          <p className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">History</p>
          <ul className="space-y-1 text-[12px]" data-slot="contract-events">
            {d.events.map((e, i) => <li key={i}><span className="capitalize">{e.event}</span>{e.detail ? `: ${e.detail}` : ''}{e.to ? ` (to ${dayLabel(e.to)})` : ''} <span className="text-muted-foreground">· {new Date(e.at).toLocaleDateString('en-CA')}{e.by ? ` · ${e.by}` : ''}</span></li>)}
          </ul>
        </div>
      </div>
    </Card>
  );
}

function ContractDialog({ existing, onClose, onSaved }: { existing: DetailFull | null; onClose: () => void; onSaved: (id: string) => void }) {
  const branches = useAppStore((s) => s.branches);
  const [f, setF] = useState(() => ({
    title: existing?.title ?? '', kind: (existing?.kind ?? 'customer') as Kind, partyId: existing?.partyId ?? '', startDate: existing?.startDate ?? today(), endDate: existing?.endDate ?? '',
    valuePaise: existing?.valuePaise ?? 0, hasValue: existing ? existing.valuePaise != null : true, billing: (existing?.billing ?? 'monthly') as Billing, autoRenew: existing?.autoRenew ?? false,
    renewalMonths: String(existing?.renewalMonths ?? 12), noticeDays: String(existing?.noticeDays ?? 30), terms: existing?.terms ?? '', branchId: branches[0]?.id ?? '',
  }));
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ id: string; number: string }>('/api/contracts', {
        action: 'save', ...(existing ? { id: existing.id } : {}),
        contract: { title: f.title, kind: f.kind, partyId: f.partyId, branchId: f.branchId || null, startDate: f.startDate, endDate: f.endDate || null, valuePaise: f.hasValue ? f.valuePaise : null,
          billing: f.billing, autoRenew: f.autoRenew, renewalMonths: f.autoRenew ? Number(f.renewalMonths) : null, noticeDays: Number(f.noticeDays), terms: f.terms || null },
      });
      toast.success(existing ? 'Contract saved' : `Contract ${r.number} entered as a draft`);
      onSaved(r.id);
    } catch (e) { toast.error('Not saved', { description: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-2xl" data-slot="contract-dialog">
        <DialogHeader><DialogTitle>{existing ? 'Edit contract' : 'New contract'}</DialogTitle><DialogDescription>Its term, value and renewal. Documents are put under it once it is saved.</DialogDescription></DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Title" required className="sm:col-span-2"><Input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="Fleet maintenance, 2027" data-slot="contract-title" /></Field>
          <Field label="With"><select className={sel} value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as Kind, partyId: '' })} disabled={!!existing && existing.documents.length > 0}><option value="customer">A customer</option><option value="vendor">A vendor</option></select></Field>
          <Field label={f.kind === 'customer' ? 'Customer' : 'Vendor'} required><ContactPicker kind={f.kind} value={f.partyId} onChange={(v) => setF({ ...f, partyId: v })} /></Field>
          <Field label="Starts" required><Input type="date" value={f.startDate} onChange={(e) => setF({ ...f, startDate: e.target.value })} /></Field>
          <Field label="Ends" hint="Blank: open-ended"><Input type="date" value={f.endDate} onChange={(e) => setF({ ...f, endDate: e.target.value })} data-slot="contract-end" /></Field>
          <Field label="Value" hint="The total under the contract, if it has one">
            <div className="flex items-center gap-2"><input type="checkbox" checked={f.hasValue} onChange={(e) => setF({ ...f, hasValue: e.target.checked })} aria-label="Has a value" /><div className="flex-1"><MoneyInput valuePaise={f.valuePaise} onChangePaise={(v) => setF({ ...f, valuePaise: v })} disabled={!f.hasValue} /></div></div>
          </Field>
          <Field label="Billed"><select className={sel} value={f.billing} onChange={(e) => setF({ ...f, billing: e.target.value as Billing })}>{(Object.keys(BILLING) as Billing[]).map((b) => <option key={b} value={b}>{BILLING[b]}</option>)}</select></Field>
          <Field label="Renewal">
            <div className="flex items-center gap-2">
              <select className={sel} value={f.autoRenew ? 'auto' : 'no'} onChange={(e) => setF({ ...f, autoRenew: e.target.value === 'auto' })} data-slot="contract-renewal"><option value="no">Ends unless renewed</option><option value="auto">Renews on its own</option></select>
              {f.autoRenew && <Input type="number" min={1} value={f.renewalMonths} onChange={(e) => setF({ ...f, renewalMonths: e.target.value })} className="w-24" aria-label="Renewal months" />}
              {f.autoRenew && <span className="text-[12px] text-muted-foreground">months</span>}
            </div>
          </Field>
          <Field label="Notice (days)" hint="Flagged this long before the end"><Input type="number" min={0} value={f.noticeDays} onChange={(e) => setF({ ...f, noticeDays: e.target.value })} /></Field>
          <Field label="Terms" className="sm:col-span-2"><textarea className="min-h-20 w-full rounded-md border bg-background p-2 text-[13px]" value={f.terms} onChange={(e) => setF({ ...f, terms: e.target.value })} placeholder="Scope, rates, service levels, what ends it…" /></Field>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={save} disabled={busy || !f.title.trim() || !f.partyId} data-slot="contract-save">{busy ? 'Saving…' : existing ? 'Save' : 'Enter contract'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
