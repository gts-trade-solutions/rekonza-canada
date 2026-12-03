'use client';

// Pre-authorized debits (migration 157, lib/server/services/pad-collections.ts):
// open invoices of customers who signed a PAD agreement, drawn from their
// accounts in a CPA-005 debit file, then settled from the bank's returns.

import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, FileCode2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { useAppStore } from '@/lib/store';
import { usePermission } from '@/lib/store/hooks';
import { formatINR } from '@/lib/money';
import { cn } from '@/lib/utils';

type Paise = number;
interface Candidate { invoiceId: string; number: string; date: string; dueDate: string; customerId: string; customer: string; balancePaise: Paise; padKind: string | null; ready: boolean; problem: string | null }
interface Batch {
  id: string; number: string; collectOn: string; status: 'draft' | 'sent' | 'settled' | 'cancelled'; fileNumber: number | null; settledOn: string | null; bank: string; debitCode: string;
  count: number; totalPaise: Paise; returnedPaise: Paise;
  lines: { id: string; invoice: string; customer: string; amountPaise: Paise; status: 'pending' | 'collected' | 'returned'; reason: string | null }[];
}

const money = (p: Paise) => formatINR(p);
const today = () => new Date().toISOString().slice(0, 10);
const plusDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const sel = 'h-9 rounded-md border bg-background px-2 text-[13px]';

function save(f: { fileName: string; text: string; mime: string }) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([f.text], { type: f.mime }));
  a.download = f.fileName;
  a.click();
}

export default function PadPage() {
  const country = useAppStore((s) => s.org?.country);
  if (country && country !== 'CA') {
    return (
      <div className="max-w-xl space-y-2 p-2" data-slot="pad-not-canadian">
        <h1 className="text-xl font-semibold">Pre-authorized debits</h1>
        <p className="text-sm text-muted-foreground">Pre-authorized debits under Payments Canada Rule H1, collected with a CPA-005 file, are for a Canadian company.</p>
      </div>
    );
  }
  if (!country) return null;
  return <PadScreen />;
}

