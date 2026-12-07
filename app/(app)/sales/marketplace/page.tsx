'use client';

// Marketplace settlements (migration 169): an Amazon (or other marketplace)
// settlement report pasted or uploaded, read into its orders, and booked in
// one go — an invoice per order, the fees, the money into clearing and the
// net to the bank (lib/server/services/marketplace-settlements.ts).

import { useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Field } from '@/components/shared/form-bits';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { usePermission } from '@/lib/store/hooks';
import { formatINR } from '@/lib/money';
import { dayLabel } from '@/lib/date-range';
import { readTextFile } from '@/lib/delimited';
import { cn } from '@/lib/utils';

interface Settlement { id: string; marketplace: string; bank: string; settlementRef: string | null; fileName: string | null; periodFrom: string | null; periodTo: string | null; depositedOn: string; grossPaise: number; marketplaceTaxPaise: number; feesPaise: number; netPaise: number; orders: number; skipped: number; by: string | null }
interface Lists { settlements: Settlement[]; customers: { id: string; name: string; marketplace: boolean }[]; banks: { id: string; name: string }[] }
interface Order { orderRef: string; date: string; description: string; grossCents: number; taxCents: number; feesCents: number; province: string | null }
interface Preview { format: 'amazon' | 'sheet'; settlementRef: string | null; periodFrom: string | null; periodTo: string | null; orders: Order[]; totals: { grossCents: number; taxCents: number; feesCents: number; netCents: number }; skipped: { kind: string; count: number }[]; problems: string[]; alreadyBooked: string[] }
interface Booked { id: number; orders: number; skipped: number; invoices: string[]; grossPaise: number; feesPaise: number; netPaise: number; reportedNetPaise: number; differencePaise: number; warnings: string[] }

const today = () => new Date().toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const sel = 'h-9 w-full rounded-[var(--radius-button)] border border-input bg-surface px-2 text-[13px]';

