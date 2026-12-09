'use client';

// Approvals — what is waiting for a second pair of eyes, and the rules that
// decide what needs one.

import { useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, Plus, ShieldCheck, Undo2, X } from 'lucide-react';
import { toast } from 'sonner';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { PageHeader } from '@/components/shared/page-header';
import { Money } from '@/components/shared/money';
import { formatINR } from '@/lib/money';
import { EmptyState } from '@/components/shared/empty-state';
import { AsyncPage, LoadingRows } from '@/components/shared/async-state';
import { Field, MoneyInput } from '@/components/shared/form-bits';
import { ReportTable } from '@/components/shared/report-shell';
import { approvals, type ApprovalDoc, type ApprovalRule, type ApproverRole, type Approver, type ApproverSpec } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { RowActions, useConfirmDelete } from '@/components/shared/row-actions';
import { AdminRequestsCard } from '@/components/approvals/admin-requests-card';

const th = 'px-3 py-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground';
const DOC_LABEL: Record<ApprovalDoc, string> = { invoice: 'Invoices', bill: 'Bills', journal: 'Manual journals', payment_batch: 'Payment batches', credit_note: 'Credit notes', purchase_order: 'Purchase orders' };
const ROLES: ApproverRole[] = ['admin', 'accountant', 'sales', 'staff'];
const href = (doc: ApprovalDoc, id: string) =>
  doc === 'invoice' ? `/sales/invoices/${id}` : doc === 'bill' ? `/purchases/bills/${id}`
    : doc === 'credit_note' ? `/sales/credit-notes/${id}`
    : doc === 'purchase_order' ? `/purchases/purchase-orders?edit=${id}`
    : doc === 'journal' ? '/accountant/journals' : '/purchases/payment-batches';

