'use client';

// A not-for-profit's funds (migration 168): unrestricted, restricted and
// endowment, each with its net assets to a date. A fund is a value of the
// "Fund" reporting tag, so every invoice, bill, expense and journal can say
// which fund it belongs to (lib/server/services/npo.ts).

import { useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field } from '@/components/shared/form-bits';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { usePermission } from '@/lib/store/hooks';
import { formatINR } from '@/lib/money';
import { cn } from '@/lib/utils';

type Kind = 'unrestricted' | 'restricted' | 'endowment';
interface Fund { id: string; name: string; kind: Kind; purpose: string | null; isActive: boolean; balancePaise: number; incomePaise: number; expensePaise: number }
const today = () => new Date().toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const sel = 'h-9 w-full rounded-[var(--radius-button)] border border-input bg-surface px-2 text-[13px]';

export default function FundsPage() {
  const canCreate = usePermission('accountant', 'create');
  const [asOf, setAsOf] = useState(today());
  const data = useApi(() => api.get<{ asOf: string; kinds: Record<Kind, string>; funds: Fund[] }>('/api/npo', { view: 'funds', asOf }), [asOf]);
  const [editing, setEditing] = useState<Fund | 'new' | null>(null);
  const d = data.data;
  const total = (d?.funds ?? []).reduce((t, f) => t + f.balancePaise, 0);
  return (
    <div className="space-y-4" data-slot="funds-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold">Funds</h1>
          <p className="max-w-3xl text-[13px] text-muted-foreground">
            What the organisation may spend as it sees fit (unrestricted), what donors gave for a purpose (restricted), and what is kept while only its income is spent (endowment).
            Each fund is a value of the <Link className="text-link hover:underline" href="/settings?tab=tags">Fund</Link> tag: put it on every invoice, bill, expense and journal, and the <Link className="text-link hover:underline" href="/reports/fund-statement">statement by fund</Link> follows.
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Net assets as of"><Input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value || today())} className="w-40" /></Field>
          {canCreate && <Button onClick={() => setEditing('new')} data-slot="fund-new"><Plus className="mr-1 size-3.5" />New fund</Button>}
        </div>
      </div>
      <Card className="overflow-x-auto p-0">
        <table className="w-full text-[12.5px]" data-slot="funds-table">
          <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-3 py-2 text-left">Fund</th><th className="px-3 py-2 text-left">Kind</th><th className="px-3 py-2 text-right">Income to date</th><th className="px-3 py-2 text-right">Expense to date</th><th className="px-3 py-2 text-right">Net assets</th><th /></tr>
          </thead>
          <tbody>
            {(d?.funds ?? []).map((f) => (
              <tr key={f.id} className={cn('border-t', !f.isActive && 'opacity-60')} data-slot="fund-row">
                <td className="px-3 py-2">{f.name}{f.purpose && <span className="block text-[11px] text-muted-foreground">{f.purpose}</span>}{!f.isActive && <span className="block text-[11px] text-muted-foreground">Closed</span>}</td>
                <td className="px-3 py-2">{d?.kinds[f.kind]}</td>
                <td className="px-3 py-2 text-right tabular">{formatINR(f.incomePaise)}</td>
                <td className="px-3 py-2 text-right tabular">{formatINR(f.expensePaise)}</td>
                <td className="px-3 py-2 text-right tabular font-medium">{formatINR(f.balancePaise)}</td>
                <td className="px-3 py-2 text-right">{canCreate && <Button size="xs" variant="ghost" onClick={() => setEditing(f)}>Edit</Button>}</td>
              </tr>
            ))}
            {d && !d.funds.length && <tr><td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">No fund yet. Choosing a not-for-profit type under Settings lays out the usual ones; or make one here.</td></tr>}
          </tbody>
          {d && d.funds.length > 0 && <tfoot><tr className="border-t bg-muted/30 font-semibold"><td className="px-3 py-2" colSpan={4}>All funds</td><td className="px-3 py-2 text-right tabular">{formatINR(total)}</td><td /></tr></tfoot>}
        </table>
      </Card>
      {editing && d && <FundDialog fund={editing === 'new' ? null : editing} kinds={d.kinds} onClose={() => setEditing(null)} onDone={() => { setEditing(null); data.refetch(); }} />}
    </div>
  );
}

function FundDialog({ fund, kinds, onClose, onDone }: { fund: Fund | null; kinds: Record<Kind, string>; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ name: fund?.name ?? '', kind: fund?.kind ?? 'unrestricted', purpose: fund?.purpose ?? '', isActive: fund?.isActive ?? true });
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await api.post('/api/npo', { action: 'fund', id: fund?.id, name: f.name, kind: f.kind, purpose: f.purpose || null, isActive: f.isActive });
      toast.success(fund ? 'Fund saved' : 'Fund made');
      onDone();
    } catch (e) { toast.error('Not saved', { description: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent data-slot="fund-dialog">
        <DialogHeader><DialogTitle>{fund ? fund.name : 'New fund'}</DialogTitle><DialogDescription>Its name becomes a value of the Fund tag.</DialogDescription></DialogHeader>
        <div className="space-y-3">
          <Field label="Name" required><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} data-slot="fund-name" /></Field>
          <Field label="Kind"><select className={sel} value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as Kind })} data-slot="fund-kind">{(Object.keys(kinds) as Kind[]).map((k) => <option key={k} value={k}>{kinds[k]}</option>)}</select></Field>
          <Field label="Purpose"><Input value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })} /></Field>
          {fund && <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> Open (unticked: closed, kept for its history)</label>}
        </div>
        <DialogFooter><Button variant="ghost" onClick={onClose}>Cancel</Button><Button disabled={busy || !f.name.trim()} onClick={() => void save()} data-slot="fund-save">Save</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
