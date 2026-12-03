'use client';

// A Canadian company's employer payroll taxes (migration 150): each month's
// figure worked out from the posted pay runs, posted a month at a time, paid
// to each authority, and the settings that decide them
// (lib/server/payroll/canada-employer-taxes.ts).

import { useState } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { MoneyInput } from '@/components/shared/form-bits';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { useAppStore } from '@/lib/store';
import { usePermission } from '@/lib/store/hooks';
import { formatINR } from '@/lib/money';
import { PROVINCES } from '@/lib/tax/canada';

type Paise = number;
type Key = 'hsf' | 'cnt' | 'wsdrf' | 'cnesst' | 'eht_on' | 'eht_bc' | 'levy_mb' | 'hapset_nl' | 'wcb';
type Liability = 'eht' | 'quebec' | 'wcb';
interface Settings { hsfSector: 'other' | 'primary'; exemptions: Record<string, number | null | undefined>; wcb: Record<string, { ratePct: number; maxCents?: number | null }>; wsdrfTraining: Record<string, number> }
interface Year {
  year: number; note: string | null; settings: Settings;
  payroll: { totalPaise: Paise; byProvince: Record<string, Paise>; lastYearPaise: Paise };
  rates: { hsfPct: number; ontarioPct: number };
  months: { period: string; hasPay: boolean; payrollPaise: Paise; amounts: Record<Key, Paise>; totalPaise: Paise; posted: { entryId: string | null; at: string } | null; hsfRatePct: number }[];
  taxes: { key: Key; label: string; liability: Liability; due: string; owedPaise: Paise; accruedPaise: Paise }[];
  liabilities: { liability: Liability; accruedPaise: Paise; paidPaise: Paise; balancePaise: Paise }[];
  payments: { id: string; liability: Liability; paidOn: string; amountPaise: Paise; reference: string | null }[];
}

const LIABILITY_NAME: Record<Liability, string> = { eht: 'Employer health taxes', quebec: 'Quebec employer contributions', wcb: 'Workers\' compensation' };
const money = (p: Paise) => formatINR(p);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');