export default function ApprovalsPage() {
  const state = useApi(() => approvals.overview(), []);
  const refresh = () => void state.refetch();

  const act = async (fn: () => Promise<unknown>, done: string) => {
    try {
      await fn();
      toast.success(done);
      refresh();
    } catch (e) {
      // A step of the approval matrix taken, with more to come: not an error.
      if (e instanceof Error && e.name === 'StepTaken') { toast.success(e.message); refresh(); return; }
      toast.error('Could not do that', { description: e instanceof Error ? e.message : String(e) });
    }
  };

  return (
    <>
      <PageHeader
        title="Approvals"
        description="Invoices, bills, journals and payment batches a rule holds for approval, and requests to undo or change posted work. Whoever submits one cannot approve it."
      />
      {/* Reversals, voids, deletions and invoice changes asked for by people who are not admins (2026-11-28). */}
      <div className="mb-6"><AdminRequestsCard highlight={typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('request')} /></div>
      <AsyncPage state={state} loading={<LoadingRows rows={6} />}>
        {(d) => (
          <div className="space-y-6">
            {d.pending.length === 0 ? (
              <EmptyState
                icon={ShieldCheck}
                title="Nothing waiting"
                description={d.rules.some((r) => r.isActive) ? 'Everything submitted has been dealt with.' : 'No approval rules are on, so documents post straight away.'}
              />
            ) : (
              <ReportTable>
                <thead>
                  <tr className="border-b bg-muted/50">
                    <th className={`${th} text-left`}>Document</th>
                    <th className={`${th} text-left`}>Party</th>
                    <th className={`${th} text-left`}>Submitted by</th>
                    <th className={`${th} text-left`}>Approver</th>
                    <th className={`${th} text-right`}>Amount</th>
                    <th className="w-56" />
                  </tr>
                </thead>
                <tbody>
                  {d.pending.map((p) => (
                    <tr key={`${p.documentType}-${p.id}`} className="border-b last:border-0">
                      <td className="px-3 py-2 text-sm">
                        <Link href={href(p.documentType, p.id)} className="font-medium hover:underline">{p.number}</Link>
                        <Badge variant="outline" className="ml-2 text-[10px]">{p.documentType.replaceAll('_', ' ')}</Badge>
                      </td>
                      <td className="px-3 py-2 text-sm">{p.partyName}</td>
                      <td className="px-3 py-2 text-xs text-muted-foreground">
                        {p.submittedBy ?? '—'}
                        {p.submittedAt && <span className="block">{new Date(p.submittedAt).toLocaleString('en-IN')}</span>}
                      </td>
                      <td className="px-3 py-2 text-xs">
                        {p.approverLabel ? cap(p.approverLabel) : p.approverRole ? cap(p.approverRole) : '—'}
                        {/* The approval matrix: which step of the rule the document is at. */}
                        {p.of > 1 && <span className="block normal-case text-muted-foreground" data-slot="approval-step">step {p.step} of {p.of}</span>}
                      </td>
                      <td className="px-3 py-2 text-right font-medium"><Money value={p.totalPaise} /></td>
                      <td className="px-3 py-2">
                        {p.canApprove ? (
                          <div className="flex justify-end gap-1.5">
                            <Button size="xs" variant="outline" className="gap-1" onClick={() => {
                              const reason = window.prompt(`Send ${p.number} back? Say what needs changing.`);
                              if (reason?.trim()) void act(() => approvals.reject(p.documentType, p.id, reason.trim()), `${p.number} sent back`);
                            }}>
                              <Undo2 className="size-3" /> Send back
                            </Button>
                            <Button size="xs" className="gap-1" onClick={() => void act(async () => {
                              const r = await approvals.approve(p.documentType, p.id);
                              if (r.pending) throw Object.assign(new Error(`Step ${r.step} of ${r.of} approved. ${p.number} now waits for ${r.nextRole} approval.`), { name: 'StepTaken' });
                            }, p.documentType === 'payment_batch' ? `${p.number} released to the bank` : `${p.number} approved and posted`)}>
                              <CheckCircle2 className="size-3" /> Approve
                            </Button>
                          </div>
                        ) : (
                          <span className="block text-right text-xs text-muted-foreground">Not yours to approve</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </ReportTable>
            )}

            <section className="space-y-2" data-slot="approval-history">
              <h3 className="text-sm font-semibold">Approval history</h3>
              {d.recent.length === 0 ? (
                <p className="text-xs text-muted-foreground">Nothing has been submitted for approval yet.</p>
              ) : (
                <ReportTable>
                  <thead>
                    <tr className="border-b bg-muted/50">
                      <th className={`${th} text-left`}>When</th>
                      <th className={`${th} text-left`}>Document</th>
                      <th className={`${th} text-left`}>Decision</th>
                      <th className={`${th} text-left`}>By</th>
                      <th className={`${th} text-left`}>Note</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.recent.map((r, i) => (
                      <tr key={`${r.documentType}-${r.id}-${r.at}-${i}`} className="border-b last:border-0" data-slot="approval-decision">
                        <td className="px-3 py-2 text-xs text-muted-foreground tabular">{new Date(r.at).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</td>
                        <td className="px-3 py-2 text-sm">
                          {/* A discarded draft is gone: named, not linked. */}
                          {(r.action as string) === 'discarded'
                            ? <span className="font-medium">{r.number}</span>
                            : <Link href={href(r.documentType, r.id)} className="font-medium hover:underline">{r.number}</Link>}
                          <Badge variant="outline" className="ml-2 text-[10px]">{r.documentType.replaceAll('_', ' ')}</Badge>
                        </td>
                        <td className="px-3 py-2 text-xs">
                          <Badge variant="outline" data-slot="approval-decision-action"
                            className={r.action === 'approved' ? 'border-emerald-500/40 text-emerald-700 dark:text-emerald-300' : r.action === 'rejected' ? 'border-red-500/40 text-red-700 dark:text-red-300' : (r.action as string) === 'discarded' ? 'border-amber-500/40 text-amber-700 dark:text-amber-300' : ''}>
                            {r.action === 'approved' ? 'Approved' : r.action === 'rejected' ? 'Sent back' : (r.action as string) === 'discarded' ? 'Discarded' : 'Submitted'}
                          </Badge>
                        </td>
                        <td className="px-3 py-2 text-xs">{r.by ?? '—'}</td>
                        <td className="px-3 py-2 text-xs text-muted-foreground">{r.note ?? ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </ReportTable>
              )}
            </section>

            <Rules rules={d.rules} canEdit={d.canEditRules} onChanged={refresh} choices={d.choices ?? { customRoles: [], people: [] }} />
          </div>
        )}
      </AsyncPage>
    </>
  );
}

/** A step's approver as one value for a select: role:accountant, custom:12, user:5 or head. */
type Who = string;
const whoOf = (a: Approver): Who => (a.kind === 'custom_role' ? `custom:${a.customRoleId}` : a.kind === 'user' ? `user:${a.userId}` : a.kind === 'cost_centre_head' ? 'head' : `role:${a.role}`);
const specOf = (w: Who): ApproverSpec => {
  const [k, v] = w.split(':');
  return k === 'custom' ? { kind: 'custom_role', customRoleId: Number(v) } : k === 'user' ? { kind: 'user', userId: Number(v) } : k === 'head' ? { kind: 'cost_centre_head' } : { kind: 'role', role: v as ApproverRole };
};
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

function WhoSelect({ value, onChange, choices, slot }: { value: Who; onChange: (w: Who) => void; choices: Choices; slot?: string }) {
  return (
    <select className="h-9 w-full min-w-44 rounded-md border bg-background px-2 text-sm" value={value} onChange={(e) => onChange(e.target.value)} data-slot={slot}>
      <optgroup label="A role">{ROLES.map((r) => <option key={r} value={`role:${r}`}>{cap(r)}</option>)}</optgroup>
      {choices.customRoles.length > 0 && <optgroup label="A custom role">{choices.customRoles.map((r) => <option key={r.id} value={`custom:${r.id}`}>{r.name}</option>)}</optgroup>}
      <optgroup label="The department">
        <option value="head">Head of the document&apos;s department (cost centre)</option>
      </optgroup>
      {choices.people.length > 0 && <optgroup label="A person">{choices.people.map((u) => <option key={u.id} value={`user:${u.id}`}>{u.name}</option>)}</optgroup>}
    </select>
  );
}

type Choices = { customRoles: { id: string; name: string }[]; people: { id: string; name: string }[] };

function Rules({ rules, canEdit, onChanged, choices }: { rules: ApprovalRule[]; canEdit: boolean; onChanged: () => void; choices: Choices }) {
  const [doc, setDoc] = useState<ApprovalDoc>('bill');
  const [threshold, setThreshold] = useState(1_00_000_00);
  // The approval matrix: every step's approver, the first included, each a different person (migration 159).
  const [chain, setChain] = useState<Who[]>(['role:accountant']);
  const [adminAny, setAdminAny] = useState(true);
  // The rule being edited, in the same boxes as adding one.
  const [editing, setEditing] = useState<ApprovalRule | null>(null);
  const del = useConfirmDelete();
  const edit = (r: ApprovalRule) => {
    setEditing(r); setDoc(r.documentType); setThreshold(r.thresholdPaise);
    setChain(r.approvers?.length ? r.approvers.map(whoOf) : [r.approverRole, ...(r.steps ?? [])].map((x) => `role:${x}`));
    setAdminAny(r.adminMayApprove !== false);
  };
  const stopEditing = () => { setEditing(null); setDoc('bill'); setThreshold(1_00_000_00); setChain(['role:accountant']); setAdminAny(true); };
  const remove = (r: ApprovalRule) => del.ask({
    title: `Delete the rule for ${DOC_LABEL[r.documentType].toLowerCase()} from ${formatINR(r.thresholdPaise)}?`,
    description: 'New documents no longer wait for it. Documents already waiting for approval stay waiting; approve or reject them as before.',
    reason: false,
    run: () => approvals.deleteRule(r.id),
    done: 'Rule deleted', onDone: () => { if (editing?.id === r.id) stopEditing(); onChanged(); },
  });

  const payload = () => {
    const specs = chain.map(specOf);
    const firstRole = specs[0].kind === 'role' ? specs[0].role! : 'accountant';
    return { documentType: doc, thresholdPaise: threshold, approverRole: firstRole, steps: [], approvers: specs, adminMayApprove: adminAny };
  };
  const save = async (rule: Parameters<typeof approvals.saveRule>[0], done: string) => {
    try {
      await approvals.saveRule(rule);
      toast.success(done);
      onChanged();
    } catch (e) {
      toast.error('Could not save the rule', { description: e instanceof Error ? e.message : String(e) });
    }
  };
  // Switching a rule on or off keeps its chain as it is.
  const toggle = (r: ApprovalRule, v: boolean) => save({
    id: r.id, documentType: r.documentType, thresholdPaise: r.thresholdPaise, approverRole: r.approverRole, steps: r.steps, isActive: v,
    approvers: r.approvers?.map((a) => specOf(whoOf(a))), adminMayApprove: r.adminMayApprove,
  }, v ? 'Rule on' : 'Rule off');

  return (
    <Card className="space-y-4 p-5">
      <div>
        <h3 className="text-sm font-semibold">Rules</h3>
        <p className="mt-1 text-xs text-muted-foreground">
          A document at or above the amount is saved as a draft and needs approval before it posts; a
          manual journal is held out of the books until approved.
          Where several rules apply, the one with the highest amount decides.
          A rule with further steps is an approval matrix: each step is taken by a different person, one after the other, and the document posts at the last.
          A step can be a role, a custom role (such as Finance Manager or CFO), a named person, or the head of the document&apos;s department (its cost centre&apos;s head, set under Accountant → Cost Centres).
          Whoever a step waits for is told under the bell.
        </p>
      </div>
      {rules.length > 0 && (
        <ReportTable>
          <thead>
            <tr className="border-b bg-muted/50">
              <th className={`${th} text-left`}>Documents</th>
              <th className={`${th} text-right`}>From</th>
              <th className={`${th} text-left`}>Approved by</th>
              <th className={`${th} text-left`}>On</th>
              <th className="w-40" />
            </tr>
          </thead>
          <tbody>
            {rules.map((r) => (
              <tr key={r.id} className="border-b last:border-0">
                <td className="px-3 py-2 text-sm">{DOC_LABEL[r.documentType]}</td>
                <td className="px-3 py-2 text-right"><Money value={r.thresholdPaise} /></td>
                <td className="px-3 py-2 text-sm" data-slot="approval-rule-roles">
                  {(r.approvers?.length ? r.approvers.map((a) => cap(a.label)) : [r.approverRole, ...(r.steps ?? [])].map(cap)).join(' → ')}
                  {r.adminMayApprove === false && <span className="block text-[11px] text-muted-foreground">Admins approve only the steps naming them</span>}
                </td>
                <td className="px-3 py-2">
                  <Switch checked={r.isActive} disabled={!canEdit} onCheckedChange={(v) => void toggle(r, v)} />
                </td>
                <td className="px-2 py-2">
                  {canEdit && <RowActions onEdit={() => edit(r)} onDelete={() => remove(r)} />}
                </td>
              </tr>
            ))}
          </tbody>
        </ReportTable>
      )}
      {canEdit && (
        <div className="grid items-end gap-3 sm:grid-cols-4">
          <Field label="Documents">
            <select className="h-9 w-full rounded-md border bg-background px-2 text-sm" value={doc} onChange={(e) => setDoc(e.target.value as ApprovalDoc)}>
              <option value="bill">Bills</option>
              <option value="invoice">Invoices</option>
              <option value="journal">Manual journals</option>
              <option value="payment_batch">Payment batches</option>
              <option value="credit_note">Credit notes</option>
              <option value="purchase_order">Purchase orders</option>
            </select>
          </Field>
          <Field label="From amount"><MoneyInput valuePaise={threshold} onChangePaise={setThreshold} /></Field>
          <Field label="Approved by">
            <WhoSelect value={chain[0]} onChange={(w) => setChain([w, ...chain.slice(1)])} choices={choices} slot="approval-rule-first" />
          </Field>
          {editing ? (
            <div className="flex gap-2">
              <Button onClick={() => void save({ ...payload(), id: editing.id, isActive: editing.isActive }, 'Rule saved').then(stopEditing)} data-slot="approval-rule-save">
                Save rule
              </Button>
              <Button variant="outline" onClick={stopEditing}>Cancel</Button>
            </div>
          ) : (
            <Button className="gap-1.5" onClick={() => void save({ ...payload(), isActive: true }, 'Rule added')} data-slot="approval-rule-add">
              <Plus className="size-4" /> Add rule
            </Button>
          )}
          {/* The approval matrix: further steps (at most four more). */}
          <div className="flex flex-wrap items-end gap-2 sm:col-span-4" data-slot="approval-rule-steps">
            {chain.slice(1).map((w, i) => (
              <Field key={i} label={`Then step ${i + 2} by`}>
                <div className="flex gap-1">
                  <WhoSelect value={w} onChange={(v) => setChain(chain.map((x, j) => (j === i + 1 ? v : x)))} choices={choices} slot={`approval-rule-step-${i + 2}`} />
                  <Button size="icon-sm" variant="ghost" aria-label="Remove step" onClick={() => setChain(chain.filter((_, j) => j !== i + 1))}><X className="size-3.5" /></Button>
                </div>
              </Field>
            ))}
            {chain.length < 5 && (
              <Button size="sm" variant="ghost" className="gap-1" onClick={() => setChain([...chain, 'role:admin'])} data-slot="approval-rule-add-step">
                <Plus className="size-3.5" /> Add a step
              </Button>
            )}
            <label className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
              <input type="checkbox" className="accent-primary" checked={adminAny} onChange={(e) => setAdminAny(e.target.checked)} data-slot="approval-rule-admin-any" />
              An admin may approve any step
            </label>
          </div>
        </div>
      )}
      {del.dialog}
    </Card>
  );
}