function PadScreen() {
  const canCreate = usePermission('sales', 'create');
  const accounts = useAppStore((s) => s.bankAccounts);
  const banks = useMemo(() => accounts.filter((a) => a.kind === 'bank' && !a.isArchived), [accounts]);
  const batches = useApi(() => api.get<{ batches: Batch[]; debitCodes: { code: string; label: string }[] }>('/api/pad'), []);
  const candidates = useApi(() => api.get<{ candidates: Candidate[] }>('/api/pad', { view: 'candidates' }), []);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [bankId, setBankId] = useState('');
  const [collectOn, setCollectOn] = useState(plusDays(10));
  const [busy, setBusy] = useState(false);
  const [settling, setSettling] = useState<{ id: string; collectedOn: string; text: string | null; fileName: string | null } | null>(null);
  const bank = bankId || banks[0]?.id || '';
  const ready = (candidates.data?.candidates ?? []).filter((c) => c.ready);
  const blocked = (candidates.data?.candidates ?? []).filter((c) => !c.ready);
  const total = ready.filter((c) => picked.has(c.invoiceId)).reduce((t, c) => t + c.balancePaise, 0);
  const refresh = () => { batches.refetch(); candidates.refetch(); };

  const run = async <T,>(fn: () => Promise<T>, ok?: (r: T) => string) => {
    setBusy(true);
    try { const r = await fn(); if (ok) toast.success(ok(r)); refresh(); return r; } catch (e) { toast.error(errorText(e), { duration: 10_000 }); return null; } finally { setBusy(false); }
  };
  const create = () => run(() => api.post<{ number: string; lines: number; totalPaise: Paise; warnings: string[] }>('/api/pad', { action: 'create', bankAccountId: Number(bank), collectOn, invoiceIds: [...picked].map(Number) }), (r) => {
    setPicked(new Set());
    r.warnings.forEach((w) => toast.warning(w, { duration: 12_000 }));
    return `${r.number}: ${r.lines} invoice${r.lines === 1 ? '' : 's'}, ${money(r.totalPaise)}`;
  });
  const file = (b: Batch, test: boolean) => run(() => api.post<{ fileName: string; text: string; mime: string; debits: number }>('/api/pad', { action: 'file', id: Number(b.id), test }), (f) => { save(f); return `${f.fileName} saved: ${f.debits} debit${f.debits === 1 ? '' : 's'}`; });
  const settle = () => settling && run(() => api.post<{ collected: unknown[]; returned: { invoice: string; reason: string }[]; unmatched: string[] }>('/api/pad', { action: 'settle', id: Number(settling.id), collectedOn: settling.collectedOn, returnsText: settling.text }), (r) => {
    setSettling(null);
    if (r.unmatched.length) toast.warning(`Returns not matched to this batch: ${r.unmatched.join('; ')}`, { duration: 12_000 });
    return `${r.collected.length} collected and recorded as receipts${r.returned.length ? `; ${r.returned.length} returned (${r.returned.map((x) => `${x.invoice}: ${x.reason}`).join('; ')})` : ''}`;
  });

  return (
    <div className="space-y-4" data-slot="pad-page">
      <div>
        <h1 className="text-[22px] font-semibold">Pre-authorized debits</h1>
        <p className="max-w-3xl text-[13px] text-muted-foreground">
          Collect open invoices straight from customers&apos; bank accounts in a CPA-005 debit file (Payments Canada Rule H1). A customer needs a signed PAD agreement and their account
          (Customers → Bank &amp; PAD). The file uses the bank account&apos;s EFT settings (Purchases → Payment batches); the PAD transaction code is set per batch&apos;s bank below.
          When the bank&apos;s returns come back, settle the batch: what was collected becomes receipts, and what was returned keeps the bank&apos;s reason.
        </p>
      </div>

      {canCreate && (
        <Card className="space-y-3 p-4" data-slot="pad-new">
          <div className="flex flex-wrap items-end gap-3 text-[13px]">
            <label className="space-y-1"><span className="block text-muted-foreground">Into</span>
              <select className={sel} value={bank} onChange={(e) => setBankId(e.target.value)} data-slot="pad-bank">{banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select>
            </label>
            <label className="space-y-1"><span className="block text-muted-foreground">Collect on</span>
              <Input type="date" className="h-9 w-40" value={collectOn} min={today()} onChange={(e) => setCollectOn(e.target.value)} data-slot="pad-date" />
            </label>
            <Button disabled={busy || !picked.size || !bank} onClick={() => void create()} data-slot="pad-create">Make a batch of {picked.size} ({money(total)})</Button>
          </div>
          <table className="w-full text-[13px]" data-slot="pad-candidates">
            <thead className="text-[11px] uppercase tracking-wide text-muted-foreground"><tr><th className="w-8" /><th className="py-1 text-left">Invoice</th><th className="text-left">Customer</th><th className="text-left">Due</th><th className="text-left">PAD</th><th className="text-right">Owed</th></tr></thead>
            <tbody>
              {ready.map((c) => (
                <tr key={c.invoiceId} className="border-t" data-slot="pad-candidate">
                  <td><input type="checkbox" className="accent-primary" checked={picked.has(c.invoiceId)} onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(c.invoiceId); else n.delete(c.invoiceId); setPicked(n); }} /></td>
                  <td className="py-1.5 font-medium">{c.number}</td><td>{c.customer}</td><td>{c.dueDate}</td><td className="capitalize">{c.padKind}</td><td className="text-right tabular">{money(c.balancePaise)}</td>
                </tr>
              ))}
              {candidates.data && !ready.length && <tr><td colSpan={6} className="py-3 text-muted-foreground">No open invoice of a customer with a PAD agreement and bank account.</td></tr>}
            </tbody>
          </table>
          {blocked.length > 0 && (
            <details className="text-[12px] text-muted-foreground" data-slot="pad-blocked">
              <summary className="cursor-pointer">{blocked.length} open invoice{blocked.length === 1 ? '' : 's'} cannot be debited yet</summary>
              <ul className="mt-1 space-y-0.5">{blocked.slice(0, 50).map((c) => <li key={c.invoiceId}>{c.number} · {c.customer} · {money(c.balancePaise)}: {c.problem}</li>)}</ul>
            </details>
          )}
        </Card>
      )}

      <div className="space-y-3" data-slot="pad-batches">
        {(batches.data?.batches ?? []).map((b) => (
          <Card key={b.id} className="space-y-2 p-4 text-[13px]" data-slot="pad-batch">
            <div className="flex flex-wrap items-center gap-3">
              <span className="font-semibold">{b.number}</span>
              <Badge variant="outline" className={cn('capitalize', b.status === 'settled' && 'border-emerald-600 text-emerald-700', b.status === 'cancelled' && 'text-muted-foreground')} data-slot="pad-status">{b.status}</Badge>
              <span className="text-muted-foreground">{b.count} debit{b.count === 1 ? '' : 's'} · {money(b.totalPaise)} · collect {b.collectOn} into {b.bank}{b.fileNumber ? ` · file ${String(b.fileNumber).padStart(4, '0')}` : ''}{b.settledOn ? ` · settled ${b.settledOn}` : ''}</span>
              {b.returnedPaise > 0 && <span className="flex items-center gap-1 text-amber-700"><AlertTriangle className="size-3.5" />{money(b.returnedPaise)} returned</span>}
              <span className="ml-auto flex gap-2">
                {canCreate && (b.status === 'draft' || b.status === 'sent') && <>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void file(b, true)}>Test file</Button>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void file(b, false)} data-slot="pad-file"><FileCode2 className="mr-1 size-3.5" />CPA-005 debit file</Button>
                </>}
                {canCreate && b.status === 'sent' && <Button size="sm" disabled={busy} onClick={() => setSettling({ id: b.id, collectedOn: b.collectOn, text: null, fileName: null })} data-slot="pad-settle">Settle</Button>}
                {canCreate && (b.status === 'draft' || b.status === 'sent') && <Button size="sm" variant="ghost" disabled={busy} onClick={() => { if (confirm(`Cancel ${b.number}? Its invoices can be put in another batch.`)) void run(() => api.post('/api/pad', { action: 'cancel', id: Number(b.id) }), () => `${b.number} cancelled`); }}>Cancel</Button>}
              </span>
            </div>
            {settling?.id === b.id && (
              <div className="flex flex-wrap items-end gap-3 rounded-md bg-muted/40 p-3" data-slot="pad-settle-form">
                <label className="space-y-1"><span className="block text-muted-foreground">Collected on</span><Input type="date" className="h-9 w-40" value={settling.collectedOn} onChange={(e) => setSettling({ ...settling, collectedOn: e.target.value })} /></label>
                <label className="space-y-1"><span className="block text-muted-foreground">The bank&apos;s returns file (CPA-005), if any came back</span>
                  <input type="file" accept=".txt,.dat,.cpa,.005" className="text-[12px]" data-slot="pad-returns-input"
                    onChange={async (e) => { const f = e.target.files?.[0]; if (f) setSettling({ ...settling, text: await f.text(), fileName: f.name }); }} />
                </label>
                <Button size="sm" disabled={busy} onClick={() => void settle()} data-slot="pad-settle-go">{settling.text ? `Settle with ${settling.fileName}` : 'Settle: nothing was returned'}</Button>
                <Button size="sm" variant="ghost" onClick={() => setSettling(null)}>Close</Button>
              </div>
            )}
            <table className="w-full text-[12px]">
              <tbody>
                {b.lines.map((l) => (
                  <tr key={l.id} className="border-t" data-slot="pad-line">
                    <td className="py-1">{l.invoice}</td><td>{l.customer}</td><td className="text-right tabular">{money(l.amountPaise)}</td>
                    <td className={cn('pl-4 capitalize', l.status === 'returned' && 'text-amber-700', l.status === 'collected' && 'text-emerald-700')}>{l.status}{l.reason ? `: ${l.reason}` : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        ))}
        {batches.data && !batches.data.batches.length && <p className="text-[13px] text-muted-foreground">No PAD batches yet.</p>}
      </div>

      {canCreate && banks.length > 0 && (
        <Card className="flex flex-wrap items-center gap-3 p-3 text-[13px]" data-slot="pad-debit-code">
          <span className="text-muted-foreground">PAD transaction code for {banks.find((b) => b.id === bank)?.name}:</span>
          {(batches.data?.debitCodes ?? []).map((c) => (
            <Button key={c.code} size="sm" variant="outline" disabled={busy} onClick={() => void run(() => api.post('/api/pad', { action: 'debit-code', bankAccountId: Number(bank), code: c.code }), () => `${c.label} set`)}>{c.label}</Button>
          ))}
          <span className="text-[12px] text-muted-foreground">Use the one your bank gave you; 700 Business PAD if unsure. Not checked against a live bank: send one test file first.</span>
        </Card>
      )}
    </div>
  );
}
