'use client';

// Asset maintenance schedules (migration 146): every plan on the fixed assets
// and where it stands — due, due soon, or not yet — services logged against
// them, and meter readings for plans by use (lib/server/services/asset-maintenance.ts).

import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, Plus, Wrench } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, MoneyInput } from '@/components/shared/form-bits';
import { ContactPicker } from '@/components/forms/quick-create';
import { api, fixedAssets } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { usePermission } from '@/lib/store/hooks';
import { formatINR } from '@/lib/money';
import { dayLabel } from '@/lib/date-range';
import { cn } from '@/lib/utils';

type Paise = number;
type Unit = 'days' | 'months' | 'km' | 'hours';
interface Plan {
  id: string; assetId: string; tagNo: string; asset: string; task: string; every: number; unit: Unit; lastDoneOn: string | null; lastReading: number | null;
  nextDueOn: string | null; nextDueReading: number | null; currentReading: number | null; left: number | null; state: 'due' | 'soon' | 'ok' | 'unknown'; isActive: boolean;
  estimatedCostPaise: Paise | null; vendor: string | null; vendorId: string | null; notes: string | null;
}
interface History {
  services: { id: string; doneOn: string; description: string; reading: number | null; costPaise: Paise; vendor: string | null; task: string | null; bill: { id: string; number: string } | null; expense: { id: string; number: string } | null }[];
  totalCostPaise: Paise; readings: { readOn: string; reading: number; unit: string }[];
}

