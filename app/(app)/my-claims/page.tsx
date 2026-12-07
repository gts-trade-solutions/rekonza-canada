'use client';

// My Expense Claims: an employee's own claims, from their phone or desk
// (lib/server/payroll/claims.ts, self-service). They are the employee whose
// record carries their sign-in email. A claim is entered with the receipt
// photographed or attached; payroll approves it and repays it with the next
// pay run. A claim still waiting can be withdrawn.

import { Fragment, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, Plus, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Field, MoneyInput } from '@/components/shared/form-bits';
import { Attachments } from '@/components/shared/attachments';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { formatINR } from '@/lib/money';
import { dayLabel } from '@/lib/date-range';
import { PROVINCES } from '@/lib/tax/canada';
import { craMileage } from '@/lib/payroll/canada-mileage';
import { cn } from '@/lib/utils';

interface Claim {
  id: string; claimDate: string; category: string; description: string | null; amountPaise: number; status: 'submitted' | 'approved' | 'rejected'; reviewNote: string | null;
  runMonth: string | null; caRun?: { payDate: string } | null; province?: string | null; gstPaise?: number; qstPaise?: number; distanceKm?: number | null; ratePerKm?: number | null;
}
interface Mine { employee: { id: string; code: string; name: string } | null; claims: Claim[]; categories: string[]; canadian: boolean }

const today = () => new Date().toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const sel = 'h-9 w-full rounded-[var(--radius-button)] border border-input bg-surface px-2 text-[13px]';
const STATUS: Record<Claim['status'], string> = { submitted: 'Waiting for approval', approved: 'Approved', rejected: 'Not approved' };

