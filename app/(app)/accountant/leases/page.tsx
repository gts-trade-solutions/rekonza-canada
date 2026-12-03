'use client';

// Leases, as the lessee keeps them (migration 145): IFRS 16, US GAAP (ASC 842)
// or ASPE. A lease is entered as a draft with its schedule, started (the
// right-of-use asset and lease liability go on the balance sheet), and then
// brought up to date: each payment raised as a bill from the lessor, each
// period's interest and depreciation, or straight-line cost, posted. The
// disclosures tab gives the liability split into current and non-current,
// the maturity analysis and the year's lease costs, checked against the
// ledger (lib/server/services/leases.ts).

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { AlertTriangle, CheckCircle2, Plus, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Field, MoneyInput } from '@/components/shared/form-bits';
import { ContactPicker } from '@/components/forms/quick-create';
import { downloadCsv } from '@/components/shared/report-shell';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { useAppStore } from '@/lib/store';
import { usePermission } from '@/lib/store/hooks';
import { formatINR } from '@/lib/money';
import { dayLabel } from '@/lib/date-range';
import {
  LEASE_STANDARDS, LESSOR_STANDARDS, leaseProblem, leaseSchedule, leaseTreatment,
  type LeaseClass, type LeaseFrequency, type LeaseRole, type LeaseStandard, type LeaseTiming,
} from '@/lib/leases/schedule';
import { cn } from '@/lib/utils';

type Paise = number;
interface LeaseRow {
  id: string; name: string; lessor: string; branch: string; standard: LeaseStandard; classification: LeaseClass; treatment: 'finance' | 'single_cost' | 'off';
  commencement: string; termMonths: number; paymentPaise: Paise; frequency: LeaseFrequency; timing: LeaseTiming; ratePct: number; status: 'draft' | 'active' | 'ended';
  initialLiabilityPaise: Paise; liabilityPaise: Paise; currentPaise: Paise; rouPaise: Paise; nextPayment: { date: string; paise: Paise } | null;
  billed: number; posted: number; periods: number; role?: LeaseRole; modifications?: number;
}
interface LeaseDetail {
  id: string; name: string; lessorId: string; lessor: string; branchId: string; standard: LeaseStandard; classification: LeaseClass; treatment: LeaseRow['treatment'];
  commencement: string; termMonths: number; paymentPaise: Paise; frequency: LeaseFrequency; timing: LeaseTiming; ratePct: number; taxRatePct: number | null;
  status: LeaseRow['status']; notes: string | null; initialLiabilityPaise: Paise; initialRouPaise: Paise;
  periods: { period: number; start: string; end: string; paymentDate: string; paymentPaise: Paise; interestPaise: Paise; rouChargePaise: Paise; leaseCostPaise: Paise; closingLiabilityPaise: Paise; closingRouPaise: Paise; bill: { id: string; number: string } | null; invoice?: { id: string; number: string } | null; entryNo: number | null }[];
  // Migration 152.
  role: LeaseRole; idcPaise: Paise; prepaidPaise: Paise; incentivePaise: Paise; residualPaise: Paise; derecognizeAccountId: string | null; carryingAmountPaise: Paise;
  modifications: { effectiveDate: string; fromPeriod: number; reason: string; oldPaymentPaise: Paise; newPaymentPaise: Paise; oldTermMonths: number; newTermMonths: number; oldRatePct: number; newRatePct: number; liabilityBeforePaise: Paise; liabilityAfterPaise: Paise; rouAdjustmentPaise: Paise; gainPaise: Paise }[];
  variablePayments: { id: string; date: string; amountPaise: Paise; description: string; billId: string | null; invoiceId: string | null }[];
}
interface Disclosure {
  asOf: string; from: string; liability: Paise; current: Paise; nonCurrent: Paise; rou: Paise;
  maturity: { years: Paise[]; later: Paise; total: Paise; interest: Paise };
  costs: { interest: Paise; depreciation: Paise; operatingCost: Paise; rent: Paise; variable?: Paise };
  lessor?: { netInvestment: Paise; current: Paise; nonCurrent: Paise; interestIncome: Paise; sellingProfit: Paise; operatingIncome: Paise; variableIncome: Paise; receipts: { years: Paise[]; later: Paise; total: Paise } } | null;
  behind: { unbilled: number; unposted: number };
  checks: { label: string; ok: boolean; books: Paise; schedule: Paise }[];
}

const money = (p: Paise) => formatINR(p);
const today = () => new Date().toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const sel = 'h-9 w-full rounded-[var(--radius-button)] border border-input bg-surface px-2 text-[13px]';
const STANDARD_LABEL = Object.fromEntries(LEASE_STANDARDS.map((s) => [s.value, s.label])) as Record<LeaseStandard, string>;
const classLabel = (s: LeaseStandard, c: LeaseClass, role: LeaseRole = 'lessee') => (role === 'lessor' ? LESSOR_STANDARDS : LEASE_STANDARDS).find((x) => x.value === s)?.classes.find((x) => x.value === c)?.label.split(' (')[0].split(':')[0] ?? c;
const TREATMENT: Record<LeaseRow['treatment'], string> = {
  finance: 'On the balance sheet: depreciation and interest',
  single_cost: 'On the balance sheet: one straight-line lease cost',
  off: 'Off the balance sheet: the payments are rent',
};
const STATUS: Record<LeaseRow['status'], string> = { draft: 'Draft', active: 'Running', ended: 'Ended' };