export default function MarketplacePage() {
  const canCreate = usePermission('sales', 'create');
  const lists = useApi(() => api.get<Lists>('/api/marketplace-settlements'), []);
  const [f, setF] = useState({ marketplaceId: '', bankAccountId: '', depositedOn: today(), text: '', fileName: '' });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [booked, setBooked] = useState<Booked | null>(null);
  const [busy, setBusy] = useState(false);
  const d = lists.data;
  const marketplaceId = f.marketplaceId || d?.customers.find((c) => c.marketplace)?.id || d?.customers[0]?.id || '';
  const bankAccountId = f.bankAccountId || d?.banks[0]?.id || '';
  const run = async () => {
    setBusy(true);
    try { setPreview(await api.post<Preview>('/api/marketplace-settlements', { action: 'preview', marketplaceId, text: f.text })); setBooked(null); } catch (e) { toast.error('Could not read it', { description: errorText(e) }); } finally { setBusy(false); }
  };
  const book = async () => {
    setBusy(true);
    try {
      const r = await api.post<Booked>('/api/marketplace-settlements', { action: 'book', marketplaceId, bankAccountId, depositedOn: f.depositedOn, text: f.text, fileName: f.fileName || null });
      setBooked(r); setPreview(null); setF({ ...f, text: '', fileName: '' });
      toast.success(`${r.orders} order(s) booked`, { description: `Net ${formatINR(r.netPaise)} to the bank on ${dayLabel(f.depositedOn)}` });
      lists.refetch();
    } catch (e) { toast.error('Not booked', { description: errorText(e) }); } finally { setBusy(false); }
  };
  const pick = async (file: File | undefined) => { if (!file) return; setF({ ...f, text: await readTextFile(file), fileName: file.name }); setPreview(null); };
  const toBook = preview ? preview.orders.filter((o) => !preview.alreadyBooked.includes(o.orderRef)) : [];
  return (
    <div className="space-y-4" data-slot="marketplace-page">
      <div>
        <h1 className="text-[22px] font-semibold">Marketplace Settlements</h1>
        <p className="max-w-3xl text-[13px] text-muted-foreground">
          Paste or upload a settlement report (Amazon&apos;s flat file, or a sheet with order, date, amount, tax, fees). Each order becomes an invoice to the marketplace, its fees an expense, the gross a receipt into the marketplace&apos;s clearing account and the net a transfer to the bank on the day it landed. An order already booked is skipped.
          Set <Link className="text-link hover:underline" href="/sales/customers">the marketplace customer</Link>&apos;s &quot;marketplace collects tax&quot; so its invoices record the tax it collected.
        </p>
      </div>
      {canCreate && d && (
        <Card className="space-y-3 p-4" data-slot="marketplace-form">
          <div className="grid gap-3 sm:grid-cols-4">
            <Field label="Marketplace (customer)"><select className={sel} value={marketplaceId} onChange={(e) => setF({ ...f, marketplaceId: e.target.value })} data-slot="marketplace-customer">{d.customers.map((c) => <option key={c.id} value={c.id}>{c.name}{c.marketplace ? ' · collects tax' : ''}</option>)}</select></Field>
            <Field label="Bank the net landed in"><select className={sel} value={bankAccountId} onChange={(e) => setF({ ...f, bankAccountId: e.target.value })} data-slot="marketplace-bank">{d.banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></Field>
            <Field label="Deposited on"><Input type="date" value={f.depositedOn} onChange={(e) => setF({ ...f, depositedOn: e.target.value })} data-slot="marketplace-deposited" /></Field>
            <Field label="Report file"><label className="flex h-9 cursor-pointer items-center gap-2 rounded-md border border-dashed px-3 text-[13px] text-muted-foreground hover:text-foreground"><Upload className="size-3.5" />{f.fileName || 'Choose a file'}<input type="file" accept=".txt,.tsv,.csv,text/plain,text/csv,text/tab-separated-values" className="hidden" onChange={(e) => void pick(e.target.files?.[0])} data-slot="marketplace-file" /></label></Field>
          </div>
          <Field label="Or paste the report" hint="The header row and the rows under it">
            <textarea className="min-h-32 w-full rounded-md border border-input bg-surface px-2 py-1.5 font-mono text-[12px]" value={f.text} onChange={(e) => { setF({ ...f, text: e.target.value }); setPreview(null); }} data-slot="marketplace-text" />
          </Field>
          <div className="flex gap-2">
            <Button variant="outline" disabled={busy || !f.text.trim() || !marketplaceId} onClick={() => void run()} data-slot="marketplace-preview">Read the report</Button>
            <Button disabled={busy || !preview || !toBook.length || !bankAccountId} onClick={() => void book()} data-slot="marketplace-book">Book {toBook.length ? `${toBook.length} order(s)` : ''}</Button>
          </div>
        </Card>
      )}
      {preview && (
        <Card className="space-y-2 p-4" data-slot="marketplace-preview-card">
          <p className="text-[13px]"><b>{preview.format === 'amazon' ? 'Amazon settlement report' : 'Sheet'}</b>{preview.settlementRef ? ` · settlement ${preview.settlementRef}` : ''}{preview.periodFrom ? ` · ${dayLabel(preview.periodFrom)} to ${dayLabel(preview.periodTo!)}` : ''} · {preview.orders.length} order(s), {preview.alreadyBooked.length} already booked</p>
          {preview.problems.map((p) => <p key={p} className="text-[12.5px] text-destructive">{p}</p>)}
          {preview.skipped.length > 0 && <p className="text-[12px] text-muted-foreground">Left out: {preview.skipped.map((s) => `${s.count} ${s.kind}`).join(', ')}.</p>}
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]" data-slot="marketplace-orders">
              <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground"><tr><th className="px-2 py-1 text-left">Order</th><th className="px-2 py-1 text-left">Date</th><th className="px-2 py-1 text-left">Item</th><th className="px-2 py-1 text-right">Sale</th><th className="px-2 py-1 text-right">Tax collected</th><th className="px-2 py-1 text-right">Fees</th><th className="px-2 py-1 text-left">Province</th><th /></tr></thead>
              <tbody>
                {preview.orders.map((o) => { const done = preview.alreadyBooked.includes(o.orderRef); return (
                  <tr key={o.orderRef} className={cn('border-t', done && 'opacity-50')} data-slot="marketplace-order" data-booked={done ? '1' : '0'}>
                    <td className="px-2 py-1 font-mono">{o.orderRef}</td><td className="px-2 py-1 whitespace-nowrap">{dayLabel(o.date)}</td><td className="px-2 py-1">{o.description}</td>
                    <td className="px-2 py-1 text-right tabular">{formatINR(o.grossCents)}</td><td className="px-2 py-1 text-right tabular">{o.taxCents ? formatINR(o.taxCents) : '—'}</td><td className="px-2 py-1 text-right tabular">{o.feesCents ? formatINR(o.feesCents) : '—'}</td>
                    <td className="px-2 py-1">{o.province ?? ''}</td><td className="px-2 py-1 text-[11px] text-muted-foreground">{done ? 'Already booked' : ''}</td>
                  </tr>); })}
              </tbody>
              <tfoot><tr className="border-t font-semibold"><td className="px-2 py-1" colSpan={3}>Total</td><td className="px-2 py-1 text-right tabular">{formatINR(preview.totals.grossCents)}</td><td className="px-2 py-1 text-right tabular">{formatINR(preview.totals.taxCents)}</td><td className="px-2 py-1 text-right tabular">{formatINR(preview.totals.feesCents)}</td><td className="px-2 py-1" colSpan={2}>Net per report {formatINR(preview.totals.netCents)}</td></tr></tfoot>
            </table>
          </div>
        </Card>
      )}
      {booked && (
        <Card className="space-y-1 border-emerald-500/40 bg-emerald-500/5 p-4 text-[13px]" data-slot="marketplace-booked">
          <p><b>{booked.orders} order(s) booked</b>{booked.skipped ? `, ${booked.skipped} already booked` : ''}: invoices {booked.invoices.join(', ')}.</p>
          <p>Sales {formatINR(booked.grossPaise)} · fees {formatINR(booked.feesPaise)} · net {formatINR(booked.netPaise)} to the bank.</p>
          {booked.warnings.map((w) => <p key={w} className="text-amber-700 dark:text-amber-400">{w}</p>)}
        </Card>
      )}
      <Card className="overflow-x-auto p-0">
        <table className="w-full text-[12.5px]" data-slot="settlements-table">
          <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground"><tr><th className="px-3 py-2 text-left">Deposited</th><th className="px-3 py-2 text-left">Marketplace</th><th className="px-3 py-2 text-left">Settlement</th><th className="px-3 py-2 text-right">Orders</th><th className="px-3 py-2 text-right">Sales</th><th className="px-3 py-2 text-right">Fees</th><th className="px-3 py-2 text-right">Net</th><th className="px-3 py-2 text-left">Bank</th></tr></thead>
          <tbody>
            {(d?.settlements ?? []).map((s) => (
              <tr key={s.id} className="border-t" data-slot="settlement-row">
                <td className="px-3 py-2 whitespace-nowrap">{dayLabel(s.depositedOn)}</td><td className="px-3 py-2">{s.marketplace}</td>
                <td className="px-3 py-2">{s.settlementRef ?? s.fileName ?? '—'}{s.periodFrom && <span className="block text-[11px] text-muted-foreground">{dayLabel(s.periodFrom)} to {dayLabel(s.periodTo!)}</span>}</td>
                <td className="px-3 py-2 text-right tabular">{s.orders}{s.skipped ? ` (+${s.skipped} skipped)` : ''}</td><td className="px-3 py-2 text-right tabular">{formatINR(s.grossPaise)}</td><td className="px-3 py-2 text-right tabular">{formatINR(s.feesPaise)}</td><td className="px-3 py-2 text-right tabular font-medium">{formatINR(s.netPaise)}</td><td className="px-3 py-2">{s.bank}</td>
              </tr>
            ))}
            {d && !d.settlements.length && <tr><td colSpan={8} className="px-3 py-6 text-center text-muted-foreground">No settlement booked yet.</td></tr>}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
