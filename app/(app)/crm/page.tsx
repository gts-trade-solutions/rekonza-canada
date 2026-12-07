'use client';

// CRM (migration 146): the pipeline of deals by stage, each deal's amount
// weighted by its chance, a deal won into a quote, and what came from another
// CRM through the sync (lib/server/services/crm.ts).

import { useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, MoneyInput } from '@/components/shared/form-bits';
import { ContactPicker } from '@/components/forms/quick-create';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { usePermission } from '@/lib/store/hooks';
import { formatINR } from '@/lib/money';
import { dayLabel } from '@/lib/date-range';
import { cn } from '@/lib/utils';

type Paise = number;
type Stage = 'lead' | 'qualified' | 'proposal' | 'negotiation' | 'approved' | 'won' | 'lost';
interface Deal {
  id: string; title: string; contactId: string | null; contact: string | null; amountPaise: Paise; stage: Stage; probabilityPct: number; weightedPaise: Paise; expectedClose: string | null;
  owner: string | null; source: string | null; externalRef: string | null; estimate: { id: string; number: string; status: string } | null;
  invoice?: { id: string; number: string; status: string } | null; closedOn: string | null; lostReason: string | null; notes: string | null; overdue: boolean;
}
interface Pipeline {
  asOf: string; deals: Deal[]; stages: { value: Stage; label: string; probability: number; count: number; amountPaise: Paise }[];
  summary: { open: number; openPaise: Paise; weightedPaise: Paise; wonThisYear: number; wonPaise: Paise; lostThisYear: number; winRate: number | null };
}

const money = (p: Paise) => formatINR(p);
const today = () => new Date().toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const OPEN: Stage[] = ['lead', 'qualified', 'proposal', 'negotiation', 'approved'];