export default function LeasesPage() {
  const canCreate = usePermission('accountant', 'create');
  const [asOf, setAsOf] = useState(today());
  const [tab, setTab] = useState<'leases' | 'lessor' | 'disclosures'>('leases');
  // As lessee (the leases held), or as lessor (the assets leased out, migration 152).
  const role: LeaseRole = tab === 'lessor' ? 'lessor' : 'lessee';
  const list = useApi(() => api.get<{ asOf: string; leases: LeaseRow[] }>('/api/leases', { view: 'list', asOf, role }), [asOf, role]);
  const disclosure = useApi(() => api.get<Disclosure>('/api/leases', { view: 'disclosure', asOf }), [asOf]);
  const [editing, setEditing] = useState<LeaseDetail | 'new' | 'new-lessor' | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = () => { list.refetch(); disclosure.refetch(); };

  const run = async (id?: string) => {
    setBusy(true);
    try {
      const r = await api.post<{ bills: { lease: string; period: number; number: string }[]; entries: number; ended: string[] }>('/api/leases', { action: 'run', through: asOf, ...(id ? { id } : {}) });
      toast.success(r.bills.length || r.entries ? `Leases brought up to ${dayLabel(asOf)}` : 'Nothing was due', {
        description: `${r.bills.length} payment bill${r.bills.length === 1 ? '' : 's'} raised, ${r.entries} period entr${r.entries === 1 ? 'y' : 'ies'} posted${r.ended.length ? `; ended: ${r.ended.join(', ')}` : ''}.`,
      });
      refresh();
    } catch (e) { toast.error('Not brought up to date', { description: errorText(e) }); } finally { setBusy(false); }
  };

  const rows = list.data?.leases ?? [];
  const D = disclosure.data;
  return (
    <div className="space-y-4" data-slot="leases-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold">Leases</h1>
          <p className="max-w-3xl text-[13px] text-muted-foreground">
            Leases the company holds as lessee, under IFRS 16, US GAAP (ASC 842) or ASPE: a lease on the balance sheet has a right-of-use asset and a lease liability;
            its payments are raised as bills from the lessor, so their sales tax is worked out as on any bill. And the assets it leases out, as lessor: an operating
            lease invoiced as lease income, a finance lease kept as a net investment that earns interest.
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="As of"><Input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value || today())} className="w-40" data-slot="leases-asof" /></Field>
          {canCreate && <Button variant="outline" onClick={() => run()} disabled={busy} data-slot="leases-run"><RefreshCw className="mr-1 size-3.5" />Bring leases up to date</Button>}
          {canCreate && <Button onClick={() => setEditing(role === 'lessor' ? 'new-lessor' : 'new')} data-slot="lease-new"><Plus className="mr-1 size-3.5" />{role === 'lessor' ? 'New lease out' : 'New lease'}</Button>}
        </div>
      </div>
      {D && (D.behind.unbilled > 0 || D.behind.unposted > 0) && (
        <p className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-[13px]" data-slot="leases-behind">
          <AlertTriangle className="size-4 text-amber-600" />
          {D.behind.unbilled} payment{D.behind.unbilled === 1 ? '' : 's'} fallen due and not yet billed, {D.behind.unposted} period{D.behind.unposted === 1 ? '' : 's'} ended and not yet posted, by {dayLabel(asOf)}.
          Bring the leases up to date to put them in the books.
        </p>
      )}
      <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)}>
        <TabsList>
          <TabsTrigger value="leases">As lessee</TabsTrigger>
          <TabsTrigger value="lessor" data-slot="leases-lessor-tab">As lessor</TabsTrigger>
          <TabsTrigger value="disclosures">Disclosures</TabsTrigger>
        </TabsList>
        {(['leases', 'lessor'] as const).map((which) => (
        <TabsContent key={which} value={which}>
          <Card className="overflow-x-auto p-0">
            <table className="w-full min-w-[1050px] text-[12.5px]" data-slot="leases-table">
              <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 text-left">Lease</th><th className="px-3 py-2 text-left">Framework</th><th className="px-3 py-2 text-left">Term</th>
                  <th className="px-3 py-2 text-right">Payment</th><th className="px-3 py-2 text-right">{which === 'lessor' ? 'Net investment' : 'Liability'}</th><th className="px-3 py-2 text-right">Of which current</th>
                  <th className="px-3 py-2 text-right">{which === 'lessor' ? '' : 'Right-of-use asset'}</th><th className="px-3 py-2 text-left">Next payment</th><th className="px-3 py-2 text-left">Status</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((l) => (
                  <tr key={l.id} className={cn('cursor-pointer border-t hover:bg-muted/40', open === l.id && 'bg-muted/40')} onClick={() => setOpen(open === l.id ? null : l.id)} data-slot="lease-row">
                    <td className="px-3 py-2"><p className="font-medium">{l.name}</p><p className="text-[11.5px] text-muted-foreground">{l.lessor} · {l.branch}</p></td>
                    <td className="px-3 py-2"><p>{STANDARD_LABEL[l.standard]}</p><p className="text-[11.5px] text-muted-foreground">{classLabel(l.standard, l.classification, which === 'lessor' ? 'lessor' : 'lessee')}</p></td>
                    <td className="px-3 py-2">{dayLabel(l.commencement)}<p className="text-[11.5px] text-muted-foreground">{l.termMonths} months · {l.ratePct}%</p></td>
                    <td className="px-3 py-2 text-right tabular">{money(l.paymentPaise)}<p className="text-[11.5px] text-muted-foreground">{l.frequency}, in {l.timing}</p></td>
                    <td className="px-3 py-2 text-right tabular">{l.treatment === 'off' ? '—' : money(l.liabilityPaise)}</td>
                    <td className="px-3 py-2 text-right tabular">{l.treatment === 'off' ? '—' : money(l.currentPaise)}</td>
                    <td className="px-3 py-2 text-right tabular">{which === 'lessor' ? '' : l.treatment === 'off' ? '—' : money(l.rouPaise)}</td>
                    <td className="px-3 py-2">{l.nextPayment ? <>{dayLabel(l.nextPayment.date)}<p className="text-[11.5px] text-muted-foreground">{money(l.nextPayment.paise)}</p></> : '—'}</td>
                    <td className="px-3 py-2"><span className={cn('rounded px-1.5 py-0.5 text-[11px]', l.status === 'active' ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' : 'bg-muted text-muted-foreground')}>{STATUS[l.status]}</span>
                      <p className="text-[11px] text-muted-foreground">{l.billed}/{l.periods} {which === 'lessor' ? 'invoiced' : 'billed'}{l.treatment !== 'off' ? `, ${l.posted} posted` : ''}{l.modifications ? ` · modified ${l.modifications}×` : ''}</p></td>
                  </tr>
                ))}
                {list.data && !rows.length && <tr><td colSpan={9} className="px-3 py-6 text-center text-muted-foreground">{which === 'lessor' ? 'No assets leased out. Enter one with New lease out.' : 'No leases yet. Enter one with New lease.'}</td></tr>}
              </tbody>
            </table>
          </Card>
          {open && <LeasePanel id={open} canEdit={canCreate} onEdit={(d) => setEditing(d)} onChanged={refresh} onClosed={() => { setOpen(null); refresh(); }} runThrough={asOf} />}
        </TabsContent>
        ))}
        <TabsContent value="disclosures">
          {D && <Disclosures d={D} />}
        </TabsContent>
      </Tabs>
      {editing && <LeaseDialog existing={typeof editing === 'string' ? null : editing} role={editing === 'new-lessor' ? 'lessor' : typeof editing === 'string' ? 'lessee' : editing.role ?? 'lessee'} onClose={() => setEditing(null)} onSaved={(id) => { setEditing(null); setOpen(id); refresh(); }} />}
    </div>
  );
}

