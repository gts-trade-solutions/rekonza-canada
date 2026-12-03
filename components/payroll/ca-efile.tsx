'use client';

// The government's XML files from the Canadian payroll and year-end returns
// (lib/server/payroll/canada-efile.ts): a button that makes the file, saves it
// and lists what would stop it being accepted, and the settings they share
// (who the CRA and Service Canada call, the program accounts, T4 box 45).

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, FileCode2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';

interface EfileResult { fileName: string; mime: string; text: string; problems: string[]; count: number }
type Kind = 't4' | 't5018' | 'nr4' | 'roe';

const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong.');

function save(f: EfileResult) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([f.text], { type: f.mime }));
  a.download = f.fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Makes one XML file and downloads it; what the government would refuse is listed under the button. */
export function EfileButton({ kind, year, employeeIds, issue, label, endpoint = '/api/payroll/canada', disabled }: {
  kind: Kind; year?: number; employeeIds?: number[]; issue?: 'D' | 'S'; label: string; endpoint?: string; disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<string[] | null>(null);
  const make = async () => {
    setBusy(true);
    try {
      const f = await api.post<EfileResult>(endpoint, { action: 'efile', kind, ...(year ? { year } : {}), ...(employeeIds ? { employeeIds } : {}), ...(issue ? { issue } : {}) });
      save(f);
      setProblems(f.problems);
      if (f.problems.length) toast.warning(`${f.fileName} saved, with ${f.problems.length} thing${f.problems.length === 1 ? '' : 's'} to fix before filing`);
      else toast.success(`${f.fileName} saved: ${f.count} ${kind === 'roe' ? 'record' : 'slip'}${f.count === 1 ? '' : 's'}`);
    } catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <span className="inline-flex flex-col gap-1">
      <Button variant="outline" size="sm" onClick={() => void make()} disabled={busy || disabled} data-slot={`efile-${kind}`}>
        <FileCode2 className="mr-1 size-3.5" />{busy ? 'Making…' : label}
      </Button>
      {problems && problems.length > 0 && (
        <span className="max-w-xl rounded bg-amber-500/10 px-3 py-2 text-[12px] text-amber-800 dark:text-amber-300" data-slot={`efile-${kind}-problems`}>
          <span className="mb-1 flex items-center gap-1 font-medium"><AlertTriangle className="size-3.5" />Fix before filing:</span>
          {problems.map((p) => <span key={p} className="block">· {p}</span>)}
        </span>
      )}
      {problems && problems.length === 0 && <span className="text-[11px] text-emerald-700" data-slot={`efile-${kind}-ok`}>Nothing missing: ready to upload.</span>}
    </span>
  );
}

interface Settings {
  contactName: string; phone: string; extension: string; email: string; language: 'E' | 'F'; dentalCode: 1 | 2 | 3 | 4 | 5;
  payrollAccount: string | null; constructionAccount: string | null;
  defaults: { payrollAccount: string | null; constructionAccount: string | null };
}

const DENTAL = [
  [1, 'Not eligible for any dental coverage'], [2, 'Payee only'], [3, 'Payee, spouse and dependants'], [4, 'Payee and spouse'], [5, 'Payee and dependants'],
] as const;

/** Who the files name as contact, the program accounts they are filed under, and T4 box 45. */
export function EfileSettings() {
  const data = useApi(() => api.get<Settings>('/api/payroll/canada', { view: 'efile-settings' }), []);
  const [f, setF] = useState<Settings | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (data.data) setF(data.data); }, [data.data]);
  if (!f) return null;
  const set = (patch: Partial<Settings>) => setF({ ...f, ...patch });
  const saveIt = async () => {
    setBusy(true);
    try {
      const { defaults: _d, ...settings } = f;
      await api.post('/api/payroll/canada', { action: 'efile-settings', settings });
      toast.success('E-file settings saved');
      data.refetch();
      setOpen(false);
    } catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };
  const field = (label: string, el: React.ReactNode, hint?: string) => (
    <label className="space-y-1 text-[13px]"><span className="text-muted-foreground">{label}</span>{el}{hint && <span className="block text-[11px] text-muted-foreground">{hint}</span>}</label>
  );
  return (
    <Card className="p-3 text-[13px]" data-slot="efile-settings">
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-medium">E-file settings</span>
        <span className="text-muted-foreground">
          Contact {f.contactName || <span className="text-destructive">not set</span>}{f.phone ? ` · ${f.phone}` : ''} · payroll account {f.payrollAccount ?? f.defaults.payrollAccount ?? '—'}
        </span>
        <Button variant="ghost" size="sm" onClick={() => setOpen(!open)} data-slot="efile-settings-toggle">{open ? 'Close' : 'Change'}</Button>
      </div>
      {open && (
        <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {field('Contact name', <Input value={f.contactName} onChange={(e) => set({ contactName: e.target.value })} data-slot="efile-contact" />)}
          {field('Phone', <Input value={f.phone} placeholder="416-555-0100" onChange={(e) => set({ phone: e.target.value })} data-slot="efile-phone" />)}
          {field('Extension', <Input value={f.extension} onChange={(e) => set({ extension: e.target.value })} />)}
          {field('Email', <Input value={f.email} onChange={(e) => set({ email: e.target.value })} data-slot="efile-email" />)}
          {field('Payroll account (RP)', <Input className="font-mono" value={f.payrollAccount ?? ''} placeholder={f.defaults.payrollAccount ?? '123456789RP0001'} onChange={(e) => set({ payrollAccount: e.target.value.toUpperCase() || null })} />, 'T4 and ROE files')}
          {field('T5018 account (RZ)', <Input className="font-mono" value={f.constructionAccount ?? ''} placeholder={f.defaults.constructionAccount ?? '123456789RZ0001'} onChange={(e) => set({ constructionAccount: e.target.value.toUpperCase() || null })} />)}
          {field('Language of the files', <select className="h-9 w-full rounded-md border bg-background px-2" value={f.language} onChange={(e) => set({ language: e.target.value as 'E' | 'F' })}><option value="E">English</option><option value="F">French</option></select>)}
          {field('Dental benefits (T4 box 45)', <select className="h-9 w-full rounded-md border bg-background px-2" value={f.dentalCode} onChange={(e) => set({ dentalCode: Number(e.target.value) as Settings['dentalCode'] })} data-slot="efile-dental">{DENTAL.map(([c, l]) => <option key={c} value={c}>{c} · {l}</option>)}</select>)}
          <div className="col-span-full"><Button size="sm" onClick={() => void saveIt()} disabled={busy} data-slot="efile-settings-save">{busy ? 'Saving…' : 'Save'}</Button></div>
        </div>
      )}
    </Card>
  );
}
