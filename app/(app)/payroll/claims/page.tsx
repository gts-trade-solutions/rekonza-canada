'use client';

// Expense claims: what an employee spent for the business, with the bills
// attached. Approved claims are repaid with the payroll of the month they
// fall in, as reimbursements — not salary, so not taxed. In a Canadian company
// (migration 148) they are repaid with the next pay run, and carry the
// province and the GST/HST and QST on the receipts, claimed back as credits.

import Link from 'next/link';
import { Fragment, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/shared/page-header';
import { AsyncPage, LoadingRows } from '@/components/shared/async-state';
import { Field, MoneyInput } from '@/components/shared/form-bits';
import { Money } from '@/components/shared/money';
import { Attachments } from '@/components/shared/attachments';
import { craMileage } from '@/lib/payroll/canada-mileage';
import { api, ApiError } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { usePermission } from '@/lib/store/hooks';
import { cn } from '@/lib/utils';
import { PROVINCES } from '@/lib/tax/canada';
import { DeleteButton, EditButton, reasonQuery, useConfirmDelete } from '@/components/shared/row-actions';

interface Claim {
  id: string; employeeId: string; code: string; name: string; claimDate: string; category: string; description: string | null;
  amountPaise: number; status: 'submitted' | 'approved' | 'rejected'; reviewNote: string | null;
  runId: string | null; runMonth: string | null; runStatus: string | null;
  province?: string | null; gstPaise?: number; qstPaise?: number; caRun?: { id: string; payDate: string; status: string } | null;
  /** By the kilometre (migration 166). */
  distanceKm?: number | null; ratePerKm?: number | null;
}

const today = () => new Date().toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const select = 'h-9 w-full rounded-md border border-input bg-background px-2 text-sm';
const TONE: Record<Claim['status'], string> = {
  submitted: 'border-amber-500/40 text-amber-700 dark:text-amber-300',
  approved: 'border-emerald-500/40 text-emerald-700 dark:text-emerald-300',
  rejected: 'text-muted-foreground',
};

export default function ClaimsPage() {
  const canCreate = usePermission('payroll', 'create');
  const canEdit = usePermission('payroll', 'edit');
  const canApprove = usePermission('payroll', 'approve');
  const canDelete = usePermission('payroll', 'void');
  const state = useApi(() => api.get<{ claims: Claim[]; categories: string[]; canadian?: boolean }>('/api/payroll/claims'), []);
  const canadian = !!state.data?.canadian;
  const employees = useApi(() => api.get<{ employees: { id: string; code: string; name: string; dateOfLeaving: string | null }[] }>('/api/payroll/employees'), []);
  const blank = { employeeId: '', claimDate: today(), category: 'Local conveyance', description: '', amount: 0, province: 'ON', gst: 0, qst: 0, km: '', rate: '' };
  const [f, setF] = useState(blank);
  // A category the company's list has (a Canadian company's differ): the first, if the one held is not on it.
  const categories = state.data?.categories;
  useEffect(() => {
    if (categories?.length && !categories.includes(f.category)) setF((x) => ({ ...x, category: categories[0] }));
  }, [categories, f.category]);
  // The claim being corrected, in the same form as a new one.
  const [editing, setEditing] = useState<Claim | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const del = useConfirmDelete();

  const edit = (c: Claim) => {
    setEditing(c);
    setF({ employeeId: c.employeeId, claimDate: c.claimDate, category: c.category, description: c.description ?? '', amount: c.amountPaise, province: c.province ?? 'ON', gst: c.gstPaise ?? 0, qst: c.qstPaise ?? 0, km: c.distanceKm ? String(c.distanceKm) : '', rate: c.ratePerKm ? String(c.ratePerKm) : '' });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const stopEditing = () => { setEditing(null); setF({ ...blank, employeeId: f.employeeId }); };
  const remove = (c: Claim) => del.ask({ reasonRequired: true,
    title: `Delete the ${c.category.toLowerCase()} claim of ${c.name}?`,
    description: 'It goes, with a line in the audit trail; a draft payroll that was repaying it is worked out again. A claim repaid by a posted payroll stays.',
    run: (reason) => api.delete(`/api/payroll/claims?id=${c.id}${reasonQuery(reason, false)}`),
    done: 'Claim deleted', onDone: () => { if (editing?.id === c.id) stopEditing(); void state.refetch(); },
  });

  // A journey by the kilometre: the amount comes from the distance and the rate.
  const mileage = Number(f.km) > 0;
  const craRate = canadian ? craMileage(Number(f.km) || 0, Number(f.claimDate.slice(0, 4)), f.province).rateCents / 100 : null;
  const mileageAmount = mileage ? Math.round(Number(f.km) * (Number(f.rate) > 0 ? Number(f.rate) : craRate ?? 0) * 100) : 0;
  const save = async () => {
    setBusy(true);
    const payload = {
      employeeId: f.employeeId, claimDate: f.claimDate, category: f.category, description: f.description || null, amountPaise: mileage ? 0 : f.amount,
      ...(canadian ? { province: f.province, gstPaise: mileage ? 0 : f.gst, qstPaise: !mileage && f.province === 'QC' ? f.qst : 0 } : {}),
      // By the kilometre: the amount is worked out on the server, at the CRA rate unless one is given.
      ...(mileage ? { distanceKm: Number(f.km), ratePerKm: Number(f.rate) > 0 ? Number(f.rate) : null } : {}),
    };
    try {
      if (editing) {
        await api.put('/api/payroll/claims', { ...payload, id: editing.id });
        toast.success('Claim saved', editing.status !== 'submitted' ? { description: 'It goes back to be approved.' } : undefined);
        setEditing(null);
        setF({ ...blank, employeeId: f.employeeId });
        await state.refetch();
        return;
      }
      const r = await api.post<{ id: string }>('/api/payroll/claims', payload);
      toast.success('Claim recorded', { description: 'Attach the bills to it below.' });
      setF({ ...blank, employeeId: f.employeeId });
      await state.refetch();
      setOpen(r.id);
    } catch (e) {
      if (e instanceof ApiError && e.isQueued) {
        toast.success('Kept on this device', { description: 'It will be sent when you are back online.' });
        setF({ ...blank, employeeId: f.employeeId });
        return;
      }
      toast.error('Not recorded', { description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  const review = async (c: Claim, approve: boolean) => {
    const note = approve ? null : window.prompt(`Reject ${c.name}'s ${c.category.toLowerCase()} claim? Say why.`);
    if (!approve && !note) return;
    try {
      await api.patch('/api/payroll/claims', { id: c.id, approve, note });
      toast.success(approve ? (canadian ? 'Approved: repaid with the next pay run' : 'Approved: repaid with the payroll for its month') : 'Rejected');
      await state.refetch();
    } catch (e) {
      toast.error('Not done', { description: errorText(e) });
    }
  };

  return (
    <>
      <PageHeader title="Expense claims" description={canadian
        ? 'Expenses employees paid for the business, with the receipts attached. Once approved, they are repaid with the next pay run, outside gross pay: no CPP, EI or tax, and not on the T4. The GST/HST and QST on the receipts are claimed back, half of it on meals and entertainment.'
        : "Expenses employees paid for the business, with the bills attached. Once approved, they are repaid with that month's salary."} />
      <AsyncPage state={state} loading={<LoadingRows rows={6} />}>
        {(d) => (
          <div className="space-y-4">
            {canCreate && (
              <Card className="space-y-3 p-5">
                <h3 className="text-sm font-semibold">{editing ? `Edit the claim of ${editing.name}` : 'New claim'}</h3>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                  <Field label="Employee" required>
                    <select value={f.employeeId} onChange={(e) => setF({ ...f, employeeId: e.target.value })} className={select}>
                      <option value="">Choose…</option>
                      {(employees.data?.employees ?? []).filter((e) => !e.dateOfLeaving || e.id === f.employeeId).map((e) => <option key={e.id} value={e.id}>{e.code} · {e.name}</option>)}
                    </select>
                  </Field>
                  <Field label="Spent on"><Input type="date" value={f.claimDate} onChange={(e) => setF({ ...f, claimDate: e.target.value })} /></Field>
                  <Field label="For">
                    <select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })} className={select}>
                      {d.categories.map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </Field>
                  <Field label="Amount" required hint={mileage ? `${f.km} km × ${Number(f.rate) > 0 ? Number(f.rate).toFixed(2) : craRate?.toFixed(2) ?? '?'}` : undefined}>
                    {mileage ? <Input value={(mileageAmount / 100).toFixed(2)} readOnly className="bg-muted/40" data-slot="claim-mileage-amount" /> : <MoneyInput valuePaise={f.amount} onChangePaise={(v) => setF({ ...f, amount: v })} />}
                  </Field>
                  <Field label="Details"><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder="Auto to the client's site" /></Field>
                </div>
                {/* A journey in the employee's own car (migration 166): distance times the CRA rate for the year, or the company's own. */}
                {/mileage|conveyance|travel|fuel/i.test(f.category) && (
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" data-slot="claim-mileage">
                    <Field label="Distance (km)" hint="For a journey in their own car"><Input type="number" min={0} step="0.1" value={f.km} onChange={(e) => setF({ ...f, km: e.target.value })} data-slot="claim-km" /></Field>
                    <Field label="Rate a km" hint={canadian ? `Empty: the CRA rate (${craRate?.toFixed(2) ?? ''}, lower after 5,000 km in the year)` : 'What the company pays a kilometre'}>
                      <Input type="number" min={0} step="0.01" value={f.rate} onChange={(e) => setF({ ...f, rate: e.target.value })} placeholder={canadian ? 'CRA rate' : '0.00'} data-slot="claim-rate" />
                    </Field>
                  </div>
                )}
                {canadian && (
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" data-slot="claim-canada">
                    <Field label="Spent in" hint="The province decides GST or HST">
                      <select value={f.province} onChange={(e) => setF({ ...f, province: e.target.value })} className={select} data-slot="claim-province">
                        {PROVINCES.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}
                      </select>
                    </Field>
                    <Field label="GST/HST on the receipts"><MoneyInput valuePaise={f.gst} onChangePaise={(v) => setF({ ...f, gst: v })} /></Field>
                    {f.province === 'QC' && <Field label="QST on the receipts"><MoneyInput valuePaise={f.qst} onChangePaise={(v) => setF({ ...f, qst: v })} /></Field>}
                  </div>
                )}
                <div className="flex gap-2">
                  <Button size="sm" className="w-fit gap-1.5" disabled={busy || !f.employeeId || (!f.amount && !mileage) || (mileage && !canadian && !(Number(f.rate) > 0))} onClick={() => void save()}>
                    {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />} {editing ? 'Save' : 'Record claim'}
                  </Button>
                  {editing && <Button size="sm" variant="outline" onClick={stopEditing}>Cancel</Button>}
                </div>
              </Card>
            )}
            <Card className="gap-0 overflow-hidden p-0">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b bg-muted/50 text-left text-[10px] uppercase tracking-wide text-muted-foreground">
                      <th className="w-6 px-2 py-2" />
                      <th className="px-3 py-2 font-semibold">Employee</th>
                      <th className="px-3 py-2 font-semibold">Claim</th>
                      <th className="px-3 py-2 text-right font-semibold">Amount</th>
                      <th className="px-3 py-2 font-semibold">Status</th>
                      <th className="px-3 py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {d.claims.length === 0 && <tr><td colSpan={6} className="p-6 text-center text-muted-foreground">No claims yet.</td></tr>}
                    {d.claims.map((c) => {
                      const settled = (!!c.runStatus && c.runStatus !== 'draft') || (!!c.caRun && c.caRun.status !== 'draft');
                      return (
                        <Fragment key={c.id}>
                          <tr className="cursor-pointer hover:bg-accent/40" onClick={() => setOpen(open === c.id ? null : c.id)}>
                            <td className="px-2 py-2 text-muted-foreground">{open === c.id ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}</td>
                            <td className="px-3 py-2"><p className="font-medium">{c.name}</p><p className="text-xs text-muted-foreground">{c.code}</p></td>
                            <td className="px-3 py-2">
                              <p>{c.category}{c.description ? <span className="text-muted-foreground"> · {c.description}</span> : null}</p>
                              <p className="text-xs text-muted-foreground">{new Date(`${c.claimDate}T00:00:00`).toLocaleDateString(canadian ? 'en-CA' : 'en-IN')}
                                {canadian && c.province ? ` · ${c.province}${c.gstPaise ? ` · GST/HST ${(c.gstPaise / 100).toFixed(2)}` : ''}${c.qstPaise ? ` · QST ${(c.qstPaise / 100).toFixed(2)}` : ''}` : ''}
                                {c.distanceKm ? ` · ${c.distanceKm} km × ${(c.ratePerKm ?? 0).toFixed(2)}` : ''}</p>
                            </td>
                            <td className="px-3 py-2 text-right"><Money value={c.amountPaise} /></td>
                            <td className="px-3 py-2">
                              <Badge variant="outline" className={cn('text-[10px] capitalize', TONE[c.status])}>{c.status === 'submitted' ? 'Waiting' : c.status}</Badge>
                              {c.caRun && (
                                <Link href="/payroll/canada" onClick={(e) => e.stopPropagation()} className="ml-2 text-xs text-primary hover:underline" data-slot="claim-ca-run">
                                  {c.caRun.status !== 'draft' ? 'Repaid' : 'On'} the pay run of {c.caRun.payDate}
                                </Link>
                              )}
                              {c.runMonth && (
                                <Link href={`/payroll/runs/${c.runId}`} onClick={(e) => e.stopPropagation()} className="ml-2 text-xs text-primary hover:underline">
                                  {settled ? 'Repaid' : 'On'} {c.runMonth} payroll
                                </Link>
                              )}
                              {c.reviewNote && <p className="text-xs text-muted-foreground">{c.reviewNote}</p>}
                            </td>
                            <td className="px-3 py-2 text-right" onClick={(e) => e.stopPropagation()}>
                              <div className="flex items-center justify-end gap-1">
                                {canApprove && !settled && c.status !== 'approved' && <Button size="xs" onClick={() => void review(c, true)}>Approve</Button>}
                                {canApprove && !settled && c.status !== 'rejected' && <Button size="xs" variant="ghost" onClick={() => void review(c, false)}>Reject</Button>}
                                {/* Repaid by a posted payroll, a claim is part of that month: it stays. */}
                                {canEdit && !settled && <EditButton onClick={() => edit(c)} />}
                                {canDelete && !settled && <DeleteButton onClick={() => remove(c)} />}
                              </div>
                            </td>
                          </tr>
                          {open === c.id && (
                            <tr className="bg-muted/10"><td colSpan={6} className="px-4 py-3">
                              <Attachments targetType="reimbursement_claim" targetId={c.id} canEdit={canEdit && !settled} title="Bills" camera />
                            </td></tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>
        )}
      </AsyncPage>
      {del.dialog}
    </>
  );
}
