'use client';

// Franchise accounting, as the franchisor (migration 146): each franchisee's
// agreement, its royalty and marketing-fund rates, the sales it has reported
// and the royalty invoices raised, the periods still unreported and what is
// unpaid (lib/server/services/franchise.ts).

import { useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, Plus } from 'lucide-react';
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

type Paise = number;
interface Agreement {
  id: string; franchiseeId: string; franchisee: string; branchId: string; branch: string; unitName: string; territory: string | null; startDate: string; endDate: string;
  royaltyPct: number; marketingPct: number; minimumRoyaltyPaise: Paise | null; frequency: 'monthly' | 'quarterly'; taxRatePct: number | null; initialFeePaise: Paise | null; feeInvoice: string | null;
  status: 'active' | 'ended' | 'terminated'; notes: string | null;
  reports: { periodStart: string; periodEnd: string; grossSalesPaise: Paise; royaltyPaise: Paise; marketingPaise: Paise; reportedOn: string; invoice: { id: string; number: string; status: string; paidPaise: Paise; totalPaise: Paise } | null }[];
  unreported: { start: string; end: string }[];
  yearToDate: { salesPaise: Paise; royaltyPaise: Paise; marketingPaise: Paise };
  outstandingPaise: Paise;
}

const money = (p: Paise) => formatINR(p);
const today = () => new Date().toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const sel = 'h-9 w-full rounded-[var(--radius-button)] border border-input bg-surface px-2 text-[13px]';

