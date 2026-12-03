'use client';

// The T2's Schedule 1 and the year's tax estimate (2026-12-03): net income
// from the GIFI to net income for tax purposes, taxable income, and the
// federal and provincial tax on it (lib/server/reports/canada-t2.ts,
// lib/tax/canada-corporate.ts).

import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { MoneyInput } from '@/components/shared/form-bits';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { usePermission } from '@/lib/store/hooks';
import { formatINR } from '@/lib/money';

type Paise = number;
interface Line { line: string; label: string; amountPaise: Paise; source: string }
interface Settings { ccpc: boolean; businessLimitSharePct: number; years: Record<string, { lossesAppliedPaise?: number; otherAdditionsPaise?: number; otherDeductionsPaise?: number }> }
interface Schedule1 {
  year: number; period: { from: string; to: string }; province: string; settings: Settings;
  netIncomePaise: Paise; additions: Line[]; totalAdditionsPaise: Paise; deductions: Line[]; totalDeductionsPaise: Paise; netIncomeForTaxPaise: Paise;
  taxable: { donationsPaise: Paise; lossesPaise: Paise; taxableIncomePaise: Paise; lossThisYearPaise: Paise };
  estimate: {
    smallBusinessCents: Paise; generalCents: Paise; totalCents: Paise; instalmentsNeeded: boolean; balanceDue: string; notes: string[];
    federal: { smallBusinessCents: Paise; generalCents: Paise; totalCents: Paise };
    provincial: { lowerPct: number; generalPct: number; smallBusinessCents: Paise; generalCents: Paise; totalCents: Paise; limitCents: Paise };
  };
  booked: { incomeTaxPaise: Paise };
  notes: string[];
}

const money = (p: Paise) => formatINR(p);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const Row = ({ label, value, strong, slot }: { label: string; value: Paise; strong?: boolean; slot?: string }) => (
  <div className={strong ? 'flex justify-between border-t pt-1 font-semibold' : 'flex justify-between'} data-slot={slot}>
    <span className={strong ? '' : 'text-muted-foreground'}>{label}</span><span className="tabular">{money(value)}</span>
  </div>
);