function LeasePanel({ id, canEdit, onEdit, onChanged, onClosed, runThrough }: {
  id: string; canEdit: boolean; onEdit: (d: LeaseDetail) => void; onChanged: () => void; onClosed: () => void; runThrough: string;
}) {
  const detail = useApi(() => api.get<LeaseDetail>('/api/leases', { view: 'detail', id }), [id]);
  const d = detail.data;
  const [busy, setBusy] = useState(false);
  const act = async (body: Record<string, unknown>, ok: string, after?: () => void) => {
    setBusy(true);
    try { await api.post('/api/leases', { ...body, id }); toast.success(ok); detail.refetch(); onChanged(); after?.(); } catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };
  const [modify, setModify] = useState<{ effectiveDate: string; paymentPaise: Paise; termMonths: string; ratePct: string; reason: string } | null>(null);
  const [variable, setVariable] = useState<{ date: string; amountPaise: Paise; description: string } | null>(null);
  if (!d) return null;
  const on = d.treatment !== 'off';
  const lessor = d.role === 'lessor';
  const nextStart = d.periods.find((x) => !(lessor ? x.invoice : x.bill) && !x.entryNo)?.start ?? '';
  const exportCsv = () => downloadCsv(`lease-${d.name.replace(/\W+/g, '-').toLowerCase()}.csv`, [
    ['Period', 'From', 'To', 'Payment date', 'Payment', 'Interest', on ? (d.treatment === 'finance' ? 'Depreciation' : 'Amortization') : 'Rent', 'Closing liability', 'Closing right-of-use asset', 'Bill', 'Entry'],
    ...d.periods.map((x) => [x.period, x.start, x.end, x.paymentDate, x.paymentPaise / 100, x.interestPaise / 100, (on ? x.rouChargePaise : x.leaseCostPaise) / 100, x.closingLiabilityPaise / 100, x.closingRouPaise / 100, x.bill?.number ?? '', x.entryNo ?? '']),
  ]);
  return (
    <Card className="mt-3 space-y-3 p-4" data-slot="lease-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-[15px] font-semibold">{d.name}</p>
          {/* IFRS 16's one class already says "on the balance sheet": the treatment then says it alone. */}
          {lessor
            ? <p className="text-[12.5px] text-muted-foreground">{STANDARD_LABEL[d.standard]} · as lessor, to {d.lessor} · {classLabel(d.standard, d.classification, 'lessor')}</p>
            : <p className="text-[12.5px] text-muted-foreground">{STANDARD_LABEL[d.standard]} · {/^On the balance sheet/.test(classLabel(d.standard, d.classification)) ? '' : `${classLabel(d.standard, d.classification)} · `}{TREATMENT[d.treatment]}</p>}
          {on && !lessor && <p className="text-[12.5px]">Lease liability at commencement <b className="tabular">{money(d.initialLiabilityPaise)}</b>: the payments discounted at {d.ratePct}% a year. Right-of-use asset <b className="tabular">{money(d.initialRouPaise)}</b>
            {d.idcPaise || d.prepaidPaise || d.incentivePaise ? <> (with initial direct costs {money(d.idcPaise)}, prepaid {money(d.prepaidPaise)}, less incentives {money(d.incentivePaise)})</> : null}.</p>}
          {on && lessor && <p className="text-[12.5px]" data-slot="lease-net-investment">Net investment at commencement <b className="tabular">{money(d.initialLiabilityPaise)}</b> at {d.ratePct}% a year{d.residualPaise ? `, with an unguaranteed residual of ${money(d.residualPaise)}` : ''}; the asset leased out carried at {money(d.carryingAmountPaise)}: a selling {d.initialLiabilityPaise >= d.carryingAmountPaise ? 'profit' : 'loss'} of <b className="tabular">{money(Math.abs(d.initialLiabilityPaise - d.carryingAmountPaise))}</b>.</p>}
          {d.notes && <p className="text-[12px] text-muted-foreground">{d.notes}</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={exportCsv}>Export CSV</Button>
          {canEdit && d.status === 'draft' && <Button variant="outline" size="sm" onClick={() => onEdit(d)} data-slot="lease-edit">Edit</Button>}
          {canEdit && d.status === 'draft' && <Button variant="outline" size="sm" disabled={busy} onClick={() => act({ action: 'delete' }, `${d.name} deleted`, onClosed)}>Delete</Button>}
          {canEdit && d.status === 'draft' && <Button size="sm" disabled={busy} onClick={() => act({ action: 'activate' }, on ? 'Lease started: the right-of-use asset and lease liability are in the books' : 'Lease started')} data-slot="lease-start">Start the lease</Button>}
          {canEdit && d.status === 'active' && <Button size="sm" variant="outline" disabled={busy} onClick={() => act({ action: 'run', through: runThrough }, `Brought up to ${dayLabel(runThrough)}`)} data-slot="lease-run-one">Bring up to {dayLabel(runThrough)}</Button>}
          {canEdit && d.status === 'active' && !(lessor && on) && <Button size="sm" variant="outline" onClick={() => setModify({ effectiveDate: nextStart, paymentPaise: d.paymentPaise, termMonths: String(d.termMonths), ratePct: String(d.ratePct), reason: '' })} data-slot="lease-modify">Modify</Button>}
          {canEdit && d.status === 'active' && <Button size="sm" variant="outline" onClick={() => setVariable({ date: runThrough, amountPaise: 0, description: '' })} data-slot="lease-variable">Variable payment</Button>}
          {canEdit && d.status !== 'draft' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => act({ action: 'undo', reason: 'Started by mistake' }, 'Start undone: the lease is a draft again')}>Undo start</Button>}
        </div>
      </div>
      {modify && (
        <div className="grid gap-2 rounded-md border bg-muted/20 p-3 text-[13px] sm:grid-cols-6 sm:items-end" data-slot="lease-modify-form">
          <Field label="From (a period's start)"><Input type="date" value={modify.effectiveDate} onChange={(e) => setModify({ ...modify, effectiveDate: e.target.value })} /></Field>
          <Field label="New payment"><MoneyInput valuePaise={modify.paymentPaise} onChangePaise={(v) => setModify({ ...modify, paymentPaise: v })} /></Field>
          <Field label="Whole term (months)"><Input type="number" value={modify.termMonths} onChange={(e) => setModify({ ...modify, termMonths: e.target.value })} data-slot="lease-modify-term" /></Field>
          <Field label="Rate (% a year)"><Input type="number" step="0.01" value={modify.ratePct} onChange={(e) => setModify({ ...modify, ratePct: e.target.value })} /></Field>
          <Field label="Why" className="sm:col-span-2"><Input value={modify.reason} onChange={(e) => setModify({ ...modify, reason: e.target.value })} placeholder="Extended two years; CPI increase…" data-slot="lease-modify-reason" /></Field>
          <div className="flex gap-2 sm:col-span-6">
            <Button size="sm" disabled={busy || !modify.reason.trim()} onClick={() => act({ action: 'modify', effectiveDate: modify.effectiveDate, paymentPaise: modify.paymentPaise, termMonths: Number(modify.termMonths), ratePct: Number(modify.ratePct), reason: modify.reason }, 'Lease remeasured: the periods left are planned again', () => setModify(null))} data-slot="lease-modify-save">Remeasure</Button>
            <Button size="sm" variant="ghost" onClick={() => setModify(null)}>Cancel</Button>
            <span className="text-[12px] text-muted-foreground">The liability is measured again at the present value of the payments left, the asset adjusted by the same amount.</span>
          </div>
        </div>
      )}
      {variable && (
        <div className="flex flex-wrap items-end gap-2 rounded-md border bg-muted/20 p-3 text-[13px]" data-slot="lease-variable-form">
          <Field label="Due on"><Input type="date" value={variable.date} onChange={(e) => setVariable({ ...variable, date: e.target.value })} /></Field>
          <Field label="Amount, before tax"><MoneyInput valuePaise={variable.amountPaise} onChangePaise={(v) => setVariable({ ...variable, amountPaise: v })} /></Field>
          <Field label="For" className="min-w-64 flex-1"><Input value={variable.description} onChange={(e) => setVariable({ ...variable, description: e.target.value })} placeholder="2% of November sales; usage over 1,000 hours" data-slot="lease-variable-description" /></Field>
          <Button size="sm" disabled={busy || !variable.amountPaise || !variable.description.trim()} onClick={() => act({ action: 'variable', ...variable }, lessor ? 'Invoiced as variable lease income' : 'Billed as a variable lease cost', () => setVariable(null))} data-slot="lease-variable-save">{lessor ? 'Invoice it' : 'Bill it'}</Button>
          <Button size="sm" variant="ghost" onClick={() => setVariable(null)}>Cancel</Button>
        </div>
      )}
      {d.modifications.length > 0 && (
        <div className="space-y-1 rounded-md border p-3 text-[12.5px]" data-slot="lease-modifications">
          <p className="font-medium">Modifications</p>
          {d.modifications.map((m) => (
            <p key={`${m.effectiveDate}-${m.fromPeriod}`}>{dayLabel(m.effectiveDate)}: {m.reason}. Payment {money(m.oldPaymentPaise)} → {money(m.newPaymentPaise)}, term {m.oldTermMonths} → {m.newTermMonths} months, rate {m.oldRatePct}% → {m.newRatePct}%
              {on ? `; liability ${money(m.liabilityBeforePaise)} → ${money(m.liabilityAfterPaise)}, asset ${m.rouAdjustmentPaise >= 0 ? '+' : ''}${money(m.rouAdjustmentPaise)}${m.gainPaise ? `, gain ${money(m.gainPaise)}` : ''}` : ''}.</p>
          ))}
        </div>
      )}
      {d.variablePayments.length > 0 && (
        <div className="space-y-1 rounded-md border p-3 text-[12.5px]" data-slot="lease-variable-payments">
          <p className="font-medium">Variable payments</p>
          {d.variablePayments.map((v) => <p key={v.id}>{dayLabel(v.date)} · {money(v.amountPaise)} · {v.description}</p>)}
        </div>
      )}
      <div className="max-h-[420px] overflow-auto rounded-md border">
        <table className="w-full text-[12px]" data-slot="lease-schedule">
          <thead className="sticky top-0 bg-muted text-[10px] uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-2 py-1.5 text-left">#</th><th className="px-2 py-1.5 text-left">Period</th><th className="px-2 py-1.5 text-left">Paid</th>
              <th className="px-2 py-1.5 text-right">Payment</th>
              {on && <th className="px-2 py-1.5 text-right">Interest</th>}
              {on && !lessor && <th className="px-2 py-1.5 text-right">{d.treatment === 'finance' ? 'Depreciation' : 'Amortization'}</th>}
              {d.treatment === 'single_cost' && <th className="px-2 py-1.5 text-right">Lease cost</th>}
              {on && <th className="px-2 py-1.5 text-right">{lessor ? 'Net investment' : 'Liability'}</th>}
              {on && !lessor && <th className="px-2 py-1.5 text-right">Right-of-use</th>}
              <th className="px-2 py-1.5 text-left">{lessor ? 'Invoice' : 'Bill'}</th>{on && <th className="px-2 py-1.5 text-left">Entry</th>}
            </tr>
          </thead>
          <tbody>
            {d.periods.map((x) => (
              <tr key={x.period} className="border-t" data-slot="lease-period">
                <td className="px-2 py-1">{x.period}</td>
                <td className="px-2 py-1">{dayLabel(x.start)} – {dayLabel(x.end)}</td>
                <td className="px-2 py-1">{dayLabel(x.paymentDate)}</td>
                <td className="px-2 py-1 text-right tabular">{money(x.paymentPaise)}</td>
                {on && <td className="px-2 py-1 text-right tabular">{money(x.interestPaise)}</td>}
                {on && !lessor && <td className="px-2 py-1 text-right tabular">{money(x.rouChargePaise)}</td>}
                {d.treatment === 'single_cost' && <td className="px-2 py-1 text-right tabular">{money(x.leaseCostPaise)}</td>}
                {on && <td className="px-2 py-1 text-right tabular">{money(x.closingLiabilityPaise)}</td>}
                {on && !lessor && <td className="px-2 py-1 text-right tabular">{money(x.closingRouPaise)}</td>}
                <td className="px-2 py-1">{lessor
                  ? x.invoice ? <Link className="text-link hover:underline" href={`/sales/invoices/${x.invoice.id}`}>{x.invoice.number}</Link> : <span className="text-muted-foreground">—</span>
                  : x.bill ? <Link className="text-link hover:underline" href={`/purchases/bills/${x.bill.id}`}>{x.bill.number}</Link> : <span className="text-muted-foreground">—</span>}</td>
                {on && <td className="px-2 py-1">{x.entryNo ? `#${x.entryNo}` : <span className="text-muted-foreground">—</span>}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function Disclosures({ d }: { d: Disclosure }) {
  const Row = ({ label, v, strong }: { label: string; v: Paise; strong?: boolean }) => (
    <p className={cn('flex justify-between gap-4', strong && 'font-semibold')}><span className={cn(!strong && 'text-muted-foreground')}>{label}</span><span className="tabular">{money(v)}</span></p>
  );
  return (
    <div className="grid gap-3 lg:grid-cols-2" data-slot="lease-disclosures">
      <Card className="space-y-1 p-4 text-[13px]">
        <p className="font-semibold">On the balance sheet, {dayLabel(d.asOf)}</p>
        <Row label="Right-of-use assets, net" v={d.rou} />
        <Row label="Lease liabilities, current" v={d.current} />
        <Row label="Lease liabilities, non-current" v={d.nonCurrent} />
        <Row label="Lease liabilities" v={d.liability} strong />
        <div className="space-y-1 pt-2">
          {d.checks.map((c) => (
            <p key={c.label} className="flex items-center gap-1.5 text-[12.5px]" data-slot="lease-check">
              {c.ok ? <CheckCircle2 className="size-3.5 text-emerald-600" /> : <AlertTriangle className="size-3.5 text-amber-600" />}
              {c.label}{!c.ok && <span className="text-muted-foreground"> — books {money(c.books)}, schedules {money(c.schedule)}</span>}
            </p>
          ))}
        </div>
      </Card>
      <Card className="space-y-1 p-4 text-[13px]" data-slot="lease-maturity">
        <p className="font-semibold">Maturity of the lease liabilities (undiscounted)</p>
        {d.maturity.years.map((v, i) => <Row key={i} label={i === 0 ? 'Within one year' : `In year ${i + 1}`} v={v} />)}
        <Row label="After five years" v={d.maturity.later} />
        <Row label="Total lease payments" v={d.maturity.total} strong />
        <Row label="Less: interest" v={-d.maturity.interest} />
        <Row label="Lease liabilities" v={d.liability} strong />
      </Card>
      <Card className="space-y-1 p-4 text-[13px] lg:col-span-2" data-slot="lease-costs">
        <p className="font-semibold">Lease costs, {dayLabel(d.from)} to {dayLabel(d.asOf)}</p>
        <Row label="Depreciation of right-of-use assets" v={d.costs.depreciation} />
        <Row label="Interest on lease liabilities" v={d.costs.interest} />
        <Row label="Operating lease cost (ASC 842)" v={d.costs.operatingCost} />
        <Row label="Short-term, low-value and operating leases kept as rent" v={d.costs.rent} />
        <Row label="Variable lease payments not in the liability" v={d.costs.variable ?? 0} />
        <Row label="Total lease cost" v={d.costs.depreciation + d.costs.interest + d.costs.operatingCost + d.costs.rent + (d.costs.variable ?? 0)} strong />
      </Card>
      {d.lessor && (
        <>
          <Card className="space-y-1 p-4 text-[13px]" data-slot="lessor-disclosure">
            <p className="font-semibold">As lessor, {dayLabel(d.asOf)}</p>
            <Row label="Net investment in finance leases, current" v={d.lessor.current} />
            <Row label="Net investment in finance leases, non-current" v={d.lessor.nonCurrent} />
            <Row label="Net investment in finance leases" v={d.lessor.netInvestment} strong />
            <p className="pt-2 font-medium">Lease income, {dayLabel(d.from)} to {dayLabel(d.asOf)}</p>
            <Row label="Selling profit or loss at commencement" v={d.lessor.sellingProfit} />
            <Row label="Interest income on the net investment" v={d.lessor.interestIncome} />
            <Row label="Operating lease income" v={d.lessor.operatingIncome} />
            <Row label="Variable lease income" v={d.lessor.variableIncome} />
          </Card>
          <Card className="space-y-1 p-4 text-[13px]" data-slot="lessor-receipts">
            <p className="font-semibold">Lease payments to be received (undiscounted)</p>
            {d.lessor.receipts.years.map((v, i) => <Row key={i} label={i === 0 ? 'Within one year' : `In year ${i + 1}`} v={v} />)}
            <Row label="After five years" v={d.lessor.receipts.later} />
            <Row label="Total" v={d.lessor.receipts.total} strong />
          </Card>
        </>
      )}
    </div>
  );
}

function LeaseDialog({ existing, role, onClose, onSaved }: { existing: LeaseDetail | null; role: LeaseRole; onClose: () => void; onSaved: (id: string) => void }) {
  const branches = useAppStore((s) => s.branches);
  const activeBranch = useAppStore((s) => s.activeBranchId);
  const assetAccounts = useAppStore((s) => s.accounts).filter((a) => a.type === 'asset' && !a.isArchived);
  const lessor = role === 'lessor';
  const [f, setF] = useState(() => existing ? {
    name: existing.name, lessorId: existing.lessorId, branchId: existing.branchId, standard: existing.standard, classification: existing.classification,
    commencement: existing.commencement, termMonths: String(existing.termMonths), paymentPaise: existing.paymentPaise, frequency: existing.frequency,
    timing: existing.timing, ratePct: String(existing.ratePct), taxRatePct: existing.taxRatePct == null ? '' : String(existing.taxRatePct), notes: existing.notes ?? '',
    idcPaise: existing.idcPaise, prepaidPaise: existing.prepaidPaise, incentivePaise: existing.incentivePaise, residualPaise: existing.residualPaise,
    derecognizeAccountId: existing.derecognizeAccountId ?? '', carryingAmountPaise: existing.carryingAmountPaise,
  } : {
    name: '', lessorId: '', branchId: activeBranch || branches[0]?.id || '', standard: 'ifrs16' as LeaseStandard, classification: (lessor ? 'operating' : 'finance') as LeaseClass,
    commencement: today(), termMonths: '36', paymentPaise: 0, frequency: 'monthly' as LeaseFrequency, timing: 'advance' as LeaseTiming, ratePct: '6', taxRatePct: '', notes: '',
    idcPaise: 0, prepaidPaise: 0, incentivePaise: 0, residualPaise: 0, derecognizeAccountId: '', carryingAmountPaise: 0,
  });
  const [busy, setBusy] = useState(false);
  const std = (lessor ? LESSOR_STANDARDS : LEASE_STANDARDS).find((s) => s.value === f.standard)!;
  const lessorFinance = lessor && f.classification === 'finance';
  useEffect(() => {
    if (!std.classes.some((c) => c.value === f.classification)) setF((x) => ({ ...x, classification: std.classes[0].value }));
  }, [std, f.classification]);
  const terms = {
    standard: f.standard, classification: f.classification, commencement: f.commencement, termMonths: Number(f.termMonths),
    paymentCents: f.paymentPaise, frequency: f.frequency, timing: f.timing, ratePct: Number(f.ratePct), role,
    idcCents: lessor ? 0 : f.idcPaise, prepaidCents: lessor ? 0 : f.prepaidPaise, incentiveCents: lessor ? 0 : f.incentivePaise, residualCents: lessorFinance ? f.residualPaise : 0,
  };
  const problem = leaseProblem(terms);
  const preview = useMemo(() => { if (problem) return null; try { return leaseSchedule(terms); } catch { return null; } }, [problem, JSON.stringify(terms)]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = async () => {
    if (problem) { toast.error(problem); return; }
    if (!f.name.trim() || !f.lessorId) { toast.error(lessor ? 'Give the lease a name and choose the lessee.' : 'Give the lease a name and choose the lessor.'); return; }
    setBusy(true);
    try {
      const r = await api.post<{ id: string }>('/api/leases', {
        action: 'save', ...(existing ? { id: existing.id } : {}),
        lease: {
          ...terms, branchId: f.branchId, name: f.name, lessorId: f.lessorId, paymentPaise: f.paymentPaise, taxRatePct: f.taxRatePct === '' ? null : Number(f.taxRatePct), notes: f.notes || null,
          role, idcPaise: terms.idcCents, prepaidPaise: terms.prepaidCents, incentivePaise: terms.incentiveCents, residualPaise: terms.residualCents,
          derecognizeAccountId: lessorFinance && f.derecognizeAccountId ? f.derecognizeAccountId : null, carryingAmountPaise: lessorFinance ? f.carryingAmountPaise : 0,
        },
      });
      toast.success(existing ? 'Lease saved' : 'Lease entered as a draft', { description: 'Start it to put it in the books.' });
      onSaved(r.id);
    } catch (e) { toast.error('Not saved', { description: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-2xl" data-slot="lease-dialog">
        <DialogHeader>
          <DialogTitle>{existing ? 'Edit lease' : lessor ? 'New lease out (as lessor)' : 'New lease'}</DialogTitle>
          <DialogDescription>The schedule is worked out from these terms and kept. Nothing is posted until the lease is started.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="What is leased" required className="sm:col-span-2"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Warehouse, 220 King Street West" data-slot="lease-name" /></Field>
          <Field label={lessor ? 'Lessee' : 'Lessor'} required><ContactPicker kind={lessor ? 'customer' : 'vendor'} value={f.lessorId} onChange={(v) => setF({ ...f, lessorId: v })} /></Field>
          <Field label="Branch">
            <select className={sel} value={f.branchId} onChange={(e) => setF({ ...f, branchId: e.target.value })}>{branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select>
          </Field>
          <Field label="Framework">
            <select className={sel} value={f.standard} onChange={(e) => setF({ ...f, standard: e.target.value as LeaseStandard })} data-slot="lease-standard">
              {(lessor ? LESSOR_STANDARDS : LEASE_STANDARDS).map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </Field>
          <Field label="Kind of lease">
            <select className={sel} value={f.classification} onChange={(e) => setF({ ...f, classification: e.target.value as LeaseClass })} data-slot="lease-class">
              {std.classes.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
            </select>
          </Field>
          <Field label="Commencement date" required><Input type="date" value={f.commencement} onChange={(e) => setF({ ...f, commencement: e.target.value })} /></Field>
          <Field label="Term (months)" required><Input type="number" min={1} value={f.termMonths} onChange={(e) => setF({ ...f, termMonths: e.target.value })} data-slot="lease-term" /></Field>
          <Field label="Payment, before tax" required><MoneyInput valuePaise={f.paymentPaise} onChangePaise={(v) => setF({ ...f, paymentPaise: v })} /></Field>
          <Field label="Paid">
            <div className="flex gap-2">
              <select className={sel} value={f.frequency} onChange={(e) => setF({ ...f, frequency: e.target.value as LeaseFrequency })}>
                <option value="monthly">Monthly</option><option value="quarterly">Quarterly</option><option value="annual">Yearly</option>
              </select>
              <select className={sel} value={f.timing} onChange={(e) => setF({ ...f, timing: e.target.value as LeaseTiming })}>
                <option value="advance">In advance</option><option value="arrears">In arrears</option>
              </select>
            </div>
          </Field>
          <Field label="Discount rate (% a year)" hint="The incremental borrowing rate, or the rate implicit in the lease"><Input type="number" step="0.01" min={0} value={f.ratePct} onChange={(e) => setF({ ...f, ratePct: e.target.value })} data-slot="lease-rate" /></Field>
          <Field label="Sales tax on each payment (%)" hint="Blank: the province's rate (Canada), or none"><Input type="number" step="0.001" min={0} value={f.taxRatePct} onChange={(e) => setF({ ...f, taxRatePct: e.target.value })} /></Field>
          {!lessor && leaseTreatment(f.standard, f.classification) !== 'off' && (
            <>
              <Field label="Initial direct costs" hint="Booked to Lease Commencement Clearing when paid"><MoneyInput valuePaise={f.idcPaise} onChangePaise={(v) => setF({ ...f, idcPaise: v })} /></Field>
              <Field label="Paid before commencement"><MoneyInput valuePaise={f.prepaidPaise} onChangePaise={(v) => setF({ ...f, prepaidPaise: v })} /></Field>
              <Field label="Incentives received"><MoneyInput valuePaise={f.incentivePaise} onChangePaise={(v) => setF({ ...f, incentivePaise: v })} /></Field>
            </>
          )}
          {lessorFinance && (
            <>
              <Field label="Asset leased out, from account" required>
                <select className={sel} value={f.derecognizeAccountId} onChange={(e) => setF({ ...f, derecognizeAccountId: e.target.value })} data-slot="lease-derecognize">
                  <option value="">Choose…</option>{assetAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}
                </select>
              </Field>
              <Field label="Its carrying amount"><MoneyInput valuePaise={f.carryingAmountPaise} onChangePaise={(v) => setF({ ...f, carryingAmountPaise: v })} /></Field>
              <Field label="Unguaranteed residual value"><MoneyInput valuePaise={f.residualPaise} onChangePaise={(v) => setF({ ...f, residualPaise: v })} /></Field>
            </>
          )}
          <Field label="Notes" className="sm:col-span-2"><Input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} placeholder="Renewal option, escalation clause…" /></Field>
        </div>
        <div className="rounded-md border bg-muted/30 p-3 text-[13px]" data-slot="lease-preview">
          {problem ? <p className="text-destructive">{problem}</p> : preview && (
            <>
              {lessor
                ? (preview.treatment !== 'off'
                  ? <p>Net investment at commencement <b className="tabular" data-slot="lease-preview-liability">{money(preview.initialLiabilityCents)}</b> · interest income over the term {money(preview.totalInterestCents)} · selling {preview.initialLiabilityCents >= f.carryingAmountPaise ? 'profit' : 'loss'} {money(Math.abs(preview.initialLiabilityCents - f.carryingAmountPaise))}.</p>
                  : <p>{preview.periods} payments of {money(f.paymentPaise)}, {money(preview.totalPaymentsCents)} in all, invoiced as lease income; the asset stays in the books.</p>)
                : <>
                  <p>{TREATMENT[leaseTreatment(f.standard, f.classification)]}.</p>
                  {preview.treatment !== 'off'
                    ? <p>Lease liability at commencement <b className="tabular" data-slot="lease-preview-liability">{money(preview.initialLiabilityCents)}</b> · right-of-use asset {money(preview.initialRouCents)} · interest over the term {money(preview.totalInterestCents)} · {preview.periods} payments of {money(f.paymentPaise)}.</p>
                    : <p>{preview.periods} payments of {money(f.paymentPaise)}, {money(preview.totalPaymentsCents)} in all, booked to rent.</p>}
                </>}
            </>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={save} disabled={busy} data-slot="lease-save">{busy ? 'Saving…' : existing ? 'Save' : 'Enter lease'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