export default function CrmPage() {
  const canCreate = usePermission('sales', 'create');
  const data = useApi(() => api.get<Pipeline>('/api/crm', { asOf: today() }), []);
  const [editing, setEditing] = useState<Deal | 'new' | null>(null);
  const [busy, setBusy] = useState(false);
  const d = data.data;
  const act = async (body: Record<string, unknown>, ok: string) => {
    setBusy(true);
    try { const r = await api.post<{ number?: string }>('/api/crm', body); toast.success(r.number ? `${ok}: ${r.number}` : ok); data.refetch(); } catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };
  const S = d?.summary;
  return (
    <div className="space-y-4" data-slot="crm-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold">CRM</h1>
          <p className="max-w-3xl text-[13px] text-muted-foreground">Deals from lead through approved to won or lost. A won deal becomes a quote to its customer, or a draft invoice when the work is already done. Another CRM syncs its contacts and deals here through the API with an API key (Settings → Developer).</p>
        </div>
        {canCreate && <Button onClick={() => setEditing('new')} data-slot="crm-new"><Plus className="mr-1 size-3.5" />New deal</Button>}
      </div>
      {S && (
        <Card className="grid gap-x-8 gap-y-1 p-4 text-[13px] sm:grid-cols-2 lg:grid-cols-4" data-slot="crm-summary">
          <p className="flex justify-between"><span className="text-muted-foreground">Open deals</span><span className="tabular">{S.open} · {money(S.openPaise)}</span></p>
          <p className="flex justify-between"><span className="text-muted-foreground">Weighted by chance</span><span className="tabular">{money(S.weightedPaise)}</span></p>
          <p className="flex justify-between"><span className="text-muted-foreground">Won this year</span><span className="tabular">{S.wonThisYear} · {money(S.wonPaise)}</span></p>
          <p className="flex justify-between"><span className="text-muted-foreground">Win rate</span><span className="tabular">{S.winRate == null ? '—' : `${S.winRate}%`}</span></p>
        </Card>
      )}
      {d && (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4" data-slot="crm-board">
          {OPEN.map((stage) => {
            const col = d.stages.find((s) => s.value === stage)!;
            return (
              <Card key={stage} className="p-3" data-slot="crm-stage" data-stage={stage}>
                <p className="mb-2 flex justify-between text-[12px] font-semibold uppercase tracking-wide text-muted-foreground"><span>{col.label} · {col.probability}%</span><span className="tabular">{col.count} · {money(col.amountPaise)}</span></p>
                <div className="space-y-2">
                  {d.deals.filter((x) => x.stage === stage).map((x) => (
                    <div key={x.id} className={cn('rounded-md border p-2 text-[12.5px]', x.overdue && 'border-amber-500/50')} data-slot="crm-deal">
                      <p className="font-medium">{x.title}</p>
                      <p className="text-[11.5px] text-muted-foreground">{x.contact ?? 'No customer yet'} · {money(x.amountPaise)}{x.expectedClose ? ` · by ${dayLabel(x.expectedClose)}` : ''}{x.source ? ` · ${x.source}` : ''}</p>
                      {canCreate && (
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          <select className="h-7 rounded border bg-background px-1 text-[11.5px]" value={x.stage} disabled={busy} onChange={(e) => {
                            const to = e.target.value as Stage;
                            if (to === 'lost') { const why = window.prompt('Why was the deal lost?'); if (why?.trim()) void act({ action: 'move', id: x.id, stage: 'lost', lostReason: why.trim() }, 'Deal lost'); }
                            else void act({ action: 'move', id: x.id, stage: to }, `Moved to ${to}`);
                          }} aria-label="Stage" data-slot="crm-move">
                            {OPEN.map((s) => <option key={s} value={s}>{d.stages.find((y) => y.value === s)!.label}</option>)}<option value="lost">Lost</option>
                          </select>
                          <Button size="xs" disabled={busy || !x.contactId || x.amountPaise <= 0} onClick={() => act({ action: 'win', id: x.id, make: 'quote' }, 'Won; quote made')} data-slot="crm-win">Win → quote</Button>
                          <Button size="xs" variant="outline" disabled={busy || !x.contactId || x.amountPaise <= 0} onClick={() => act({ action: 'win', id: x.id, make: 'invoice' }, 'Won; draft invoice made')} data-slot="crm-win-invoice">Win → invoice</Button>
                          <Button size="xs" variant="ghost" onClick={() => setEditing(x)}>Edit</Button>
                        </div>
                      )}
                    </div>
                  ))}
                  {!col.count && <p className="text-[12px] text-muted-foreground">None</p>}
                </div>
              </Card>
            );
          })}
        </div>
      )}
      {d && d.deals.some((x) => x.stage === 'won' || x.stage === 'lost') && (
        <Card className="overflow-x-auto p-0">
          <table className="w-full text-[12.5px]" data-slot="crm-closed">
            <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground"><tr><th className="px-3 py-2 text-left">Closed deal</th><th className="px-3 py-2 text-left">Customer</th><th className="px-3 py-2 text-right">Amount</th><th className="px-3 py-2 text-left">Outcome</th><th className="px-3 py-2 text-left">Quote / invoice</th></tr></thead>
            <tbody>
              {d.deals.filter((x) => x.stage === 'won' || x.stage === 'lost').map((x) => (
                <tr key={x.id} className="border-t"><td className="px-3 py-2">{x.title}</td><td className="px-3 py-2">{x.contact ?? '—'}</td><td className="px-3 py-2 text-right tabular">{money(x.amountPaise)}</td>
                  <td className="px-3 py-2">{x.stage === 'won' ? <span className="text-emerald-700 dark:text-emerald-400">Won</span> : <span className="text-muted-foreground">Lost{x.lostReason ? `: ${x.lostReason}` : ''}</span>}{x.closedOn ? <span className="text-muted-foreground"> · {dayLabel(x.closedOn)}</span> : ''}</td>
                  <td className="px-3 py-2">{x.estimate ? <Link className="text-link hover:underline" href="/sales/estimates">{x.estimate.number}</Link> : x.invoice ? <Link className="text-link hover:underline" href={`/sales/invoices/${x.invoice.id}`}>{x.invoice.number}</Link> : '—'}</td></tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {editing && <DealDialog existing={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); data.refetch(); }} />}
    </div>
  );
}

function DealDialog({ existing, onClose, onSaved }: { existing: Deal | null; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ title: existing?.title ?? '', contactId: existing?.contactId ?? '', amountPaise: existing?.amountPaise ?? 0, stage: (existing?.stage ?? 'lead') as Stage, expectedClose: existing?.expectedClose ?? '', notes: existing?.notes ?? '' });
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await api.post('/api/crm', { action: 'save', ...(existing ? { id: existing.id } : {}), deal: { title: f.title, contactId: f.contactId || null, amountPaise: f.amountPaise, stage: f.stage, expectedClose: f.expectedClose || null, notes: f.notes || null } });
      toast.success(existing ? 'Deal saved' : 'Deal added'); onSaved();
    } catch (e) { toast.error('Not saved', { description: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-lg" data-slot="crm-dialog">
        <DialogHeader><DialogTitle>{existing ? 'Edit deal' : 'New deal'}</DialogTitle><DialogDescription>What is being sold, to whom, for how much, and when it should close.</DialogDescription></DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Title" required className="sm:col-span-2"><Input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="Brake pads, 200 sets" data-slot="deal-title" /></Field>
          <Field label="Customer"><ContactPicker kind="customer" value={f.contactId} onChange={(v) => setF({ ...f, contactId: v })} /></Field>
          <Field label="Amount"><MoneyInput valuePaise={f.amountPaise} onChangePaise={(v) => setF({ ...f, amountPaise: v })} /></Field>
          <Field label="Stage"><select className="h-9 w-full rounded-[var(--radius-button)] border border-input bg-surface px-2 text-[13px]" value={f.stage} onChange={(e) => setF({ ...f, stage: e.target.value as Stage })} disabled={existing?.stage === 'won'}>{OPEN.map((s) => <option key={s} value={s}>{s}</option>)}</select></Field>
          <Field label="Expected close"><Input type="date" value={f.expectedClose} onChange={(e) => setF({ ...f, expectedClose: e.target.value })} /></Field>
          <Field label="Notes" className="sm:col-span-2"><Input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
        </div>
        <DialogFooter><Button variant="outline" onClick={onClose}>Cancel</Button><Button onClick={save} disabled={busy || !f.title.trim()} data-slot="deal-save">{busy ? 'Saving…' : 'Save deal'}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