export function Schedule1Tab({ year }: { year: number }) {
  const canEdit = usePermission('settings', 'edit');
  const data = useApi(() => api.get<Schedule1>('/api/tax-returns/canada', { view: 'schedule1', year }), [year]);
  const [edit, setEdit] = useState<Settings | null>(null);
  const [busy, setBusy] = useState(false);
  const d = data.data;
  if (!d) return <p className="pt-2 text-sm text-muted-foreground">{data.error ?? 'Working out Schedule 1…'}</p>;
  const y = String(year);
  const save = async () => {
    if (!edit) return;
    setBusy(true);
    try { await api.post('/api/tax-returns/canada', { action: 't2-settings', ...edit }); toast.success('Saved'); setEdit(null); data.refetch(); } catch (e) { toast.error('Not saved', { description: errorText(e) }); } finally { setBusy(false); }
  };
  const e = d.estimate;
  return (
    <div className="space-y-3 pt-2" data-slot="schedule1">
      <p className="max-w-4xl text-[12.5px] text-muted-foreground">
        Tax year {d.period.from} to {d.period.to}, in {d.province}. From the net income the GIFI reports, what the books deducted and the Income Tax Act does not allow is
        added back, and the capital cost allowance taken off, to reach net income for tax purposes; then taxable income and the year&apos;s tax. The T2 itself is filed
        with certified tax software; these are the figures it takes, and an estimate to plan by. An accountant should review them.
      </p>
      <div className="grid gap-4 xl:grid-cols-2">
        <Card className="space-y-1 p-4 text-[13px]" data-slot="schedule1-lines">
          <p className="mb-1 text-[12px] font-semibold uppercase tracking-wide">Schedule 1 · net income for tax purposes</p>
          <Row label="Net income after taxes (GIFI 9999)" value={d.netIncomePaise} slot="s1-net-income" />
          <p className="pt-2 text-[12px] font-medium">Add</p>
          {d.additions.map((l) => <Row key={l.line} label={`${l.line} ${l.label}`} value={l.amountPaise} slot={`s1-${l.line}`} />)}
          <Row label="Total additions (500)" value={d.totalAdditionsPaise} strong />
          <p className="pt-2 text-[12px] font-medium">Deduct</p>
          {d.deductions.map((l) => <Row key={l.line} label={`${l.line} ${l.label}`} value={l.amountPaise} slot={`s1-${l.line}`} />)}
          <Row label="Total deductions (510)" value={d.totalDeductionsPaise} strong />
          <Row label="Net income for tax purposes (T2 line 300)" value={d.netIncomeForTaxPaise} strong slot="s1-for-tax" />
        </Card>
        <div className="space-y-3">
          <Card className="space-y-1 p-4 text-[13px]" data-slot="schedule1-taxable">
            <p className="mb-1 text-[12px] font-semibold uppercase tracking-wide">Taxable income</p>
            <Row label="Net income for tax purposes" value={d.netIncomeForTaxPaise} />
            <Row label="Charitable donations (line 311, at most 75%)" value={-d.taxable.donationsPaise} />
            <Row label="Non-capital losses of earlier years (line 331)" value={-d.taxable.lossesPaise} />
            <Row label="Taxable income (line 360)" value={d.taxable.taxableIncomePaise} strong slot="s1-taxable" />
            {d.taxable.lossThisYearPaise > 0 && <p className="text-[12px] text-amber-700">A non-capital loss of {money(d.taxable.lossThisYearPaise)} this year: carry it back up to three years or forward up to twenty.</p>}
          </Card>
          <Card className="space-y-1 p-4 text-[13px]" data-slot="schedule1-estimate">
            <p className="mb-1 text-[12px] font-semibold uppercase tracking-wide">Tax estimate</p>
            <Row label={`Federal: 9% on ${money(e.smallBusinessCents)} (small business deduction)`} value={e.federal.smallBusinessCents} />
            <Row label={`Federal: 15% on ${money(e.generalCents)}`} value={e.federal.generalCents} />
            <Row label={`${d.province}: ${e.provincial.lowerPct}% to its ${money(e.provincial.limitCents)} limit`} value={e.provincial.smallBusinessCents} />
            <Row label={`${d.province}: ${e.provincial.generalPct}% on the rest`} value={e.provincial.generalCents} />
            <Row label="Estimated tax for the year" value={e.totalCents} strong slot="s1-tax" />
            <Row label="Income tax booked so far (GIFI 9990)" value={d.booked.incomeTaxPaise} />
            <p className="pt-1 text-[12px] text-muted-foreground">
              Balance due by {e.balanceDue}. {e.instalmentsNeeded ? 'Over $3,000: instalments are owed through the year (monthly, or quarterly for an eligible CCPC).' : 'At $3,000 or less, no instalments are needed.'}
            </p>
            {[...e.notes, ...d.notes].map((n) => <p key={n} className="text-[12px] text-muted-foreground">{n}</p>)}
          </Card>
          {canEdit && (edit ? (
            <Card className="space-y-2 p-4 text-[13px]" data-slot="schedule1-settings">
              <label className="flex items-center gap-2"><input type="checkbox" className="accent-primary" checked={edit.ccpc} onChange={(x) => setEdit({ ...edit, ccpc: x.target.checked })} />A Canadian-controlled private corporation (CCPC)</label>
              <label className="flex items-center gap-2">Share of the $500,000 business limit claimed
                <Input type="number" min={0} max={100} className="h-8 w-20" value={edit.businessLimitSharePct} onChange={(x) => setEdit({ ...edit, businessLimitSharePct: Number(x.target.value) })} />%</label>
              {(['lossesAppliedPaise', 'otherAdditionsPaise', 'otherDeductionsPaise'] as const).map((k) => (
                <label key={k} className="flex items-center justify-between gap-2">
                  <span>{k === 'lossesAppliedPaise' ? `Non-capital losses applied in ${y}` : k === 'otherAdditionsPaise' ? `Other additions in ${y} (199)` : `Other deductions in ${y} (499)`}</span>
                  <span className="w-40"><MoneyInput valuePaise={edit.years[y]?.[k] ?? 0} onChangePaise={(v) => setEdit({ ...edit, years: { ...edit.years, [y]: { ...edit.years[y], [k]: v } } })} /></span>
                </label>
              ))}
              <div className="flex gap-2"><Button size="sm" disabled={busy} onClick={() => void save()}>Save</Button><Button size="sm" variant="ghost" onClick={() => setEdit(null)}>Cancel</Button></div>
            </Card>
          ) : <Button size="sm" variant="outline" onClick={() => setEdit(structuredClone(d.settings))} data-slot="schedule1-edit">Settings and entered amounts</Button>)}
        </div>
      </div>
    </div>
  );
}
