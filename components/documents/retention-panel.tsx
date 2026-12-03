'use client';

// Electronic document retention (migration 151): how long each class of
// attached file is kept, the legal holds, the files past their time and the
// record of those disposed of (lib/server/files/retention.ts).

import { useState } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { useAppStore } from '@/lib/store';
import { usePermission } from '@/lib/store/hooks';

type Cls = 'sales' | 'purchases' | 'banking' | 'payroll' | 'ledger' | 'library' | 'inbox' | 'masters';
interface FileRow { id: string; filename: string; attachedTo: string | null; cls: Cls; documentDate: string | null; keptUntil: string | null; legalHold: boolean; holdReason: string | null }
interface Review {
  policy: { years: Record<Exclude<Cls, 'masters'>, number>; holdAll: { on: boolean; reason: string | null }; legalMinimum: number; country: 'IN' | 'CA' };
  classes: { cls: Cls; label: string; years: number | null; files: number; eligible: number }[];
  eligible: FileRow[]; held: FileRow[]; nextDue: FileRow[];
  disposals: { id: string; filename: string; attachedTo: string | null; cls: string; keptUntil: string; disposedAt: string; by: string | null }[];
}
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');

export function RetentionPanel() {
  const isAdmin = useAppStore((s) => s.session?.role) === 'admin';
  const canEdit = usePermission('accountant', 'edit');
  const data = useApi(() => api.get<Review>('/api/documents/retention'), []);
  const [years, setYears] = useState<Review['policy']['years'] | null>(null);
  const [hold, setHold] = useState<{ on: boolean; reason: string } | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const d = data.data;
  const post = async (b: Record<string, unknown>, ok: string) => {
    setBusy(true);
    try { await api.post('/api/documents/retention', b); toast.success(ok); setPicked(new Set()); data.refetch(); return true; } catch (e) { toast.error('Not done', { description: errorText(e) }); return false; } finally { setBusy(false); }
  };
  if (!d) return null;
  const y = years ?? d.policy.years;
  const h = hold ?? { on: d.policy.holdAll.on, reason: d.policy.holdAll.reason ?? '' };
  const row = (f: FileRow, pick: boolean) => (
    <tr key={f.id} className="border-t" data-slot="retention-file">
      {pick && <td className="px-2 py-1.5"><input type="checkbox" className="accent-primary" checked={picked.has(f.id)} onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(f.id); else n.delete(f.id); setPicked(n); }} aria-label={`Choose ${f.filename}`} /></td>}
      <td className="px-3 py-1.5">{f.filename}<span className="block text-[11px] text-muted-foreground">{f.attachedTo ?? 'Unfiled'}</span></td>
      <td className="px-3 py-1.5 tabular">{f.documentDate ?? '—'}</td>
      <td className="px-3 py-1.5 tabular">{f.keptUntil ?? 'While the record is'}</td>
      <td className="px-3 py-1.5 text-[11.5px]">{f.legalHold ? <Badge variant="outline" className="border-amber-500/50 text-[10px]">Held: {f.holdReason}</Badge> : null}</td>
    </tr>
  );
  return (
    <div className="space-y-4" data-slot="retention-panel">
      <div>
        <h2 className="text-base font-semibold">Retention</h2>
        <p className="max-w-3xl text-[12.5px] text-muted-foreground">
          How long attached files are kept: so many years after the end of the fiscal year of the record they belong to. The law&apos;s minimum is
          {' '}{d.policy.legalMinimum} years {d.policy.country === 'CA' ? 'in Canada (Income Tax Act s.230, Excise Tax Act s.286)' : 'in India (CGST Act s.36, Companies Act s.128)'}; a class can be kept longer.
          The books themselves are never disposed of here, only the scans and copies attached to them. A file under a legal hold stays whatever its date.
        </p>
      </div>
      {d.policy.holdAll.on && <Card className="border-amber-500/50 bg-amber-500/5 p-3 text-[13px]" data-slot="retention-hold-all">Everything is held: {d.policy.holdAll.reason}. Nothing is disposed of until the hold is lifted.</Card>}

      <Card className="overflow-x-auto p-0">
        <table className="w-full text-[12.5px]" data-slot="retention-classes">
          <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground"><tr><th className="px-3 py-2 text-left">Class</th><th className="px-3 py-2 text-right">Years kept</th><th className="px-3 py-2 text-right">Files</th><th className="px-3 py-2 text-right">Past their time</th></tr></thead>
          <tbody>
            {d.classes.map((c) => (
              <tr key={c.cls} className="border-t" data-slot="retention-class" data-cls={c.cls}>
                <td className="px-3 py-1.5">{c.label}</td>
                <td className="px-3 py-1.5 text-right">{c.cls === 'masters' ? 'While the record is'
                  : isAdmin ? <Input type="number" className="ml-auto h-8 w-20 text-right" min={c.cls === 'inbox' ? 1 : d.policy.legalMinimum} value={y[c.cls as Exclude<Cls, 'masters'>]}
                    onChange={(e) => setYears({ ...y, [c.cls]: Number(e.target.value) })} aria-label={`${c.label} years`} />
                    : c.years}</td>
                <td className="px-3 py-1.5 text-right tabular">{c.files}</td>
                <td className="px-3 py-1.5 text-right tabular">{c.eligible}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {isAdmin && (
          <div className="flex flex-wrap items-center gap-3 border-t p-3 text-[13px]">
            <label className="flex items-center gap-2"><input type="checkbox" className="accent-primary" checked={h.on} onChange={(e) => setHold({ ...h, on: e.target.checked })} data-slot="retention-hold-all-on" />Hold everything</label>
            {h.on && <Input className="h-8 w-80" placeholder="Why: the CRA audit of 2024, a dispute with…" value={h.reason} onChange={(e) => setHold({ ...h, reason: e.target.value })} aria-label="Why everything is held" />}
            <Button size="sm" className="ml-auto" disabled={busy} onClick={() => void post({ action: 'policy', years: y, holdAll: h }, 'Retention policy saved').then((ok) => ok && (setYears(null), setHold(null)))} data-slot="retention-save">Save policy</Button>
          </div>
        )}
      </Card>

      <Card className="space-y-2 p-0">
        <div className="flex flex-wrap items-center gap-2 p-3">
          <p className="text-sm font-semibold">Past their time ({d.eligible.length})</p>
          {canEdit && picked.size > 0 && (
            <span className="ml-auto flex gap-2">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => { const reason = window.prompt('Why are they held?'); if (reason?.trim()) void post({ action: 'hold', fileIds: [...picked], reason: reason.trim() }, 'Held'); }}>Hold</Button>
              {isAdmin && <Button size="sm" variant="destructive" disabled={busy} data-slot="retention-dispose"
                onClick={() => window.confirm(`Dispose of ${picked.size} file(s)? Their contents are removed for good; a record of each stays.`) && void post({ action: 'dispose', fileIds: [...picked] }, 'Disposed of')}>Dispose of</Button>}
            </span>
          )}
        </div>
        <table className="w-full text-[12.5px]">
          <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground"><tr><th className="w-6" /><th className="px-3 py-2 text-left">File</th><th className="px-3 py-2 text-left">Record dated</th><th className="px-3 py-2 text-left">Kept until</th><th /></tr></thead>
          <tbody>
            {d.eligible.map((f) => row(f, true))}
            {!d.eligible.length && <tr><td colSpan={5} className="px-3 py-4 text-center text-muted-foreground">Nothing is past its time.</td></tr>}
          </tbody>
        </table>
      </Card>

      {d.held.length > 0 && (
        <Card className="p-0">
          <p className="p-3 text-sm font-semibold">Under a legal hold ({d.held.length})</p>
          <table className="w-full text-[12.5px]"><tbody>
            {d.held.map((f) => (
              <tr key={f.id} className="border-t"><td className="px-3 py-1.5">{f.filename}<span className="block text-[11px] text-muted-foreground">{f.attachedTo}</span></td><td className="px-3 py-1.5 text-[12px]">{f.holdReason}</td>
                <td className="px-3 py-1.5 text-right">{canEdit && <Button size="xs" variant="ghost" disabled={busy} onClick={() => void post({ action: 'release', fileIds: [f.id] }, 'Hold lifted')}>Lift hold</Button>}</td></tr>
            ))}
          </tbody></table>
        </Card>
      )}

      {d.nextDue.length > 0 && (
        <Card className="p-0">
          <p className="p-3 text-sm font-semibold">Next to come due</p>
          <table className="w-full text-[12.5px]"><tbody>{d.nextDue.map((f) => row(f, false))}</tbody></table>
        </Card>
      )}

      {d.disposals.length > 0 && (
        <Card className="p-0" data-slot="retention-disposals">
          <p className="p-3 text-sm font-semibold">Disposed of</p>
          <table className="w-full text-[12.5px]"><tbody>
            {d.disposals.map((x) => <tr key={x.id} className="border-t"><td className="px-3 py-1.5">{x.filename}<span className="block text-[11px] text-muted-foreground">{x.attachedTo}</span></td><td className="px-3 py-1.5">kept until {x.keptUntil}</td><td className="px-3 py-1.5 text-muted-foreground">{new Date(x.disposedAt).toLocaleDateString()} by {x.by ?? '—'}</td></tr>)}
          </tbody></table>
        </Card>
      )}
    </div>
  );
}