export function CaEmployerTaxes() {
  const canEdit = usePermission('payroll', 'create');
  const banks = useAppStore((s) => s.bankAccounts).filter((b) => b.kind === 'bank');
  const [year, setYear] = useState(new Date().getFullYear());
  const data = useApi(() => api.get<Year>('/api/payroll/canada', { view: 'employer-taxes', year }), [year]);
  const [busy, setBusy] = useState(false);
  const [pay, setPay] = useState<{ liability: Liability; amount: Paise; paidOn: string; bank: string; reference: string } | null>(null);
  const [edit, setEdit] = useState<Settings | null>(null);
  const d = data.data;
  const post = async (body: Record<string, unknown>, ok: string) => {
    setBusy(true);
    try { await api.post('/api/payroll/canada', body); toast.success(ok); data.refetch(); return true; } catch (e) { toast.error('Not done', { description: errorText(e) }); return false; } finally { setBusy(false); }
  };
  const nextToPost = d?.months.find((m) => !m.posted && m.totalPaise !== 0 && m.hasPay);
  return (
    <div className="space-y-4" data-slot="ca-employer-taxes">
      <p className="max-w-4xl text-[13px] text-muted-foreground">
        What the employer alone pays on its payroll: Quebec&apos;s Health Services Fund, labour standards (CNT), skills fund (WSDRF) and CNESST;
        Ontario&apos;s and BC&apos;s Employer Health Tax; Manitoba&apos;s levy; Newfoundland and Labrador&apos;s HAPSET; workers&apos; compensation elsewhere.
        Worked out from the posted pay runs, year to date, so an exemption or a notch falls in the month payroll crosses it. Rates read 2 December 2026
        from the authorities and payroll publishers: have a payroll professional confirm them.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Input type="number" className="h-9 w-28" value={year} onChange={(e) => setYear(Number(e.target.value) || year)} aria-label="Year" />
        {d?.note && <span className="text-[12px] text-amber-700">{d.note}</span>}
        {canEdit && d && <Button size="sm" variant="outline" className="ml-auto" onClick={() => setEdit(structuredClone(d.settings))} data-slot="et-settings">Settings</Button>}
      </div>

      {edit && (
        <Card className="space-y-3 p-4 text-[13px]" data-slot="et-settings-form">
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="space-y-1"><span className="block text-[11px] font-medium uppercase tracking-wide text-muted-foreground">HSF sector</span>
              <select className="h-9 w-full rounded-md border bg-background px-2" value={edit.hsfSector} onChange={(e) => setEdit({ ...edit, hsfSector: e.target.value as Settings['hsfSector'] })}>
                <option value="other">Services, construction and others</option><option value="primary">Primary and manufacturing</option>
              </select></label>
            <label className="space-y-1"><span className="block text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Ontario EHT exemption claimed</span>
              <MoneyInput valuePaise={edit.exemptions.on ?? 1_000_000_00} onChangePaise={(v) => setEdit({ ...edit, exemptions: { ...edit.exemptions, on: v } })} />
              <span className="block text-[11px] text-muted-foreground">$1,000,000 for an eligible private employer (payroll up to $5 million); associated employers share it; 0 if not eligible.</span></label>
            <label className="space-y-1"><span className="block text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Training spent this year (WSDRF)</span>
              <MoneyInput valuePaise={edit.wsdrfTraining[String(year)] ?? 0} onChangePaise={(v) => setEdit({ ...edit, wsdrfTraining: { ...edit.wsdrfTraining, [String(year)]: v } })} /></label>
          </div>
          <p className="text-[12px] font-medium">Workers&apos; compensation: the rate your board assigned, as a % of insurable earnings (QC is CNESST)</p>
          <div className="grid gap-2 sm:grid-cols-4">
            {PROVINCES.map((p) => (
              <label key={p.code} className="flex items-center gap-2 text-[12.5px]"><span className="w-8 font-medium">{p.code}</span>
                <Input inputMode="decimal" className="h-8 w-20" placeholder="—" value={edit.wcb[p.code]?.ratePct ?? ''} aria-label={`${p.code} workers' compensation rate`}
                  onChange={(e) => {
                    const v = e.target.value.trim();
                    const wcb = { ...edit.wcb };
                    if (!v) delete wcb[p.code]; else wcb[p.code] = { ...wcb[p.code], ratePct: Number(v) };
                    setEdit({ ...edit, wcb });
                  }} />%</label>
            ))}
          </div>
          <div className="flex gap-2">
            <Button size="sm" disabled={busy} onClick={() => void post({ action: 'employer-tax-settings', settings: edit }, 'Saved').then((ok) => ok && setEdit(null))} data-slot="et-settings-save">Save</Button>
            <Button size="sm" variant="ghost" onClick={() => setEdit(null)}>Cancel</Button>
          </div>
        </Card>
      )}

      {d && (
        <>
          <Card className="grid gap-x-8 gap-y-1 p-4 text-[13px] sm:grid-cols-3" data-slot="et-summary">
            <p className="flex justify-between"><span className="text-muted-foreground">Payroll this year</span><span className="tabular">{money(d.payroll.totalPaise)}</span></p>
            <p className="flex justify-between"><span className="text-muted-foreground">HSF rate</span><span className="tabular" data-slot="et-hsf-rate">{d.rates.hsfPct}%</span></p>
            <p className="flex justify-between"><span className="text-muted-foreground">Ontario EHT rate</span><span className="tabular">{d.rates.ontarioPct}%</span></p>
            {Object.entries(d.payroll.byProvince).map(([p, v]) => <p key={p} className="flex justify-between text-[12px]"><span className="text-muted-foreground">{p} payroll</span><span className="tabular">{money(v)}</span></p>)}
          </Card>
          <Card className="overflow-x-auto p-0">
            <table className="w-full text-[12.5px]" data-slot="et-taxes">
              <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground"><tr><th className="px-3 py-2 text-left">Tax</th><th className="px-3 py-2 text-right">Owed to date</th><th className="px-3 py-2 text-right">Posted</th><th className="px-3 py-2 text-left">When it is paid</th></tr></thead>
              <tbody>
                {d.taxes.map((t) => (
                  <tr key={t.key} className="border-t align-top" data-slot="et-tax" data-key={t.key}><td className="px-3 py-2 font-medium">{t.label}</td><td className="px-3 py-2 text-right tabular">{money(t.owedPaise)}</td><td className="px-3 py-2 text-right tabular">{money(t.accruedPaise)}</td><td className="px-3 py-2 text-[11.5px] text-muted-foreground">{t.due}</td></tr>
                ))}
                {!d.taxes.length && <tr><td colSpan={4} className="px-3 py-4 text-center text-muted-foreground">No employer taxes on this year&apos;s posted pay runs yet (each has an exemption, or a rate to set under Settings).</td></tr>}
              </tbody>
            </table>
          </Card>
          <Card className="overflow-x-auto p-0">
            <table className="w-full text-[12.5px]" data-slot="et-months">
              <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground"><tr><th className="px-3 py-2 text-left">Month</th><th className="px-3 py-2 text-right">Payroll</th><th className="px-3 py-2 text-right">Employer taxes</th><th className="px-3 py-2 text-left">Ledger</th></tr></thead>
              <tbody>
                {d.months.filter((m) => m.hasPay || m.posted || m.totalPaise).map((m) => (
                  <tr key={m.period} className="border-t" data-slot="et-month" data-period={m.period} data-posted={m.posted ? '1' : '0'}>
                    <td className="px-3 py-2">{m.period}</td><td className="px-3 py-2 text-right tabular">{money(m.payrollPaise)}</td><td className="px-3 py-2 text-right tabular">{money(m.totalPaise)}</td>
                    <td className="px-3 py-2">{m.posted
                      ? <span className="flex items-center gap-2"><Badge variant="outline" className="border-emerald-500/40 text-[10px]">Posted</Badge>{canEdit && <Button size="xs" variant="ghost" disabled={busy} onClick={() => void post({ action: 'employer-tax-unpost', period: m.period }, `${m.period} taken back`)}>Take back</Button>}</span>
                      : canEdit && nextToPost?.period === m.period ? <Button size="xs" disabled={busy} onClick={() => void post({ action: 'employer-tax-post', period: m.period }, `${m.period} posted`)} data-slot="et-post">Post</Button>
                      : <span className="text-muted-foreground">{m.totalPaise ? 'Not posted' : '—'}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
          <Card className="space-y-2 p-4 text-[13px]" data-slot="et-liabilities">
            <p className="font-semibold">Owed to each authority</p>
            {d.liabilities.map((l) => (
              <div key={l.liability} className="flex flex-wrap items-center gap-3 border-t pt-2 first:border-0 first:pt-0">
                <span className="w-56">{LIABILITY_NAME[l.liability]}</span>
                <span className="text-muted-foreground">posted {money(l.accruedPaise)} · paid {money(l.paidPaise)} ·</span>
                <span className="font-medium tabular">{money(l.balancePaise)} owed</span>
                {canEdit && l.balancePaise > 0 && <Button size="xs" variant="outline" onClick={() => setPay({ liability: l.liability, amount: l.balancePaise, paidOn: new Date().toISOString().slice(0, 10), bank: banks[0]?.id ?? '', reference: '' })} data-slot={`et-pay-${l.liability}`}>Record payment</Button>}
              </div>
            ))}
            {pay && (
              <div className="flex flex-wrap items-end gap-2 rounded-md border bg-muted/20 p-2" data-slot="et-pay-form">
                <span className="text-[12px] font-medium">{LIABILITY_NAME[pay.liability]}</span>
                <div className="w-36"><MoneyInput valuePaise={pay.amount} onChangePaise={(v) => setPay({ ...pay, amount: v })} /></div>
                <Input type="date" className="h-9 w-40" value={pay.paidOn} onChange={(e) => setPay({ ...pay, paidOn: e.target.value })} aria-label="Paid on" />
                <select className="h-9 rounded-md border bg-background px-2 text-[13px]" value={pay.bank} onChange={(e) => setPay({ ...pay, bank: e.target.value })} aria-label="Paid from">
                  {banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
                <Input className="h-9 w-40" placeholder="Reference" value={pay.reference} onChange={(e) => setPay({ ...pay, reference: e.target.value })} />
                <Button size="sm" disabled={busy || !pay.bank || !pay.amount} onClick={() => void post({ action: 'employer-tax-pay', liability: pay.liability, amountPaise: pay.amount, paidOn: pay.paidOn, bankAccountId: Number(pay.bank), reference: pay.reference || null }, 'Payment recorded').then((ok) => ok && setPay(null))}>Save</Button>
                <Button size="sm" variant="ghost" onClick={() => setPay(null)}>Cancel</Button>
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
