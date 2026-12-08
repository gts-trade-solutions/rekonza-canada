'use client';

// A Canadian company's payroll (migration 141): pay runs, employees, what is
// remitted to the CRA and Revenu Québec, the year's T4 slips and an
// employee's Record of Employment. Every figure comes from the server
// (lib/server/payroll/canada-payroll.ts), which works the deductions out by
// the CRA's Payroll Deductions Formulas (lib/payroll/canada.ts).

import { Suspense, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { toast } from 'sonner';
import { AlertTriangle, Printer } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { CaEmployerTaxes } from '@/components/payroll/ca-employer-taxes';
import { EfileButton, EfileSettings } from '@/components/payroll/ca-efile';
import { downloadCsv } from '@/components/shared/report-shell';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { useAppStore } from '@/lib/store';
import { formatINR, toPaise } from '@/lib/money';
import { PROVINCES } from '@/lib/tax/canada';
import { PAY_FREQUENCIES, ROE_REASONS, type PayFrequency } from '@/lib/payroll/canada';
import { cn } from '@/lib/utils';
import { dayLabel } from '@/lib/date-range';

type Paise = number;
type Tab = 'runs' | 'employees' | 'remittances' | 't4' | 'rl1' | 'roe' | 'employer-taxes';
const TABS: Tab[] = ['runs', 'employees', 'remittances', 't4', 'rl1', 'roe', 'employer-taxes'];

interface RunSummary { id: string; frequency: PayFrequency; periodStart: string; periodEnd: string; payDate: string; status: string; employees: number; grossPaise: Paise; netPaise: Paise; withheldPaise: Paise; employerPaise: Paise }
interface RunLine {
  employeeId: string; code: string; name: string; payType: string; province: string; hours: number; regularPaise: Paise; overtimePaise: Paise; vacationPaise: Paise;
  bonusPaise: Paise; otherTaxablePaise: Paise; grossPaise: Paise; preTaxPaise: Paise; cppPaise: Paise; cpp2Paise: Paise; eiPaise: Paise; qpipPaise: Paise;
  federalTaxPaise: Paise; provincialTaxPaise: Paise; otherDeductionsPaise: Paise; netPaise: Paise; employerCppPaise: Paise; employerEiPaise: Paise; employerQpipPaise: Paise;
  /** Expense claims repaid beside net pay, outside gross (migration 148). */
  reimbursementPaise?: Paise;
}
interface RunDetail {
  id: string; frequency: PayFrequency; periodStart: string; periodEnd: string; payDate: string; status: string; paidOn: string | null; notes: string[];
  lines: RunLine[];
  totals: { employees: number; grossPaise: Paise; cppPaise: Paise; eiPaise: Paise; qpipPaise: Paise; federalTaxPaise: Paise; provincialTaxPaise: Paise; netPaise: Paise; employerPaise: Paise; costPaise: Paise };
}
interface Employee {
  id: string; code: string; name: string; email: string | null; branchId: string; province: string; provinceName: string; dateOfJoining: string; dateOfLeaving: string | null;
  designation: string | null; sinMasked: string; hasSin: boolean; payFrequency: PayFrequency; payType: 'salary' | 'hourly'; annualSalaryPaise: Paise | null;
  hourlyRatePaise: Paise | null; hoursPerPeriod: number | null; vacationPct: number; td1FederalPaise: Paise | null; td1ProvincialPaise: Paise | null;
  extraTaxPaise: Paise; cppExempt: boolean; eiExempt: boolean; roeReason: string | null;
  td1xIncomePaise: Paise | null; td1xExpensesPaise: Paise | null;
  home: { line1: string | null; line2: string | null; city: string | null; province: string | null; postalCode: string | null; country: string | null };
}
interface Remittance { authority: 'CRA' | 'RQ'; period: string; dueDate: string; pensionPaise: Paise; insurancePaise: Paise; incomeTaxPaise: Paise; totalPaise: Paise; paid: { amountPaise: Paise; paidOn: string; reference: string | null } | null }
interface T4Slip { employeeId: string; code: string; name: string; sinMasked: string; province: string; box14: Paise; box16: Paise; box16A: Paise; box17: Paise; box17A: Paise; box18: Paise; box20: Paise; box22: Paise; box24: Paise; box26: Paise; box55: Paise; box56: Paise }
interface Rl1Slip { employeeId: string; code: string; name: string; sinMasked: string; boxA: Paise; boxBA: Paise; boxBB: Paise; boxC: Paise; boxD: Paise; boxE: Paise; boxG: Paise; boxH: Paise; boxI: Paise }
interface Rl1Response {
  year: number; dueDate: string; quebecId: string | null; slips: Rl1Slip[];
  summary: {
    slips: number; boxA: Paise; quebecTax: Paise; qppEmployees: Paise; qppEmployer: Paise; qpipEmployees: Paise; qpipEmployer: Paise;
    deductions: Paise; deductionsRemitted: Paise;
    employer: { quebecPayroll: Paise; hsfRatePct: number; hsf: Paise; cntBase: Paise; cntRatePct: number; cnt: Paise; wsdrf: Paise; wsdrfTraining: Paise; total: Paise; paid: Paise };
    total: Paise; remitted: Paise; difference: Paise;
  };
}
interface T4Response { year: number; slips: T4Slip[]; summary: { slips: number; box14: Paise; box16: Paise; box18: Paise; box22: Paise; employerCpp: Paise; employerEi: Paise; totalDeductions: Paise; remitted: Paise; difference: Paise } }
interface Roe {
  employee: { name: string; code: string; sinMasked: string }; block6PayPeriodType: string; block10FirstDayWorked: string; block11LastDayPaid: string;
  block12FinalPayPeriodEnding: string; block15ATotalInsurableHours: number; block15BTotalInsurableEarnings: Paise;
  block15CEarningsByPeriod: { period: number; periodEnd: string; insurablePaise: Paise }[]; block16Reason: { code: string; label: string } | null;
  block17AVacationPay: Paise; lookback: { hoursPeriods: number; earningsPeriods: number; periodsOnFile: number }; missing: string[];
}

const money = (p: Paise) => formatINR(p);
const today = () => new Date().toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const sel = 'h-9 w-full rounded-[var(--radius-button)] border border-input bg-surface px-2 text-[13px]';

export default function Page() {
  const country = useAppStore((s) => s.org?.country);
  if (country && country !== 'CA') {
    return (
      <div className="max-w-xl space-y-2 p-2" data-slot="ca-payroll-not-canadian">
        <h1 className="text-xl font-semibold">Canadian payroll</h1>
        <p className="text-sm text-muted-foreground">This is a Canadian company&apos;s payroll: CPP, EI and income tax. This company runs its payroll under Payroll.</p>
      </div>
    );
  }
  if (!country) return null;
  return <Suspense fallback={null}><CanadaPayroll /></Suspense>;
}

function CanadaPayroll() {
  const params = useSearchParams();
  const router = useRouter();
  const tabOf = (v: string | null): Tab => (TABS.includes(v as Tab) ? (v as Tab) : 'runs');
  const [tab, setTab] = useState<Tab>(() => tabOf(params.get('tab')));
  useEffect(() => { setTab(tabOf(params.get('tab'))); }, [params]);
  const go = (t: Tab) => { setTab(t); router.replace(`/payroll/canada?tab=${t}`); };
  return (
    <div className="space-y-4" data-slot="ca-payroll">
      <div>
        <h1 className="text-xl font-semibold">Payroll</h1>
        <p className="text-[13px] text-muted-foreground">Pay runs with CPP (QPP in Quebec), EI, QPIP and income tax worked out by the CRA&apos;s Payroll Deductions Formulas; remittances, T4 slips and Records of Employment from the same pay.</p>
      </div>
      <Tabs value={tab} onValueChange={(v) => go(v as Tab)}>
        <TabsList>
          <TabsTrigger value="runs">Pay runs</TabsTrigger>
          <TabsTrigger value="employees">Employees</TabsTrigger>
          <TabsTrigger value="remittances">Remittances</TabsTrigger>
          <TabsTrigger value="t4">T4 slips</TabsTrigger>
          <TabsTrigger value="rl1">RL-1 slips (Quebec)</TabsTrigger>
          <TabsTrigger value="roe">Record of Employment</TabsTrigger>
          <TabsTrigger value="employer-taxes" data-slot="tab-employer-taxes">Employer taxes</TabsTrigger>
        </TabsList>
        <TabsContent value="runs"><Runs /></TabsContent>
        <TabsContent value="employees"><Employees /></TabsContent>
        <TabsContent value="remittances"><Remittances /></TabsContent>
        <TabsContent value="t4"><T4 /></TabsContent>
        <TabsContent value="rl1"><Rl1 /></TabsContent>
        <TabsContent value="roe"><RecordOfEmployment /></TabsContent>
        <TabsContent value="employer-taxes"><CaEmployerTaxes /></TabsContent>
      </Tabs>
    </div>
  );
}

// ── Pay runs ─────────────────────────────────────────────────────────────────

function Runs() {
  const runs = useApi(() => api.get<{ runs: RunSummary[] }>('/api/payroll/canada', { view: 'runs' }), []);
  const [open, setOpen] = useState<string | null>(null);
  const [frequency, setFrequency] = useState<PayFrequency>('biweekly');
  const [payDate, setPayDate] = useState(today());
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (!open && runs.data?.runs[0]) setOpen(runs.data.runs[0].id); }, [runs.data, open]);

  const prepare = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ id: string; notes: string[] }>('/api/payroll/canada', { action: 'prepare', frequency, payDate });
      toast.success('Pay run prepared');
      r.notes.forEach((n) => toast.message(n));
      setOpen(r.id);
      runs.refetch();
    } catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };

  return (
    <div className="space-y-4 pt-2">
      <Card className="flex flex-wrap items-end gap-3 p-4" data-slot="ca-new-run">
        <label className="space-y-1 text-[13px]">
          <span className="text-muted-foreground">Pay frequency</span>
          <select className={cn(sel, 'w-44')} value={frequency} onChange={(e) => setFrequency(e.target.value as PayFrequency)} data-slot="ca-run-frequency">
            {PAY_FREQUENCIES.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
          </select>
        </label>
        <label className="space-y-1 text-[13px]">
          <span className="text-muted-foreground">Pay day</span>
          <Input type="date" className="w-44" value={payDate} onChange={(e) => setPayDate(e.target.value)} data-slot="ca-run-paydate" />
        </label>
        <Button onClick={() => void prepare()} disabled={busy} data-slot="ca-run-prepare">{busy ? 'Preparing…' : 'Prepare pay run'}</Button>
        <p className="w-full text-[12px] text-muted-foreground">The period follows the last run of this frequency, or holds the pay day if there is none. The pay day&apos;s year decides the rates and maximums, and the T4 the pay belongs on.</p>
      </Card>
      <Card className="overflow-hidden p-0">
        <table className="w-full text-[13px]" data-slot="ca-runs">
          <thead className="bg-muted/60 text-[11px] uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-3 py-2 text-left">Period</th><th className="px-3 py-2 text-left">Pay day</th><th className="px-3 py-2 text-left">Frequency</th><th className="px-3 py-2 text-right">Employees</th><th className="px-3 py-2 text-right">Gross</th><th className="px-3 py-2 text-right">Withheld</th><th className="px-3 py-2 text-right">Net pay</th><th className="px-3 py-2 text-left">Status</th></tr>
          </thead>
          <tbody>
            {(runs.data?.runs ?? []).map((r) => (
              <tr key={r.id} onClick={() => setOpen(r.id)} className={cn('cursor-pointer border-t hover:bg-muted/40', open === r.id && 'bg-primary/5')} data-slot="ca-run-row">
                <td className="px-3 py-2">{r.periodStart} to {r.periodEnd}</td>
                <td className="px-3 py-2">{r.payDate}</td>
                <td className="px-3 py-2">{PAY_FREQUENCIES.find((f) => f.value === r.frequency)?.label}</td>
                <td className="px-3 py-2 text-right">{r.employees}</td>
                <td className="px-3 py-2 text-right tabular">{money(r.grossPaise)}</td>
                <td className="px-3 py-2 text-right tabular">{money(r.withheldPaise)}</td>
                <td className="px-3 py-2 text-right tabular">{money(r.netPaise)}</td>
                <td className="px-3 py-2"><StatusBadge status={r.status} /></td>
              </tr>
            ))}
            {runs.data && !runs.data.runs.length && <tr><td colSpan={8} className="px-3 py-4 text-muted-foreground">No pay runs yet. Add employees, then prepare the first run.</td></tr>}
          </tbody>
        </table>
      </Card>
      {open && <RunPanel key={open} id={open} onChange={() => runs.refetch()} onGone={() => { setOpen(null); runs.refetch(); }} />}
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const tone = status === 'paid' ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : status === 'posted' ? 'bg-blue-500/10 text-blue-700 dark:text-blue-300' : 'bg-amber-500/10 text-amber-700 dark:text-amber-300';
  return <span className={cn('rounded px-2 py-0.5 text-[11px] font-medium capitalize', tone)}>{status}</span>;
}

function RunPanel({ id, onChange, onGone }: { id: string; onChange: () => void; onGone: () => void }) {
  const run = useApi(() => api.get<RunDetail>('/api/payroll/canada', { view: 'run', id }), [id]);
  // The store's own array, filtered here: a selector that built a new array each time would re-render forever.
  const allBanks = useAppStore((s) => s.bankAccounts);
  const banks = useMemo(() => allBanks.filter((b) => b.kind === 'bank' && !b.isArchived), [allBanks]);
  const [edits, setEdits] = useState<Record<string, { hours?: string; overtime?: string; bonus?: string }>>({});
  const [bank, setBank] = useState('');
  const [paidOn, setPaidOn] = useState('');
  const [busy, setBusy] = useState(false);
  const r = run.data;
  useEffect(() => { if (r && !paidOn) setPaidOn(r.payDate); }, [r, paidOn]);
  useEffect(() => { if (!bank && banks[0]) setBank(banks[0].id); }, [banks, bank]);
  if (!r) return <p className="text-sm text-muted-foreground">{run.error ?? 'Loading the pay run…'}</p>;
  const draft = r.status === 'draft';

  const act = async (body: Record<string, unknown>, ok: string, after?: () => void) => {
    setBusy(true);
    try {
      await api.post('/api/payroll/canada', body);
      toast.success(ok);
      setEdits({});
      run.refetch();
      onChange();
      after?.();
    } catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };
  const recalc = () => {
    const inputs: Record<string, Record<string, number>> = {};
    for (const [emp, e] of Object.entries(edits)) {
      const x: Record<string, number> = {};
      if (e.hours !== undefined && e.hours !== '') x.hours = Number(e.hours);
      if (e.overtime !== undefined && e.overtime !== '') x.overtimePaise = toPaise(e.overtime);
      if (e.bonus !== undefined && e.bonus !== '') x.bonusPaise = toPaise(e.bonus);
      inputs[emp] = x;
    }
    return act({ action: 'prepare', runId: Number(r.id), frequency: r.frequency, payDate: r.payDate, inputs }, 'Pay run worked out again');
  };
  const edit = (emp: string, k: 'hours' | 'overtime' | 'bonus', v: string) => setEdits((x) => ({ ...x, [emp]: { ...x[emp], [k]: v } }));
  const num = (v: number) => (v / 100).toFixed(2);
  const T = r.totals;

  return (
    <Card className="space-y-3 p-4" data-slot="ca-run-detail">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="font-semibold">Pay run {r.periodStart} to {r.periodEnd} · paid {r.payDate}</p>
          <p className="text-[12px] text-muted-foreground">{PAY_FREQUENCIES.find((f) => f.value === r.frequency)?.label} · {T.employees} employee{T.employees === 1 ? '' : 's'} · <StatusBadge status={r.status} />{r.paidOn ? ` · net pay sent ${r.paidOn}` : ''}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {draft && <Button variant="outline" size="sm" disabled={busy} onClick={() => void recalc()} data-slot="ca-run-recalc">Work it out again</Button>}
          {draft && <Button size="sm" disabled={busy || !T.employees} onClick={() => void act({ action: 'post', runId: Number(r.id) }, 'Pay run posted')} data-slot="ca-run-post">Post</Button>}
          {draft && <Button variant="outline" size="sm" disabled={busy} onClick={() => { if (confirm('Delete this draft pay run?')) void act({ action: 'delete', runId: Number(r.id) }, 'Draft deleted', onGone); }}>Delete</Button>}
          {r.status === 'posted' && (
            <>
              <select className={cn(sel, 'h-8 w-48')} value={bank} onChange={(e) => setBank(e.target.value)} aria-label="Pay from" data-slot="ca-run-bank">
                {banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
              <Input type="date" className="h-8 w-40" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} aria-label="Paid on" />
              <Button size="sm" disabled={busy || !bank} onClick={() => void act({ action: 'pay', runId: Number(r.id), bankAccountId: Number(bank), date: paidOn }, 'Net pay recorded as paid')} data-slot="ca-run-pay">Pay net pay</Button>
            </>
          )}
          {!draft && <Button variant="outline" size="sm" disabled={busy} onClick={() => { const why = prompt('Why is the pay run reopened?'); if (why) void act({ action: 'reopen', runId: Number(r.id), reason: why }, 'Pay run reopened'); }} data-slot="ca-run-reopen">Reopen</Button>}
        </div>
      </div>
      {r.notes.map((n) => (
        <p key={n} className="flex items-start gap-2 rounded bg-amber-500/10 px-3 py-2 text-[12px] text-amber-800 dark:text-amber-300"><AlertTriangle className="mt-0.5 size-3.5 shrink-0" />{n}</p>
      ))}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[1100px] text-[12px]" data-slot="ca-run-lines">
          <thead className="text-[10px] uppercase tracking-wide text-muted-foreground">
            <tr className="border-b">
              <th className="px-2 py-1.5 text-left">Employee</th><th className="px-2 py-1.5 text-left">Prov.</th><th className="px-2 py-1.5 text-right">Hours</th>
              <th className="px-2 py-1.5 text-right">Regular</th><th className="px-2 py-1.5 text-right">Overtime</th><th className="px-2 py-1.5 text-right">Vacation</th><th className="px-2 py-1.5 text-right">Bonus</th>
              <th className="px-2 py-1.5 text-right">Gross</th><th className="px-2 py-1.5 text-right">CPP/QPP</th><th className="px-2 py-1.5 text-right">EI</th><th className="px-2 py-1.5 text-right">QPIP</th>
              <th className="px-2 py-1.5 text-right">Federal tax</th><th className="px-2 py-1.5 text-right">Prov. tax</th><th className="px-2 py-1.5 text-right">Net pay</th>
            </tr>
          </thead>
          <tbody>
            {r.lines.map((l) => (
              <tr key={l.employeeId} className="border-b last:border-0" data-slot="ca-run-line" data-employee={l.code}>
                <td className="px-2 py-1.5"><span className="font-medium">{l.name}</span> <span className="text-muted-foreground">{l.code}</span></td>
                <td className="px-2 py-1.5">{l.province}</td>
                <td className="px-2 py-1.5 text-right">{draft && l.payType === 'hourly'
                  ? <Input className="h-7 w-20 text-right" inputMode="decimal" value={edits[l.employeeId]?.hours ?? String(l.hours)} onChange={(e) => edit(l.employeeId, 'hours', e.target.value)} aria-label={`${l.name} hours`} />
                  : l.hours || '—'}</td>
                <td className="px-2 py-1.5 text-right tabular">{money(l.regularPaise)}</td>
                <td className="px-2 py-1.5 text-right">{draft
                  ? <Input className="h-7 w-24 text-right" inputMode="decimal" value={edits[l.employeeId]?.overtime ?? num(l.overtimePaise)} onChange={(e) => edit(l.employeeId, 'overtime', e.target.value)} aria-label={`${l.name} overtime`} />
                  : <span className="tabular">{money(l.overtimePaise)}</span>}</td>
                <td className="px-2 py-1.5 text-right tabular">{money(l.vacationPaise)}</td>
                <td className="px-2 py-1.5 text-right">{draft
                  ? <Input className="h-7 w-24 text-right" inputMode="decimal" value={edits[l.employeeId]?.bonus ?? num(l.bonusPaise)} onChange={(e) => edit(l.employeeId, 'bonus', e.target.value)} aria-label={`${l.name} bonus`} />
                  : <span className="tabular">{money(l.bonusPaise)}</span>}</td>
                <td className="px-2 py-1.5 text-right font-medium tabular">{money(l.grossPaise)}</td>
                <td className="px-2 py-1.5 text-right tabular">{money(l.cppPaise + l.cpp2Paise)}</td>
                <td className="px-2 py-1.5 text-right tabular">{money(l.eiPaise)}</td>
                <td className="px-2 py-1.5 text-right tabular">{l.qpipPaise ? money(l.qpipPaise) : '—'}</td>
                <td className="px-2 py-1.5 text-right tabular">{money(l.federalTaxPaise)}</td>
                <td className="px-2 py-1.5 text-right tabular">{money(l.provincialTaxPaise)}</td>
                <td className="px-2 py-1.5 text-right font-semibold tabular" data-slot="ca-line-net">{money(l.netPaise)}
                  {!!l.reimbursementPaise && <span className="block text-[10.5px] font-normal text-muted-foreground" data-slot="ca-line-claims">incl. {money(l.reimbursementPaise)} expenses repaid</span>}</td>
              </tr>
            ))}
            {!r.lines.length && <tr><td colSpan={14} className="px-2 py-3 text-muted-foreground">Nobody is paid at this frequency in this period. Add employees with it under Employees, then work the run out again.</td></tr>}
          </tbody>
          <tfoot className="font-semibold">
            <tr className="border-t">
              <td className="px-2 py-1.5" colSpan={7}>Total</td>
              <td className="px-2 py-1.5 text-right tabular">{money(T.grossPaise)}</td>
              <td className="px-2 py-1.5 text-right tabular">{money(T.cppPaise)}</td>
              <td className="px-2 py-1.5 text-right tabular">{money(T.eiPaise)}</td>
              <td className="px-2 py-1.5 text-right tabular">{money(T.qpipPaise)}</td>
              <td className="px-2 py-1.5 text-right tabular">{money(T.federalTaxPaise)}</td>
              <td className="px-2 py-1.5 text-right tabular">{money(T.provincialTaxPaise)}</td>
              <td className="px-2 py-1.5 text-right tabular" data-slot="ca-run-net">{money(T.netPaise)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="text-[12px] text-muted-foreground" data-slot="ca-run-employer">
        The employer adds {money(T.employerPaise)} of its own CPP/QPP, EI and QPIP, for a cost of {money(T.costPaise)}. Withheld amounts are remitted by the 15th of the month after the pay day (Remittances).
      </p>
    </Card>
  );
}

// ── Employees ────────────────────────────────────────────────────────────────

interface EmpForm {
  id?: string; code: string; name: string; email: string; province: string; sin: string; dateOfJoining: string; dateOfLeaving: string;
  designation: string; payFrequency: PayFrequency; payType: 'salary' | 'hourly'; annualSalary: string; hourlyRate: string; hoursPerPeriod: string;
  vacationPct: string; td1Federal: string; td1Provincial: string; extraTax: string; cppExempt: boolean; eiExempt: boolean; roeReason: string;
  commission: boolean; td1xIncome: string; td1xExpenses: string;
  homeLine1: string; homeLine2: string; homeCity: string; homeProvince: string; homePostal: string;
}

const blankEmp = (province: string): EmpForm => ({
  code: '', name: '', email: '', province, sin: '', dateOfJoining: today(), dateOfLeaving: '', designation: '', payFrequency: 'biweekly',
  payType: 'salary', annualSalary: '', hourlyRate: '', hoursPerPeriod: '80', vacationPct: '4', td1Federal: '', td1Provincial: '', extraTax: '',
  cppExempt: false, eiExempt: false, roeReason: '',
  commission: false, td1xIncome: '', td1xExpenses: '', homeLine1: '', homeLine2: '', homeCity: '', homeProvince: province, homePostal: '',
});

function Employees() {
  const list = useApi(() => api.get<{ employees: Employee[] }>('/api/payroll/canada', { view: 'employees' }), []);
  const branches = useAppStore((s) => s.branches);
  const homeProvince = branches[0]?.stateCode ?? 'ON';
  const [f, setF] = useState<EmpForm>(() => blankEmp(homeProvince));
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<EmpForm>) => setF((x) => ({ ...x, ...patch }));
  const load = (e: Employee) => setF({
    id: e.id, code: e.code, name: e.name, email: e.email ?? '', province: e.province, sin: '', dateOfJoining: e.dateOfJoining, dateOfLeaving: e.dateOfLeaving ?? '',
    designation: e.designation ?? '', payFrequency: e.payFrequency, payType: e.payType,
    annualSalary: e.annualSalaryPaise != null ? String(e.annualSalaryPaise / 100) : '', hourlyRate: e.hourlyRatePaise != null ? String(e.hourlyRatePaise / 100) : '',
    hoursPerPeriod: e.hoursPerPeriod != null ? String(e.hoursPerPeriod) : '', vacationPct: String(e.vacationPct),
    td1Federal: e.td1FederalPaise != null ? String(e.td1FederalPaise / 100) : '', td1Provincial: e.td1ProvincialPaise != null ? String(e.td1ProvincialPaise / 100) : '',
    extraTax: e.extraTaxPaise ? String(e.extraTaxPaise / 100) : '', cppExempt: e.cppExempt, eiExempt: e.eiExempt, roeReason: e.roeReason ?? '',
    commission: e.td1xIncomePaise != null, td1xIncome: e.td1xIncomePaise != null ? String(e.td1xIncomePaise / 100) : '',
    td1xExpenses: e.td1xExpensesPaise ? String(e.td1xExpensesPaise / 100) : '',
    homeLine1: e.home.line1 ?? '', homeLine2: e.home.line2 ?? '', homeCity: e.home.city ?? '', homeProvince: e.home.province ?? e.province, homePostal: e.home.postalCode ?? '',
  });
  const save = async () => {
    setBusy(true);
    try {
      const employee = {
        branchId: Number(branches.find((b) => b.stateCode === f.province)?.id ?? branches[0]?.id), code: f.code, name: f.name, email: f.email || null,
        province: f.province, ...(f.sin ? { sin: f.sin } : {}), dateOfJoining: f.dateOfJoining, dateOfLeaving: f.dateOfLeaving || null,
        designation: f.designation || null, payFrequency: f.payFrequency, payType: f.payType,
        annualSalaryPaise: f.payType === 'salary' && f.annualSalary ? toPaise(f.annualSalary) : null,
        hourlyRatePaise: f.payType === 'hourly' && f.hourlyRate ? toPaise(f.hourlyRate) : null,
        hoursPerPeriod: f.payType === 'hourly' && f.hoursPerPeriod ? Number(f.hoursPerPeriod) : null,
        vacationPct: Number(f.vacationPct || 0),
        td1FederalPaise: f.td1Federal ? toPaise(f.td1Federal) : null, td1ProvincialPaise: f.td1Provincial ? toPaise(f.td1Provincial) : null,
        extraTaxPaise: f.extraTax ? toPaise(f.extraTax) : 0, cppExempt: f.cppExempt, eiExempt: f.eiExempt, roeReason: f.roeReason || null,
        td1xIncomePaise: f.commission && f.td1xIncome ? toPaise(f.td1xIncome) : null,
        td1xExpensesPaise: f.commission && f.td1xIncome ? (f.td1xExpenses ? toPaise(f.td1xExpenses) : 0) : null,
        home: { line1: f.homeLine1 || null, line2: f.homeLine2 || null, city: f.homeCity || null, province: f.homeProvince || null, postalCode: f.homePostal || null, country: 'CAN' },
      };
      await api.post('/api/payroll/canada', { action: 'employee', ...(f.id ? { id: Number(f.id) } : {}), employee });
      toast.success(f.id ? 'Employee saved' : 'Employee added');
      setF(blankEmp(homeProvince));
      list.refetch();
    } catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };
  const field = (label: string, el: React.ReactNode, hint?: string) => (
    <label className="space-y-1 text-[13px]"><span className="text-muted-foreground">{label}</span>{el}{hint && <span className="block text-[11px] text-muted-foreground">{hint}</span>}</label>
  );

  return (
    <div className="grid gap-4 pt-2 xl:grid-cols-[1fr_420px]">
      <Card className="overflow-hidden p-0">
        <table className="w-full text-[13px]" data-slot="ca-employees">
          <thead className="bg-muted/60 text-[11px] uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-3 py-2 text-left">Employee</th><th className="px-3 py-2 text-left">Province</th><th className="px-3 py-2 text-left">Pay</th><th className="px-3 py-2 text-left">SIN</th><th className="px-3 py-2 text-left">Dates</th></tr>
          </thead>
          <tbody>
            {(list.data?.employees ?? []).map((e) => (
              <tr key={e.id} onClick={() => load(e)} className={cn('cursor-pointer border-t hover:bg-muted/40', f.id === e.id && 'bg-primary/5')} data-slot="ca-employee-row">
                <td className="px-3 py-2"><span className="font-medium">{e.name}</span> <span className="text-muted-foreground">{e.code}</span>{e.designation && <span className="block text-[11px] text-muted-foreground">{e.designation}</span>}</td>
                <td className="px-3 py-2">{e.provinceName}</td>
                <td className="px-3 py-2">{e.payType === 'salary' ? `${money(e.annualSalaryPaise ?? 0)} a year` : `${money(e.hourlyRatePaise ?? 0)} an hour`} · {PAY_FREQUENCIES.find((x) => x.value === e.payFrequency)?.label.toLowerCase()}{e.vacationPct ? ` · ${e.vacationPct}% vacation` : ''}</td>
                <td className="px-3 py-2 font-mono text-[12px]">{e.sinMasked || <span className="text-destructive">missing</span>}</td>
                <td className="px-3 py-2 text-[12px]">from {e.dateOfJoining}{e.dateOfLeaving ? <span className="block text-amber-700">left {e.dateOfLeaving}</span> : ''}</td>
              </tr>
            ))}
            {list.data && !list.data.employees.length && <tr><td colSpan={5} className="px-3 py-4 text-muted-foreground">No employees on the Canadian payroll yet.</td></tr>}
          </tbody>
        </table>
      </Card>
      <Card className="space-y-3 p-4" data-slot="ca-employee-form">
        <div className="flex items-center justify-between">
          <p className="font-semibold">{f.id ? `Edit ${f.name}` : 'Add an employee'}</p>
          {f.id && <Button variant="ghost" size="sm" onClick={() => setF(blankEmp(homeProvince))}>New</Button>}
        </div>
        <div className="grid grid-cols-2 gap-3">
          {field('Code', <Input value={f.code} onChange={(e) => set({ code: e.target.value })} data-slot="ca-emp-code" />)}
          {field('Name', <Input value={f.name} onChange={(e) => set({ name: e.target.value })} data-slot="ca-emp-name" />)}
          {field('Province of employment', <select className={sel} value={f.province} onChange={(e) => set({ province: e.target.value })} data-slot="ca-emp-province">{PROVINCES.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</select>)}
          {field('Social Insurance Number', <Input value={f.sin} placeholder={f.id ? 'On file: type to replace' : '123 456 789'} className="font-mono" onChange={(e) => set({ sin: e.target.value })} data-slot="ca-emp-sin" />)}
          {field('Started', <Input type="date" value={f.dateOfJoining} onChange={(e) => set({ dateOfJoining: e.target.value })} />)}
          {field('Left', <Input type="date" value={f.dateOfLeaving} onChange={(e) => set({ dateOfLeaving: e.target.value })} data-slot="ca-emp-left" />)}
          {field('Pay frequency', <select className={sel} value={f.payFrequency} onChange={(e) => set({ payFrequency: e.target.value as PayFrequency })} data-slot="ca-emp-frequency">{PAY_FREQUENCIES.map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}</select>)}
          {field('Paid', <select className={sel} value={f.payType} onChange={(e) => set({ payType: e.target.value as 'salary' | 'hourly' })} data-slot="ca-emp-paytype"><option value="salary">A yearly salary</option><option value="hourly">By the hour</option></select>)}
          {f.payType === 'salary'
            ? field('Yearly salary', <Input inputMode="decimal" value={f.annualSalary} onChange={(e) => set({ annualSalary: e.target.value })} data-slot="ca-emp-salary" />)
            : <>
                {field('Hourly rate', <Input inputMode="decimal" value={f.hourlyRate} onChange={(e) => set({ hourlyRate: e.target.value })} data-slot="ca-emp-rate" />)}
                {field('Usual hours a period', <Input inputMode="decimal" value={f.hoursPerPeriod} onChange={(e) => set({ hoursPerPeriod: e.target.value })} />)}
              </>}
          {field('Vacation pay %', <Input inputMode="decimal" value={f.vacationPct} onChange={(e) => set({ vacationPct: e.target.value })} />, 'Added to each pay; 0 if taken as paid time off')}
          {field('TD1 federal claim', <Input inputMode="decimal" value={f.td1Federal} placeholder="Basic amount" onChange={(e) => set({ td1Federal: e.target.value })} />)}
          {field('TD1 provincial claim', <Input inputMode="decimal" value={f.td1Provincial} placeholder="Basic amount" onChange={(e) => set({ td1Provincial: e.target.value })} />)}
          {field('Extra tax each pay', <Input inputMode="decimal" value={f.extraTax} onChange={(e) => set({ extraTax: e.target.value })} />)}
          {field('ROE reason (when leaving)', <select className={sel} value={f.roeReason} onChange={(e) => set({ roeReason: e.target.value })} data-slot="ca-emp-roe"><option value="">—</option>{ROE_REASONS.map((r) => <option key={r.code} value={r.code}>{r.code} · {r.label}</option>)}</select>)}
        </div>
        <div className="flex flex-wrap gap-4 text-[13px]">
          <label className="flex items-center gap-2"><input type="checkbox" checked={f.cppExempt} onChange={(e) => set({ cppExempt: e.target.checked })} /> CPP/QPP exempt</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={f.eiExempt} onChange={(e) => set({ eiExempt: e.target.checked })} /> EI exempt</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={f.commission} onChange={(e) => set({ commission: e.target.checked })} data-slot="ca-emp-commission" /> Paid by commission (filed Form TD1X)</label>
        </div>
        {f.commission && (
          <div className="grid grid-cols-2 gap-3" data-slot="ca-emp-td1x">
            {field('TD1X: estimated remuneration for the year', <Input inputMode="decimal" value={f.td1xIncome} onChange={(e) => set({ td1xIncome: e.target.value })} data-slot="ca-emp-td1x-income" />)}
            {field('TD1X: estimated commission expenses', <Input inputMode="decimal" value={f.td1xExpenses} onChange={(e) => set({ td1xExpenses: e.target.value })} data-slot="ca-emp-td1x-expenses" />, 'Tax is worked out on the year and spread over each payment')}
          </div>
        )}
        <div className="space-y-2" data-slot="ca-emp-home">
          <p className="text-[12px] font-medium text-muted-foreground">Home address (for the T4 and ROE files)</p>
          <Input placeholder="Street" value={f.homeLine1} onChange={(e) => set({ homeLine1: e.target.value })} data-slot="ca-emp-home-line1" />
          <Input placeholder="Unit, suite (optional)" value={f.homeLine2} onChange={(e) => set({ homeLine2: e.target.value })} />
          <div className="grid grid-cols-3 gap-2">
            <Input placeholder="City" value={f.homeCity} onChange={(e) => set({ homeCity: e.target.value })} data-slot="ca-emp-home-city" />
            <select className={sel} value={f.homeProvince} onChange={(e) => set({ homeProvince: e.target.value })} data-slot="ca-emp-home-province">{PROVINCES.map((p) => <option key={p.code} value={p.code}>{p.code}</option>)}</select>
            <Input placeholder="Postal code" value={f.homePostal} className="font-mono" onChange={(e) => set({ homePostal: e.target.value })} data-slot="ca-emp-home-postal" />
          </div>
        </div>
        <Button onClick={() => void save()} disabled={busy} data-slot="ca-emp-save">{busy ? 'Saving…' : f.id ? 'Save' : 'Add employee'}</Button>
      </Card>
    </div>
  );
}

// ── Remittances ──────────────────────────────────────────────────────────────

function YearPicker({ year, setYear }: { year: number; setYear: (y: number) => void }) {
  const now = new Date().getFullYear();
  return (
    <select className={cn(sel, 'w-28')} value={year} onChange={(e) => setYear(Number(e.target.value))} aria-label="Year" data-slot="ca-year">
      {[now + 1, now, now - 1, now - 2].map((y) => <option key={y} value={y}>{y}</option>)}
    </select>
  );
}

function Remittances() {
  const [year, setYear] = useState(new Date().getFullYear());
  const data = useApi(() => api.get<{ remittances: Remittance[] }>('/api/payroll/canada', { view: 'remittances', year }), [year]);
  // The store's own array, filtered here: a selector that built a new array each time would re-render forever.
  const allBanks = useAppStore((s) => s.bankAccounts);
  const banks = useMemo(() => allBanks.filter((b) => b.kind === 'bank' && !b.isArchived), [allBanks]);
  const [busy, setBusy] = useState<string | null>(null);
  const record = async (r: Remittance) => {
    const bank = banks[0];
    if (!bank) { toast.error('Add a bank account first (Banking).'); return; }
    const paidOn = prompt(`Paid on (yyyy-mm-dd), from ${bank.name}:`, today());
    if (!paidOn) return;
    setBusy(`${r.authority}${r.period}`);
    try {
      await api.post('/api/payroll/canada', { action: 'remit', authority: r.authority, period: r.period, bankAccountId: Number(bank.id), paidOn });
      toast.success('Remittance recorded');
      data.refetch();
    } catch (e) { toast.error(errorText(e)); } finally { setBusy(null); }
  };
  return (
    <div className="space-y-3 pt-2">
      <div className="flex items-center gap-3">
        <YearPicker year={year} setYear={setYear} />
        <p className="text-[12px] text-muted-foreground">A regular remitter sends each month&apos;s source deductions by the 15th of the next month: CPP, EI and income tax to the CRA; QPP, QPIP and Quebec income tax to Revenu Québec. Both shares of CPP, EI and QPIP are remitted.</p>
      </div>
      <Card className="overflow-hidden p-0">
        <table className="w-full text-[13px]" data-slot="ca-remittances">
          <thead className="bg-muted/60 text-[11px] uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-3 py-2 text-left">Month</th><th className="px-3 py-2 text-left">To</th><th className="px-3 py-2 text-left">Due</th><th className="px-3 py-2 text-right">CPP/QPP</th><th className="px-3 py-2 text-right">EI/QPIP</th><th className="px-3 py-2 text-right">Income tax</th><th className="px-3 py-2 text-right">Total</th><th className="px-3 py-2 text-left">Paid</th></tr>
          </thead>
          <tbody>
            {(data.data?.remittances ?? []).map((r) => {
              const late = !r.paid && r.dueDate < today();
              return (
                <tr key={`${r.authority}${r.period}`} className="border-t" data-slot="ca-remittance-row">
                  <td className="px-3 py-2">{r.period}</td>
                  <td className="px-3 py-2">{r.authority === 'CRA' ? 'CRA' : 'Revenu Québec'}</td>
                  <td className={cn('px-3 py-2', late && 'font-medium text-destructive')}>{r.dueDate}{late ? ' · overdue' : ''}</td>
                  <td className="px-3 py-2 text-right tabular">{money(r.pensionPaise)}</td>
                  <td className="px-3 py-2 text-right tabular">{money(r.insurancePaise)}</td>
                  <td className="px-3 py-2 text-right tabular">{money(r.incomeTaxPaise)}</td>
                  <td className="px-3 py-2 text-right font-semibold tabular">{money(r.totalPaise)}</td>
                  <td className="px-3 py-2">{r.paid ? <span className="text-emerald-700">{r.paid.paidOn}</span> : <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void record(r)} data-slot="ca-remit">Record payment</Button>}</td>
                </tr>
              );
            })}
            {data.data && !data.data.remittances.length && <tr><td colSpan={8} className="px-3 py-4 text-muted-foreground">Nothing withheld in {year} yet: remittances come from posted pay runs.</td></tr>}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

// ── T4 slips ─────────────────────────────────────────────────────────────────

function T4() {
  const [year, setYear] = useState(new Date().getFullYear());
  const data = useApi(() => api.get<T4Response>('/api/payroll/canada', { view: 't4', year }), [year]);
  const d = data.data;
  const exportCsv = () => {
    if (!d) return;
    downloadCsv(`t4-slips-${year}.csv`, [
      ['Employee', 'Code', 'SIN', 'Province (box 10)', 'Employment income (14)', 'CPP (16)', 'CPP2 (16A)', 'QPP (17)', 'QPP2 (17A)', 'EI (18)', 'RPP (20)', 'Income tax (22)', 'EI insurable (24)', 'CPP/QPP pensionable (26)', 'PPIP (55)', 'PPIP insurable (56)'],
      ...d.slips.map((s) => [s.name, s.code, s.sinMasked, s.province, s.box14 / 100, s.box16 / 100, s.box16A / 100, s.box17 / 100, s.box17A / 100, s.box18 / 100, s.box20 / 100, s.box22 / 100, s.box24 / 100, s.box26 / 100, s.box55 / 100, s.box56 / 100]),
    ]);
  };
  const S = d?.summary;
  return (
    <div className="space-y-3 pt-2">
      <div className="flex flex-wrap items-center gap-3">
        <YearPicker year={year} setYear={setYear} />
        <Button variant="outline" size="sm" onClick={exportCsv} disabled={!d?.slips.length} data-slot="ca-t4-export">Export CSV</Button>
        <Button variant="outline" size="sm" onClick={() => window.print()}><Printer className="mr-1 size-3.5" />Print</Button>
        <EfileButton kind="t4" year={year} label="T4 XML for the CRA" disabled={!d?.slips.length} />
        <p className="text-[12px] text-muted-foreground">From the posted pay runs whose pay day fell in {year}. T4 slips and the T4 Summary are filed by the last day of February: upload the XML through the CRA&apos;s Internet file transfer. A Quebec employee also needs an RL-1 (the next tab).</p>
      </div>
      <EfileSettings />
      {S && (
        <Card className="grid gap-x-8 gap-y-1 p-4 text-[13px] sm:grid-cols-2 lg:grid-cols-3" data-slot="ca-t4-summary">
          <p className="col-span-full font-semibold">T4 Summary {year} · {S.slips} slip{S.slips === 1 ? '' : 's'}</p>
          <Row label="Employment income (14)" value={S.box14} />
          <Row label="Employees' CPP contributions (16)" value={S.box16} />
          <Row label="Employer's CPP contributions (27)" value={S.employerCpp} />
          <Row label="Employees' EI premiums (18)" value={S.box18} />
          <Row label="Employer's EI premiums (19)" value={S.employerEi} />
          <Row label="Income tax deducted (22)" value={S.box22} />
          <Row label="Total deductions reported (80)" value={S.totalDeductions} strong />
          <Row label="Remitted to the CRA (82)" value={S.remitted} />
          <Row label={S.difference > 0 ? 'Balance due' : S.difference < 0 ? 'Overpayment' : 'Difference'} value={S.difference} strong />
        </Card>
      )}
      <Card className="overflow-x-auto p-0">
        <table className="w-full min-w-[1000px] text-[12px]" data-slot="ca-t4-slips">
          <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-2 py-2 text-left">Employee</th><th className="px-2 py-2 text-left">SIN (12)</th><th className="px-2 py-2 text-left">Prov. (10)</th>
              <th className="px-2 py-2 text-right">Income (14)</th><th className="px-2 py-2 text-right">CPP (16)</th><th className="px-2 py-2 text-right">CPP2 (16A)</th><th className="px-2 py-2 text-right">QPP (17)</th>
              <th className="px-2 py-2 text-right">EI (18)</th><th className="px-2 py-2 text-right">Tax (22)</th><th className="px-2 py-2 text-right">Insurable (24)</th><th className="px-2 py-2 text-right">Pensionable (26)</th><th className="px-2 py-2 text-right">PPIP (55)</th>
            </tr>
          </thead>
          <tbody>
            {(d?.slips ?? []).map((s) => (
              <tr key={s.employeeId} className="border-t" data-slot="ca-t4-row">
                <td className="px-2 py-1.5"><span className="font-medium">{s.name}</span> <span className="text-muted-foreground">{s.code}</span></td>
                <td className="px-2 py-1.5 font-mono">{s.sinMasked}</td>
                <td className="px-2 py-1.5">{s.province}</td>
                {[s.box14, s.box16, s.box16A, s.box17 + s.box17A, s.box18, s.box22, s.box24, s.box26, s.box55].map((v, i) => <td key={i} className="px-2 py-1.5 text-right tabular">{money(v)}</td>)}
              </tr>
            ))}
            {d && !d.slips.length && <tr><td colSpan={12} className="px-2 py-4 text-muted-foreground">No posted pay in {year}.</td></tr>}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

// ── RL-1 slips (Revenu Québec) ───────────────────────────────────────────────

function Rl1() {
  const [year, setYear] = useState(new Date().getFullYear());
  const data = useApi(() => api.get<Rl1Response>('/api/payroll/canada', { view: 'rl1', year }), [year]);
  const d = data.data;
  const exportCsv = () => {
    if (!d) return;
    downloadCsv(`rl1-slips-${year}.csv`, [
      ['Employee', 'Code', 'SIN', 'Employment income (A)', 'QPP contribution (B.A)', 'QPP second additional (B.B)', 'EI premiums (C)', 'RPP (D)', 'Quebec income tax (E)', 'QPP pensionable salary (G)', 'QPIP premiums (H)', 'QPIP eligible salary (I)'],
      ...d.slips.map((s) => [s.name, s.code, s.sinMasked, s.boxA / 100, s.boxBA / 100, s.boxBB / 100, s.boxC / 100, s.boxD / 100, s.boxE / 100, s.boxG / 100, s.boxH / 100, s.boxI / 100]),
    ]);
  };
  const S = d?.summary;
  return (
    <div className="space-y-3 pt-2">
      <div className="flex flex-wrap items-center gap-3">
        <YearPicker year={year} setYear={setYear} />
        <Button variant="outline" size="sm" onClick={exportCsv} disabled={!d?.slips.length} data-slot="ca-rl1-export">Export CSV</Button>
        <Button variant="outline" size="sm" onClick={() => window.print()}><Printer className="mr-1 size-3.5" />Print</Button>
        <p className="text-[12px] text-muted-foreground">
          The pay of employees working in Quebec, from the posted runs whose pay day fell in {year}. RL-1 slips go to the employees and to Revenu Québec,
          with the RLZ-1.S summary, by {d ? dayLabel(d.dueDate) : 'the last day of February'}.
          {d && (d.quebecId ? ` Revenu Québec file: ${d.quebecId}.` : ' Add the Quebec registration under Settings → Canada.')}
        </p>
      </div>
      {S && (
        <Card className="grid gap-x-8 gap-y-1 p-4 text-[13px] sm:grid-cols-2 lg:grid-cols-3" data-slot="ca-rl1-summary">
          <p className="col-span-full font-semibold">RLZ-1.S summary {year} · {S.slips} slip{S.slips === 1 ? '' : 's'}</p>
          <Row label="Employment income (box A)" value={S.boxA} />
          <Row label="Quebec income tax withheld (box E)" value={S.quebecTax} />
          <Row label="Employees' QPP (B.A and B.B)" value={S.qppEmployees} />
          <Row label="Employer's QPP" value={S.qppEmployer} />
          <Row label="Employees' QPIP (box H)" value={S.qpipEmployees} />
          <Row label="Employer's QPIP" value={S.qpipEmployer} />
          <Row label="Source deductions" value={S.deductions} strong />
          <p className="col-span-full pt-2 font-medium" data-slot="ca-rl1-employer">Employer contributions</p>
          <Row label={`Health Services Fund: ${S.employer.hsfRatePct}% of ${money(S.employer.quebecPayroll)}`} value={S.employer.hsf} />
          <Row label={`Labour standards (CNT): ${S.employer.cntRatePct}% of ${money(S.employer.cntBase)}`} value={S.employer.cnt} />
          <Row label={S.employer.wsdrfTraining ? `Workforce skills fund (WSDRF), less ${money(S.employer.wsdrfTraining)} of training` : 'Workforce skills fund (WSDRF)'} value={S.employer.wsdrf} />
          <Row label="Employer contributions" value={S.employer.total} strong />
          <p className="col-span-full pt-2" />
          <Row label="Total deductions and contributions" value={S.total} strong />
          <Row label="Source deductions remitted" value={S.deductionsRemitted} />
          <Row label="Employer contributions paid" value={S.employer.paid} />
          <Row label={S.difference > 0 ? 'Balance due' : S.difference < 0 ? 'Overpayment' : 'Difference'} value={S.difference} strong />
          <p className="col-span-full pt-1 text-[11.5px] text-muted-foreground">
            The employer contributions are the Employer taxes tab&apos;s, from the same pay runs; their payments clear the oldest owed first.
            CNESST is not on the RLZ-1.S: it is squared on the CNESST&apos;s own annual statement of wages.
          </p>
        </Card>
      )}
      <Card className="overflow-x-auto p-0">
        <table className="w-full min-w-[1000px] text-[12px]" data-slot="ca-rl1-slips">
          <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-2 py-2 text-left">Employee</th><th className="px-2 py-2 text-left">SIN</th>
              <th className="px-2 py-2 text-right">Income (A)</th><th className="px-2 py-2 text-right">QPP (B.A)</th><th className="px-2 py-2 text-right">QPP2 (B.B)</th>
              <th className="px-2 py-2 text-right">EI (C)</th><th className="px-2 py-2 text-right">RPP (D)</th><th className="px-2 py-2 text-right">Quebec tax (E)</th>
              <th className="px-2 py-2 text-right">Pensionable (G)</th><th className="px-2 py-2 text-right">QPIP (H)</th><th className="px-2 py-2 text-right">QPIP salary (I)</th>
            </tr>
          </thead>
          <tbody>
            {(d?.slips ?? []).map((s) => (
              <tr key={s.employeeId} className="border-t" data-slot="ca-rl1-row">
                <td className="px-2 py-1.5"><span className="font-medium">{s.name}</span> <span className="text-muted-foreground">{s.code}</span></td>
                <td className="px-2 py-1.5 font-mono">{s.sinMasked}</td>
                {[s.boxA, s.boxBA, s.boxBB, s.boxC, s.boxD, s.boxE, s.boxG, s.boxH, s.boxI].map((v, i) => <td key={i} className="px-2 py-1.5 text-right tabular">{money(v)}</td>)}
              </tr>
            ))}
            {d && !d.slips.length && <tr><td colSpan={11} className="px-2 py-4 text-muted-foreground">No pay to employees working in Quebec posted in {year}.</td></tr>}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

function Row({ label, value, strong }: { label: string; value: Paise; strong?: boolean }) {
  return <p className={cn('flex justify-between gap-4', strong && 'font-semibold')}><span className={cn(!strong && 'text-muted-foreground')}>{label}</span><span className="tabular">{money(value)}</span></p>;
}

// ── Record of Employment ─────────────────────────────────────────────────────

function RecordOfEmployment() {
  const list = useApi(() => api.get<{ employees: Employee[] }>('/api/payroll/canada', { view: 'employees' }), []);
  const people = useMemo(() => (list.data?.employees ?? []).slice().sort((a, b) => Number(!!b.dateOfLeaving) - Number(!!a.dateOfLeaving)), [list.data]);
  const [who, setWho] = useState('');
  useEffect(() => { if (!who && people[0]) setWho(people[0].id); }, [people, who]);
  const roe = useApi(() => (who ? api.get<Roe>('/api/payroll/canada', { view: 'roe', id: who }) : Promise.resolve(null)), [who]);
  const r = roe.data;
  return (
    <div className="space-y-3 pt-2">
      <div className="flex flex-wrap items-center gap-3">
        <select className={cn(sel, 'w-72')} value={who} onChange={(e) => setWho(e.target.value)} aria-label="Employee" data-slot="ca-roe-employee">
          {people.map((e) => <option key={e.id} value={e.id}>{e.name} ({e.code}){e.dateOfLeaving ? ` · left ${e.dateOfLeaving}` : ''}</option>)}
        </select>
        <Button variant="outline" size="sm" onClick={() => window.print()} disabled={!r}><Printer className="mr-1 size-3.5" />Print</Button>
        <EfileButton kind="roe" employeeIds={who ? [Number(who)] : []} issue="D" label="ROE Web file (draft)" disabled={!r} />
        <EfileButton kind="roe" employeeIds={who ? [Number(who)] : []} issue="S" label="ROE Web file (to submit)" disabled={!r || r.missing.length > 0} />
        <p className="text-[12px] text-muted-foreground">File it on ROE Web within five days of the end of the pay period in which the interruption of earnings happened. Upload the .BLK file under &quot;Submit payroll extract&quot;; a draft can be checked there before it is issued.</p>
      </div>
      <EfileSettings />
      {roe.error && <p className="text-sm text-muted-foreground">{roe.error}</p>}
      {r && (
        <Card className="space-y-3 p-4 text-[13px]" data-slot="ca-roe">
          <p className="font-semibold">Record of Employment · {r.employee.name} ({r.employee.code}) · SIN {r.employee.sinMasked || '—'}</p>
          {r.missing.length > 0 && (
            <div className="rounded bg-amber-500/10 px-3 py-2 text-[12px] text-amber-800 dark:text-amber-300" data-slot="ca-roe-missing">
              Still needed before it can be filed: {r.missing.join('; ')}.
            </div>
          )}
          <div className="grid gap-x-8 gap-y-1 sm:grid-cols-2">
            <p><span className="text-muted-foreground">Block 6, pay period type:</span> {r.block6PayPeriodType}</p>
            <p><span className="text-muted-foreground">Block 10, first day worked:</span> {r.block10FirstDayWorked}</p>
            <p><span className="text-muted-foreground">Block 11, last day for which paid:</span> {r.block11LastDayPaid}</p>
            <p><span className="text-muted-foreground">Block 12, final pay period ending:</span> {r.block12FinalPayPeriodEnding}</p>
            <p data-slot="ca-roe-15a"><span className="text-muted-foreground">Block 15A, total insurable hours (last {r.lookback.hoursPeriods} periods):</span> {r.block15ATotalInsurableHours}</p>
            <p data-slot="ca-roe-15b"><span className="text-muted-foreground">Block 15B, total insurable earnings (last {r.lookback.earningsPeriods} periods):</span> {money(r.block15BTotalInsurableEarnings)}</p>
            <p><span className="text-muted-foreground">Block 16, reason:</span> {r.block16Reason ? `${r.block16Reason.code} · ${r.block16Reason.label}` : '—'}</p>
            <p><span className="text-muted-foreground">Block 17A, vacation pay in the final pay:</span> {money(r.block17AVacationPay)}</p>
          </div>
          <div>
            <p className="mb-1 font-medium">Block 15C, insurable earnings by pay period</p>
            <div className="grid grid-cols-2 gap-x-6 gap-y-0.5 sm:grid-cols-4">
              {r.block15CEarningsByPeriod.map((p) => <p key={p.period} className="flex justify-between"><span className="text-muted-foreground">{p.period}. {p.periodEnd}</span><span className="tabular">{money(p.insurablePaise)}</span></p>)}
            </div>
          </div>
          <p className="text-[12px] text-muted-foreground">{r.lookback.periodsOnFile} posted pay period{r.lookback.periodsOnFile === 1 ? '' : 's'} on file.</p>
        </Card>
      )}
    </div>
  );
}