const money = (p: Paise) => formatINR(p);
const today = () => new Date().toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const sel = 'h-9 w-full rounded-[var(--radius-button)] border border-input bg-surface px-2 text-[13px]';
const STATE: Record<Plan['state'], { label: string; cls: string }> = {
  due: { label: 'Due', cls: 'bg-red-500/10 text-red-700 dark:text-red-400' }, soon: { label: 'Due soon', cls: 'bg-amber-500/10 text-amber-700 dark:text-amber-400' },
  ok: { label: 'On schedule', cls: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' }, unknown: { label: 'No reading yet', cls: 'bg-muted text-muted-foreground' },
};

export default function AssetMaintenancePage() {
  const canCreate = usePermission('accountant', 'create');
  const [asOf, setAsOf] = useState(today());
  const data = useApi(() => api.get<{ asOf: string; plans: Plan[] }>('/api/asset-maintenance', { view: 'schedule', asOf }), [asOf]);
  const assets = useApi(() => fixedAssets.register(asOf), [asOf]);
  const [planFor, setPlanFor] = useState<Plan | 'new' | null>(null);
  const [logFor, setLogFor] = useState<Plan | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const plans = data.data?.plans ?? [];
  const due = plans.filter((p) => p.isActive && (p.state === 'due' || p.state === 'soon'));
  const assetOptions = useMemo(() => (assets.data?.assets ?? []).filter((a) => a.status !== 'disposed').map((a) => ({ id: a.id, label: `${a.tagNo} · ${a.name}` })), [assets.data]);
  return (
    <div className="space-y-4" data-slot="maintenance-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold">Asset Maintenance</h1>
          <p className="max-w-3xl text-[13px] text-muted-foreground">Service plans on the fixed assets — every so many months, or kilometres or hours of use — what is due, the services done and what they cost.</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="As of"><Input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value || today())} className="w-40" data-slot="maintenance-asof" /></Field>
          {canCreate && <Button onClick={() => setPlanFor('new')} data-slot="maintenance-new"><Plus className="mr-1 size-3.5" />New plan</Button>}
        </div>
      </div>
      {due.length > 0 && (
        <p className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-[13px]" data-slot="maintenance-due">
          <AlertTriangle className="size-4 text-amber-600" />{due.length} service{due.length === 1 ? '' : 's'} due or due soon: {due.map((p) => `${p.asset}, ${p.task.toLowerCase()}`).join('; ')}.
        </p>
      )}
      <Card className="overflow-x-auto p-0">
        <table className="w-full min-w-[1000px] text-[12.5px]" data-slot="maintenance-table">
          <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-3 py-2 text-left">Asset</th><th className="px-3 py-2 text-left">Task</th><th className="px-3 py-2 text-left">Every</th><th className="px-3 py-2 text-left">Last done</th><th className="px-3 py-2 text-left">Next due</th><th className="px-3 py-2 text-left">Status</th><th className="px-3 py-2 text-left">By</th><th /></tr>
          </thead>
          <tbody>
            {plans.map((p) => (
              <tr key={p.id} className={cn('border-t', !p.isActive && 'opacity-60')} data-slot="maintenance-row">
                <td className="px-3 py-2"><button type="button" className="text-left font-medium hover:underline" onClick={() => setOpen(open === p.assetId ? null : p.assetId)}>{p.asset}</button><p className="text-[11.5px] text-muted-foreground">{p.tagNo}</p></td>
                <td className="px-3 py-2">{p.task}{p.notes && <p className="text-[11.5px] text-muted-foreground">{p.notes}</p>}</td>
                <td className="px-3 py-2">{p.every.toLocaleString()} {p.unit}</td>
                <td className="px-3 py-2">{p.lastDoneOn ? dayLabel(p.lastDoneOn) : '—'}{p.lastReading != null && <p className="text-[11.5px] text-muted-foreground">at {p.lastReading.toLocaleString()} {p.unit}</p>}</td>
                <td className="px-3 py-2">
                  {p.unit === 'km' || p.unit === 'hours'
                    ? <>{p.nextDueReading != null ? `${p.nextDueReading.toLocaleString()} ${p.unit}` : '—'}<p className="text-[11.5px] text-muted-foreground">{p.currentReading != null ? `now ${p.currentReading.toLocaleString()}${p.left != null ? `, ${p.left.toLocaleString()} to go` : ''}` : 'no reading yet'}</p></>
                    : <>{p.nextDueOn ? dayLabel(p.nextDueOn) : '—'}{p.left != null && <p className="text-[11.5px] text-muted-foreground">{p.left < 0 ? `${-p.left} days overdue` : `in ${p.left} days`}</p>}</>}
                </td>
                <td className="px-3 py-2"><span className={cn('rounded px-1.5 py-0.5 text-[11px]', STATE[p.isActive ? p.state : 'unknown'].cls)} data-slot="maintenance-state">{p.isActive ? STATE[p.state].label : 'Paused'}</span></td>
                <td className="px-3 py-2">{p.vendor ?? '—'}{p.estimatedCostPaise != null && <p className="text-[11.5px] text-muted-foreground">about {money(p.estimatedCostPaise)}</p>}</td>
                <td className="px-3 py-2 text-right">
                  {canCreate && <div className="flex justify-end gap-1"><Button size="xs" variant="outline" onClick={() => setLogFor(p)} data-slot="maintenance-log"><Wrench className="mr-1 size-3" />Done</Button><Button size="xs" variant="ghost" onClick={() => setPlanFor(p)}>Edit</Button></div>}
                </td>
              </tr>
            ))}
            {data.data && !plans.length && <tr><td colSpan={8} className="px-3 py-6 text-center text-muted-foreground">No maintenance plans yet. Add one for an asset.</td></tr>}
          </tbody>
        </table>
      </Card>
      {open && <AssetHistory assetId={open} canCreate={canCreate} onChanged={() => data.refetch()} />}
      {planFor && <PlanDialog existing={planFor === 'new' ? null : planFor} assets={assetOptions} onClose={() => setPlanFor(null)} onSaved={() => { setPlanFor(null); data.refetch(); }} />}
      {logFor && <LogDialog plan={logFor} onClose={() => setLogFor(null)} onSaved={() => { setLogFor(null); data.refetch(); }} />}
    </div>
  );
}