export default function FranchisePage() {
  const canCreate = usePermission('sales', 'create');
  const [asOf, setAsOf] = useState(today());
  const data = useApi(() => api.get<{ asOf: string; agreements: Agreement[] }>('/api/franchise', { asOf }), [asOf]);
  const [adding, setAdding] = useState(false);
  const [reporting, setReporting] = useState<{ a: Agreement; period: { start: string; end: string } } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const rows = data.data?.agreements ?? [];
  const unreported = rows.reduce((t, a) => t + a.unreported.length, 0);
  const totals = rows.reduce((t, a) => ({ sales: t.sales + a.yearToDate.salesPaise, royalty: t.royalty + a.yearToDate.royaltyPaise, marketing: t.marketing + a.yearToDate.marketingPaise, owed: t.owed + a.outstandingPaise }), { sales: 0, royalty: 0, marketing: 0, owed: 0 });
  return (
    <div className="space-y-4" data-slot="franchise-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold">Franchise</h1>
          <p className="max-w-3xl text-[13px] text-muted-foreground">Franchisees&apos; agreements: the royalty and marketing fund on the sales they report, invoiced each period; the initial fee recognized over the term.</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="As of"><Input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value || today())} className="w-40" data-slot="franchise-asof" /></Field>
          {canCreate && <Button onClick={() => setAdding(true)} data-slot="franchise-new"><Plus className="mr-1 size-3.5" />New agreement</Button>}
        </div>
      </div>
      {data.data && (
        <Card className="grid gap-x-8 gap-y-1 p-4 text-[13px] sm:grid-cols-2 lg:grid-cols-4" data-slot="franchise-summary">
          <p className="flex justify-between"><span className="text-muted-foreground">Reported sales, {asOf.slice(0, 4)}</span><span className="tabular">{money(totals.sales)}</span></p>
          <p className="flex justify-between"><span className="text-muted-foreground">Royalties</span><span className="tabular">{money(totals.royalty)}</span></p>
          <p className="flex justify-between"><span className="text-muted-foreground">Marketing fund</span><span className="tabular">{money(totals.marketing)}</span></p>
          <p className="flex justify-between font-semibold"><span>Unpaid by franchisees</span><span className="tabular">{money(totals.owed)}</span></p>
        </Card>
      )}
      {unreported > 0 && (
        <p className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-[13px]" data-slot="franchise-unreported">
          <AlertTriangle className="size-4 text-amber-600" />{unreported} period{unreported === 1 ? '' : 's'} ended without a sales report. Enter the sales to raise the royalty invoice.
        </p>
      )}
      <Card className="overflow-x-auto p-0">
        <table className="w-full min-w-[1000px] text-[12.5px]" data-slot="franchise-table">
          <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-3 py-2 text-left">Unit</th><th className="px-3 py-2 text-left">Franchisee</th><th className="px-3 py-2 text-left">Term</th><th className="px-3 py-2 text-left">Rates</th><th className="px-3 py-2 text-right">Sales YTD</th><th className="px-3 py-2 text-right">Royalty YTD</th><th className="px-3 py-2 text-right">Unpaid</th><th className="px-3 py-2 text-left">Reports</th></tr>
          </thead>
          <tbody>
            {rows.map((a) => (
              <tr key={a.id} className={cn('cursor-pointer border-t hover:bg-muted/40', open === a.id && 'bg-muted/40')} onClick={() => setOpen(open === a.id ? null : a.id)} data-slot="franchise-row">
                <td className="px-3 py-2"><p className="font-medium">{a.unitName}</p><p className="text-[11.5px] text-muted-foreground">{a.territory ?? ''}{a.status !== 'active' ? ` · ${a.status}` : ''}</p></td>
                <td className="px-3 py-2">{a.franchisee}</td>
                <td className="px-3 py-2">{dayLabel(a.startDate)} – {dayLabel(a.endDate)}<p className="text-[11.5px] text-muted-foreground">{a.frequency} reports{a.feeInvoice ? ` · fee on ${a.feeInvoice}` : ''}</p></td>
                <td className="px-3 py-2">{a.royaltyPct}% royalty{a.marketingPct ? ` + ${a.marketingPct}% marketing` : ''}{a.minimumRoyaltyPaise ? <p className="text-[11.5px] text-muted-foreground">min. {money(a.minimumRoyaltyPaise)}</p> : null}</td>
                <td className="px-3 py-2 text-right tabular">{money(a.yearToDate.salesPaise)}</td>
                <td className="px-3 py-2 text-right tabular">{money(a.yearToDate.royaltyPaise)}</td>
                <td className={cn('px-3 py-2 text-right tabular', a.outstandingPaise > 0 && 'text-amber-700 dark:text-amber-400')}>{money(a.outstandingPaise)}</td>
                <td className="px-3 py-2">{a.reports.length} reported{a.unreported.length ? <span className="text-amber-700 dark:text-amber-400">, {a.unreported.length} due</span> : ''}</td>
              </tr>
            ))}
            {data.data && !rows.length && <tr><td colSpan={8} className="px-3 py-6 text-center text-muted-foreground">No franchise agreements yet.</td></tr>}
          </tbody>
        </table>
      </Card>
      {open && rows.find((a) => a.id === open) && (() => {
        const a = rows.find((x) => x.id === open)!;
        return (
          <Card className="space-y-3 p-4" data-slot="franchise-panel">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <p className="text-[15px] font-semibold">{a.unitName} <span className="text-muted-foreground">· {a.franchisee}</span></p>
              {canCreate && a.status === 'active' && <Button size="sm" variant="ghost" onClick={async () => { try { await api.post('/api/franchise', { action: 'end', id: a.id, how: 'ended' }); toast.success('Agreement ended'); data.refetch(); } catch (e) { toast.error(errorText(e)); } }}>End agreement</Button>}
            </div>
            {a.unreported.length > 0 && canCreate && (
              <div className="flex flex-wrap gap-2" data-slot="franchise-unreported-periods">
                {a.unreported.map((p) => <Button key={p.start} size="sm" variant="outline" onClick={() => setReporting({ a, period: p })} data-slot="franchise-report">Report sales: {dayLabel(p.start)} – {dayLabel(p.end)}</Button>)}
              </div>
            )}
            <table className="w-full text-[12px]" data-slot="franchise-reports">
              <thead className="text-[10px] uppercase tracking-wide text-muted-foreground"><tr><th className="py-1 text-left">Period</th><th className="py-1 text-right">Gross sales</th><th className="py-1 text-right">Royalty</th><th className="py-1 text-right">Marketing</th><th className="py-1 text-left">Invoice</th><th className="py-1 text-right">Paid</th></tr></thead>
              <tbody>
                {a.reports.map((r) => (
                  <tr key={r.periodStart} className="border-t"><td className="py-1">{dayLabel(r.periodStart)} – {dayLabel(r.periodEnd)}</td><td className="py-1 text-right tabular">{money(r.grossSalesPaise)}</td><td className="py-1 text-right tabular">{money(r.royaltyPaise)}</td><td className="py-1 text-right tabular">{money(r.marketingPaise)}</td>
                    <td className="py-1">{r.invoice ? <a className="text-link hover:underline" href={`/sales/invoices/${r.invoice.id}`}>{r.invoice.number}</a> : '—'}</td><td className="py-1 text-right tabular">{r.invoice ? `${money(r.invoice.paidPaise)} of ${money(r.invoice.totalPaise)}` : ''}</td></tr>
                ))}
                {!a.reports.length && <tr><td className="py-2 text-muted-foreground" colSpan={6}>No sales reported yet.</td></tr>}
              </tbody>
            </table>
          </Card>
        );
      })()}
      {adding && <AgreementDialog onClose={() => setAdding(false)} onSaved={() => { setAdding(false); data.refetch(); }} />}
      {reporting && <ReportDialog a={reporting.a} period={reporting.period} onClose={() => setReporting(null)} onSaved={() => { setReporting(null); data.refetch(); }} />}
    </div>
  );
}

function AgreementDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const branches = useAppStore((s) => s.branches);
  const activeBranch = useAppStore((s) => s.activeBranchId);
  const [f, setF] = useState({ franchiseeId: '', branchId: activeBranch || branches[0]?.id || '', unitName: '', territory: '', startDate: today(), endDate: '', royaltyPct: '6', marketingPct: '2', minimumRoyaltyPaise: 0, frequency: 'monthly' as 'monthly' | 'quarterly', initialFeePaise: 0, notes: '' });
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ initialFeeInvoice: string | null }>('/api/franchise', { action: 'save', ...f, royaltyPct: Number(f.royaltyPct), marketingPct: Number(f.marketingPct), minimumRoyaltyPaise: f.minimumRoyaltyPaise || null, initialFeePaise: f.initialFeePaise || null, territory: f.territory || null, notes: f.notes || null });
      toast.success('Agreement entered', { description: r.initialFeeInvoice ? `The initial fee is invoiced on ${r.initialFeeInvoice} and spread over the term.` : undefined });
      onSaved();
    } catch (e) { toast.error('Not saved', { description: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-2xl" data-slot="franchise-dialog">
        <DialogHeader><DialogTitle>New franchise agreement</DialogTitle><DialogDescription>The franchisee is a customer: royalties are invoiced to them. An initial fee is invoiced now and recognized over the term.</DialogDescription></DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Franchisee" required><ContactPicker kind="customer" value={f.franchiseeId} onChange={(v) => setF({ ...f, franchiseeId: v })} /></Field>
          <Field label="Unit" required><Input value={f.unitName} onChange={(e) => setF({ ...f, unitName: e.target.value })} placeholder="Mississauga store" data-slot="franchise-unit" /></Field>
          <Field label="Territory"><Input value={f.territory} onChange={(e) => setF({ ...f, territory: e.target.value })} /></Field>
          <Field label="Our branch"><select className={sel} value={f.branchId} onChange={(e) => setF({ ...f, branchId: e.target.value })}>{branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></Field>
          <Field label="From" required><Input type="date" value={f.startDate} onChange={(e) => setF({ ...f, startDate: e.target.value })} /></Field>
          <Field label="To" required><Input type="date" value={f.endDate} onChange={(e) => setF({ ...f, endDate: e.target.value })} data-slot="franchise-end" /></Field>
          <Field label="Royalty (% of sales)" required><Input type="number" step="0.01" min={0} value={f.royaltyPct} onChange={(e) => setF({ ...f, royaltyPct: e.target.value })} /></Field>
          <Field label="Marketing fund (% of sales)"><Input type="number" step="0.01" min={0} value={f.marketingPct} onChange={(e) => setF({ ...f, marketingPct: e.target.value })} /></Field>
          <Field label="Minimum royalty a period"><MoneyInput valuePaise={f.minimumRoyaltyPaise} onChangePaise={(v) => setF({ ...f, minimumRoyaltyPaise: v })} /></Field>
          <Field label="Sales reported"><select className={sel} value={f.frequency} onChange={(e) => setF({ ...f, frequency: e.target.value as 'monthly' | 'quarterly' })}><option value="monthly">Monthly</option><option value="quarterly">Quarterly</option></select></Field>
          <Field label="Initial franchise fee" hint="Invoiced now; earned over the term"><MoneyInput valuePaise={f.initialFeePaise} onChangePaise={(v) => setF({ ...f, initialFeePaise: v })} /></Field>
          <Field label="Notes"><Input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
        </div>
        <DialogFooter><Button variant="outline" onClick={onClose}>Cancel</Button><Button onClick={save} disabled={busy || !f.franchiseeId || !f.unitName.trim() || !f.endDate} data-slot="franchise-save">{busy ? 'Saving…' : 'Enter agreement'}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ReportDialog({ a, period, onClose, onSaved }: { a: Agreement; period: { start: string; end: string }; onClose: () => void; onSaved: () => void }) {
  const [sales, setSales] = useState(0);
  const [busy, setBusy] = useState(false);
  const royalty = Math.max(Math.round((sales * a.royaltyPct) / 100), a.minimumRoyaltyPaise ?? 0);
  const marketing = Math.round((sales * a.marketingPct) / 100);
  const save = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ invoice: string }>('/api/franchise', { action: 'report', agreementId: a.id, periodStart: period.start, grossSalesPaise: sales, reportedOn: today() });
      toast.success(`Royalty invoiced on ${r.invoice}`); onSaved();
    } catch (e) { toast.error('Not reported', { description: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-md" data-slot="franchise-report-dialog">
        <DialogHeader><DialogTitle>Sales report: {a.unitName}</DialogTitle><DialogDescription>{dayLabel(period.start)} to {dayLabel(period.end)}. The royalty invoice is raised from it.</DialogDescription></DialogHeader>
        <Field label="Gross sales for the period" required><MoneyInput valuePaise={sales} onChangePaise={setSales} /></Field>
        <p className="text-[13px]" data-slot="franchise-report-preview">Royalty {money(royalty)}{royalty > Math.round((sales * a.royaltyPct) / 100) ? ' (the minimum)' : ''}{marketing ? ` · marketing fund ${money(marketing)}` : ''}, plus sales tax.</p>
        <DialogFooter><Button variant="outline" onClick={onClose}>Cancel</Button><Button onClick={save} disabled={busy} data-slot="franchise-report-save">{busy ? 'Saving…' : 'Report and invoice'}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