export default function MyClaimsPage() {
  const state = useApi(() => api.get<Mine>('/api/my-claims'), []);
  const d = state.data;
  const blank = { claimDate: today(), category: '', description: '', amount: 0, province: 'ON', gst: 0, qst: 0, km: '' };
  const [f, setF] = useState(blank);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const category = f.category || d?.categories[0] || '';
  const journey = /mileage|conveyance|travel|fuel/i.test(category);
  const mileage = journey && Number(f.km) > 0;
  const mileageCents = mileage && d?.canadian ? craMileage(Number(f.km), Number(f.claimDate.slice(0, 4)), f.province).amountCents : 0;
  const save = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ id: string }>('/api/my-claims', {
        claimDate: f.claimDate, category, description: f.description || null, amountPaise: mileage ? 0 : f.amount,
        ...(d?.canadian ? { province: f.province, gstPaise: mileage ? 0 : f.gst, qstPaise: !mileage && f.province === 'QC' ? f.qst : 0 } : {}),
        ...(mileage ? { distanceKm: Number(f.km) } : {}),
      });
      toast.success('Claim submitted', { description: 'Add the receipt below; payroll is told it waits.' });
      setF({ ...blank, category });
      await state.refetch();
      setOpen(r.id);
    } catch (e) { toast.error('Not submitted', { description: errorText(e) }); } finally { setBusy(false); }
  };
  const withdraw = async (c: Claim) => {
    if (!window.confirm(`Withdraw the ${c.category.toLowerCase()} claim of ${formatINR(c.amountPaise)}?`)) return;
    setBusy(true);
    try { await api.delete(`/api/my-claims?id=${c.id}`); toast.success('Claim withdrawn'); await state.refetch(); } catch (e) { toast.error('Not withdrawn', { description: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <div className="mx-auto max-w-3xl space-y-4" data-slot="my-claims-page">
      <div>
        <h1 className="text-[22px] font-semibold">My Expense Claims</h1>
        <p className="text-[13px] text-muted-foreground">Money you spent for the business, with the receipt. Once approved it is repaid with your next pay, outside your salary.</p>
      </div>
      {d && !d.employee && (
        <Card className="p-4 text-[13px]" data-slot="my-claims-unlinked">
          Your sign-in is not linked to an employee record. Ask payroll to put your sign-in email on your employee record, and your claims will show here.
        </Card>
      )}
      {d?.employee && (
        <>
          <Card className="space-y-3 p-4" data-slot="my-claims-form">
            <p className="text-sm font-semibold">New claim <span className="font-normal text-muted-foreground">· {d.employee.name}</span></p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Spent on"><Input type="date" value={f.claimDate} max={today()} onChange={(e) => setF({ ...f, claimDate: e.target.value })} /></Field>
              <Field label="For"><select className={sel} value={category} onChange={(e) => setF({ ...f, category: e.target.value })} data-slot="my-claim-category">{d.categories.map((c) => <option key={c} value={c}>{c}</option>)}</select></Field>
              {journey && <Field label="Distance in your own car (km)" hint={d.canadian ? 'At the CRA rate; leave empty for a receipt instead' : 'Leave empty for a receipt instead'}><Input type="number" min={0} step="0.1" value={f.km} onChange={(e) => setF({ ...f, km: e.target.value })} data-slot="my-claim-km" /></Field>}
              <Field label="Amount" required>
                {mileage ? <Input readOnly className="bg-muted/40" value={d.canadian ? (mileageCents / 100).toFixed(2) : 'Worked out by payroll'} data-slot="my-claim-mileage-amount" /> : <MoneyInput valuePaise={f.amount} onChangePaise={(v) => setF({ ...f, amount: v })} />}
              </Field>
              {d.canadian && (
                <>
                  <Field label="Spent in"><select className={sel} value={f.province} onChange={(e) => setF({ ...f, province: e.target.value })}>{PROVINCES.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</select></Field>
                  {!mileage && <Field label="GST/HST on the receipt"><MoneyInput valuePaise={f.gst} onChangePaise={(v) => setF({ ...f, gst: v })} /></Field>}
                  {!mileage && f.province === 'QC' && <Field label="QST on the receipt"><MoneyInput valuePaise={f.qst} onChangePaise={(v) => setF({ ...f, qst: v })} /></Field>}
                </>
              )}
              <Field label="What it was" className="sm:col-span-2"><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder="Taxi to the client's site" data-slot="my-claim-description" /></Field>
            </div>
            <Button className="w-fit gap-1.5" disabled={busy || (!mileage && !f.amount) || (mileage && !d.canadian)} onClick={() => void save()} data-slot="my-claim-submit">
              {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />} Submit claim
            </Button>
            {mileage && !d.canadian && <p className="text-[12px] text-muted-foreground">Kilometre claims are worked out by payroll at the company&apos;s rate: enter the amount from your log instead.</p>}
          </Card>
          <Card className="p-0">
            <table className="w-full text-[13px]" data-slot="my-claims-table">
              <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground"><tr><th className="px-3 py-2 text-left">Claim</th><th className="px-3 py-2 text-right">Amount</th><th className="px-3 py-2 text-left">Status</th><th /></tr></thead>
              <tbody>
                {d.claims.map((c) => (
                  <Fragment key={c.id}>
                    <tr className="cursor-pointer border-t hover:bg-accent/40" onClick={() => setOpen(open === c.id ? null : c.id)} data-slot="my-claim-row" data-status={c.status}>
                      <td className="px-3 py-2">{c.category}{c.description ? <span className="text-muted-foreground"> · {c.description}</span> : null}
                        <span className="block text-[11px] text-muted-foreground">{dayLabel(c.claimDate)}{c.distanceKm ? ` · ${c.distanceKm} km × ${(c.ratePerKm ?? 0).toFixed(2)}` : ''}</span></td>
                      <td className="px-3 py-2 text-right tabular">{formatINR(c.amountPaise)}</td>
                      <td className="px-3 py-2">
                        <Badge variant="outline" className={cn('text-[10px]', c.status === 'approved' && 'border-emerald-500/40', c.status === 'rejected' && 'border-destructive/40 text-destructive', c.status === 'submitted' && 'border-amber-500/50')}>{STATUS[c.status]}</Badge>
                        {(c.caRun || c.runMonth) && <span className="block text-[11px] text-muted-foreground">Repaid {c.caRun ? `with the pay of ${dayLabel(c.caRun.payDate)}` : `in ${c.runMonth}`}</span>}
                        {c.reviewNote && <span className="block text-[11px] text-muted-foreground">{c.reviewNote}</span>}
                      </td>
                      <td className="px-3 py-2 text-right">{c.status === 'submitted' && <Button size="xs" variant="ghost" disabled={busy} onClick={(e) => { e.stopPropagation(); void withdraw(c); }} aria-label="Withdraw"><Trash2 className="size-3.5" /></Button>}</td>
                    </tr>
                    {open === c.id && <tr><td colSpan={4} className="bg-muted/20 px-3 py-3"><Attachments targetType="reimbursement_claim" targetId={c.id} canEdit={!c.caRun && !c.runMonth} title="Receipts" camera /></td></tr>}
                  </Fragment>
                ))}
                {!d.claims.length && <tr><td colSpan={4} className="px-3 py-6 text-center text-muted-foreground">No claim yet.</td></tr>}
              </tbody>
            </table>
          </Card>
        </>
      )}
    </div>
  );
}