function AssetHistory({ assetId, canCreate, onChanged }: { assetId: string; canCreate: boolean; onChanged: () => void }) {
  const h = useApi(() => api.get<History>('/api/asset-maintenance', { view: 'history', assetId }), [assetId]);
  const [reading, setReading] = useState('');
  const [busy, setBusy] = useState(false);
  const d = h.data;
  if (!d) return null;
  const addReading = async () => {
    setBusy(true);
    try { await api.post('/api/asset-maintenance', { action: 'reading', assetId, readOn: today(), reading: Number(reading) }); toast.success('Reading recorded'); setReading(''); h.refetch(); onChanged(); } catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <Card className="grid gap-4 p-4 lg:grid-cols-[1.6fr_1fr]" data-slot="maintenance-history">
      <div>
        <p className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Services done · {money(d.totalCostPaise)} in all</p>
        <table className="w-full text-[12px]">
          <tbody>
            {d.services.map((s) => (
              <tr key={s.id} className="border-t"><td className="py-1">{dayLabel(s.doneOn)}</td><td className="py-1">{s.description}{s.task && <span className="text-muted-foreground"> · {s.task}</span>}</td><td className="py-1">{s.reading != null ? s.reading.toLocaleString() : ''}</td><td className="py-1 text-right tabular">{money(s.costPaise)}</td>
                <td className="py-1 text-[11.5px] text-muted-foreground">{s.vendor ?? ''}{s.bill ? <> · <a className="text-link hover:underline" href={`/purchases/bills/${s.bill.id}`}>{s.bill.number}</a></> : ''}{s.expense ? ` · ${s.expense.number}` : ''}</td></tr>
            ))}
            {!d.services.length && <tr><td className="py-2 text-muted-foreground">No service logged yet.</td></tr>}
          </tbody>
        </table>
      </div>
      <div>
        <p className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Meter readings</p>
        <ul className="space-y-0.5 text-[12px]">{d.readings.map((r, i) => <li key={i}>{dayLabel(r.readOn)}: {r.reading.toLocaleString()} {r.unit}</li>)}{!d.readings.length && <li className="text-muted-foreground">None yet.</li>}</ul>
        {canCreate && <div className="mt-2 flex gap-2"><Input type="number" min={0} value={reading} onChange={(e) => setReading(e.target.value)} placeholder="Today's reading" className="w-40" data-slot="maintenance-reading" /><Button size="sm" disabled={!reading || busy} onClick={addReading}>Record</Button></div>}
      </div>
    </Card>
  );
}

function PlanDialog({ existing, assets, onClose, onSaved }: { existing: Plan | null; assets: { id: string; label: string }[]; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState(() => ({
    assetId: existing?.assetId ?? assets[0]?.id ?? '', task: existing?.task ?? '', every: String(existing?.every ?? 6), unit: (existing?.unit ?? 'months') as Unit,
    lastDoneOn: existing?.lastDoneOn ?? '', lastReading: existing?.lastReading == null ? '' : String(existing.lastReading), vendorId: existing?.vendorId ?? '',
    estimatedCostPaise: existing?.estimatedCostPaise ?? 0, notes: existing?.notes ?? '', isActive: existing?.isActive ?? true,
  }));
  const [busy, setBusy] = useState(false);
  const usage = f.unit === 'km' || f.unit === 'hours';
  const save = async () => {
    setBusy(true);
    try {
      await api.post('/api/asset-maintenance', { action: 'save-plan', ...(existing ? { id: existing.id } : {}), plan: {
        assetId: f.assetId, task: f.task, intervalValue: Number(f.every), intervalUnit: f.unit, lastDoneOn: f.lastDoneOn || null, lastReading: f.lastReading === '' ? null : Number(f.lastReading),
        vendorId: f.vendorId || null, estimatedCostPaise: f.estimatedCostPaise || null, notes: f.notes || null, isActive: f.isActive,
      } });
      toast.success(existing ? 'Plan saved' : 'Plan added'); onSaved();
    } catch (e) { toast.error('Not saved', { description: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-xl" data-slot="maintenance-plan-dialog">
        <DialogHeader><DialogTitle>{existing ? 'Edit plan' : 'New maintenance plan'}</DialogTitle><DialogDescription>A task due every so often, by time or by use.</DialogDescription></DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Asset" required className="sm:col-span-2"><select className={sel} value={f.assetId} onChange={(e) => setF({ ...f, assetId: e.target.value })} disabled={!!existing} data-slot="plan-asset">{assets.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</select></Field>
          <Field label="Task" required className="sm:col-span-2"><Input value={f.task} onChange={(e) => setF({ ...f, task: e.target.value })} placeholder="Oil change, safety inspection, calibration" data-slot="plan-task" /></Field>
          <Field label="Every" required><div className="flex gap-2"><Input type="number" min={1} value={f.every} onChange={(e) => setF({ ...f, every: e.target.value })} data-slot="plan-every" /><select className={sel} value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value as Unit })} data-slot="plan-unit"><option value="days">days</option><option value="months">months</option><option value="km">km</option><option value="hours">hours</option></select></div></Field>
          {usage ? <Field label="Reading at the last service" hint="Blank: the plan starts from nil"><Input type="number" min={0} value={f.lastReading} onChange={(e) => setF({ ...f, lastReading: e.target.value })} /></Field>
            : <Field label="Last done on" hint="Blank: counts from the asset's purchase"><Input type="date" value={f.lastDoneOn} onChange={(e) => setF({ ...f, lastDoneOn: e.target.value })} /></Field>}
          <Field label="Usually done by"><ContactPicker kind="vendor" value={f.vendorId} onChange={(v) => setF({ ...f, vendorId: v })} /></Field>
          <Field label="Estimated cost"><MoneyInput valuePaise={f.estimatedCostPaise} onChangePaise={(v) => setF({ ...f, estimatedCostPaise: v })} /></Field>
          <Field label="Notes" className="sm:col-span-2"><Input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
          {existing && <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> Plan is active</label>}
        </div>
        <DialogFooter><Button variant="outline" onClick={onClose}>Cancel</Button><Button onClick={save} disabled={busy || !f.task.trim() || !f.assetId} data-slot="plan-save">{busy ? 'Saving…' : 'Save plan'}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function LogDialog({ plan, onClose, onSaved }: { plan: Plan; onClose: () => void; onSaved: () => void }) {
  const usage = plan.unit === 'km' || plan.unit === 'hours';
  const [f, setF] = useState({ doneOn: today(), description: plan.task, reading: '', costPaise: plan.estimatedCostPaise ?? 0, vendorId: plan.vendorId ?? '' });
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await api.post('/api/asset-maintenance', { action: 'log', assetId: plan.assetId, planId: plan.id, doneOn: f.doneOn, description: f.description, reading: f.reading === '' ? null : Number(f.reading), costPaise: f.costPaise, vendorId: f.vendorId || null });
      toast.success(`${plan.task} logged; the next one is scheduled`); onSaved();
    } catch (e) { toast.error('Not logged', { description: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-lg" data-slot="maintenance-log-dialog">
        <DialogHeader><DialogTitle>{plan.task}: done</DialogTitle><DialogDescription>{plan.asset}. The plan&apos;s next due moves on from this service. Record the cost here; the bill or expense it came on is posted on its own.</DialogDescription></DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Done on" required><Input type="date" value={f.doneOn} onChange={(e) => setF({ ...f, doneOn: e.target.value })} /></Field>
          <Field label={`Meter reading (${plan.unit})`} required={usage}><Input type="number" min={0} value={f.reading} onChange={(e) => setF({ ...f, reading: e.target.value })} data-slot="log-reading" /></Field>
          <Field label="What was done" required className="sm:col-span-2"><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
          <Field label="Cost"><MoneyInput valuePaise={f.costPaise} onChangePaise={(v) => setF({ ...f, costPaise: v })} /></Field>
          <Field label="Done by"><ContactPicker kind="vendor" value={f.vendorId} onChange={(v) => setF({ ...f, vendorId: v })} /></Field>
        </div>
        <DialogFooter><Button variant="outline" onClick={onClose}>Cancel</Button><Button onClick={save} disabled={busy || !f.description.trim() || (usage && f.reading === '')} data-slot="log-save">{busy ? 'Saving…' : 'Log service'}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
