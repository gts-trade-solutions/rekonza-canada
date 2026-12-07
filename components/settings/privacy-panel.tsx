'use client';

// Personal data under the Digital Personal Data Protection Act, 2023: who
// answers for it, how long records are kept, requests from the people in the
// books and what was done about each, and any breach and who was told.

import { useState } from 'react';
import { AlertTriangle, Download, Eraser, Lock, LockOpen, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { AsyncPage, LoadingRows } from '@/components/shared/async-state';
import { Field } from '@/components/shared/form-bits';
import { ContactPicker } from '@/components/forms/quick-create';
import { downloadJson } from '@/components/shared/report-shell';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { cn } from '@/lib/utils';
import { usePermission } from '@/lib/store/hooks';
import { RowActions, useConfirmDelete } from '@/components/shared/row-actions';

type Kind = 'access' | 'correction' | 'erasure' | 'grievance' | 'consent_withdrawal';
interface Request {
  id: string; subjectType: 'contact' | 'employee' | 'user' | 'other'; subjectId: string | null; subjectName: string; kind: Kind;
  details: string | null; receivedOn: string; dueOn: string; status: 'open' | 'done' | 'refused'; response: string | null; handledBy: string | null; overdue: boolean;
  /** PIPEDA's one extension (migration 147). */
  firstDueOn?: string; extendedTo?: string | null; extensionReason?: string | null;
}
interface Breach {
  id: string; discoveredAt: string; description: string; dataAffected: string | null; peopleAffected: number | null; measures?: string | null;
  boardInformedAt: string | null; boardReportAt: string | null; peopleInformedAt: string | null; reportDueBy: string;
  realRisk?: boolean | null; riskAssessment?: string | null; commissionerReportedAt?: string | null; orgsNotifiedAt?: string | null; orgsNotified?: string | null; keepUntil?: string | null;
}
interface Privacy {
  law?: 'dpdp' | 'pipeda'; extensionDays?: number;
  settings: { grievanceOfficer: { name: string; email: string; phone: string }; retentionYears: number; responseDays: number; sealContacts?: boolean };
  requests: Request[]; breaches: Breach[]; encryptionAtRest: boolean;
}

const KIND: Record<Kind, string> = {
  access: 'See their data', correction: 'Correct it', erasure: 'Erase it', grievance: 'Grievance', consent_withdrawal: 'Withdraw consent',
};
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
// The company's own date style: India's for a DPDP book, Canada's for a PIPEDA one.
let LOCALE = 'en-IN';
const dmy = (d: string) => new Date(d.length === 10 ? `${d}T00:00:00` : d).toLocaleDateString(LOCALE);
const today = () => new Date().toISOString().slice(0, 10);
const downloadText = (name: string, text: string) => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
};

/**
 * Employees on the books with no standing consent to salary processing. Shown
 * only to those who see payroll, and only under the DPDP Act: a Canadian
 * company's payroll keeps no consent records of this kind.
 */
function EmployeeConsentGap({ show }: { show: boolean }) {
  const canSee = usePermission('payroll', 'view') && show;
  const gap = useApi(
    () => (canSee ? api.get<{ missing: { id: string; code: string; name: string }[] }>('/api/payroll/consents') : Promise.resolve({ missing: [] })),
    [canSee],
  );
  const missing = gap.data?.missing ?? [];
  if (!canSee || !missing.length) return null;
  return (
    <Card className="flex items-start gap-3 border-amber-500/40 bg-amber-500/5 p-4">
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" />
      <div className="text-xs leading-relaxed text-muted-foreground">
        <p className="text-sm font-medium text-foreground">{missing.length} employee{missing.length === 1 ? ' has' : 's have'} no consent recorded for salary processing</p>
        {missing.slice(0, 8).map((m) => `${m.code} ${m.name}`).join(' · ')}{missing.length > 8 ? ` and ${missing.length - 8} more` : ''}.
        Record it under Payroll → Employees, on each person&apos;s Privacy tab.
      </div>
    </Card>
  );
}

export function PrivacyPanel({ canEdit }: { canEdit: boolean }) {
  const state = useApi(() => api.get<Privacy>('/api/privacy'), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [req, setReq] = useState({ subjectType: 'contact' as Request['subjectType'], party: 'customer' as 'customer' | 'vendor', contactId: '', subjectName: '', kind: 'access' as Kind, details: '', receivedOn: today() });
  const [breach, setBreach] = useState({ discoveredAt: new Date().toISOString().slice(0, 16), description: '', dataAffected: '', peopleAffected: '' });
  const [closing, setClosing] = useState<{ id: string; status: 'done' | 'refused'; response: string } | null>(null);
  // What is being corrected, in place.
  const [editReq, setEditReq] = useState<{ id: string; subjectName: string; kind: Kind; details: string; receivedOn: string; contact: boolean } | null>(null);
  const [editBreach, setEditBreach] = useState<{ id: string; discoveredAt: string; description: string; dataAffected: string; peopleAffected: string; measures: string } | null>(null);
  const del = useConfirmDelete();
  const local = (iso: string) => { const d = new Date(iso); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
  // PIPEDA (a Canadian company): one extension of a request, and a breach's assessment.
  const [extending, setExtending] = useState<{ id: string; days: string; reason: string } | null>(null);
  const [assessing, setAssessing] = useState<{ id: string; realRisk: boolean; assessment: string } | null>(null);
  const pipeda = state.data?.law === 'pipeda';
  LOCALE = pipeda ? 'en-CA' : 'en-IN';

  const post = async <T,>(key: string, payload: Record<string, unknown>, done?: string): Promise<T | null> => {
    setBusy(key);
    try {
      const r = await api.post<T>('/api/privacy', payload);
      if (done) toast.success(done);
      await state.refetch();
      return r;
    } catch (e) {
      toast.error('Not done', { description: errorText(e) });
      return null;
    } finally {
      setBusy(null);
    }
  };

  return (
    <AsyncPage state={state} loading={<LoadingRows rows={6} />}>
      {(d) => (
        <div className="space-y-4">
          {del.dialog}
          <Card className={cn('flex items-start gap-3 p-4', d.encryptionAtRest ? 'border-emerald-500/40 bg-emerald-500/5' : 'border-amber-500/40 bg-amber-500/5')}>
            {d.encryptionAtRest ? <Lock className="mt-0.5 size-4 shrink-0 text-emerald-600" /> : <LockOpen className="mt-0.5 size-4 shrink-0 text-amber-600" />}
            <div className="text-xs leading-relaxed text-muted-foreground">
              <p className="text-sm font-medium text-foreground">Encryption at rest is {d.encryptionAtRest ? 'on' : 'off'}</p>
              {d.encryptionAtRest
                ? 'Bank account numbers of parties and employees, employee PAN and Aadhaar numbers, and two-step sign-in secrets, are stored sealed with AES-256-GCM.'
                : <>Set FIELD_ENCRYPTION_KEY on the server (32 random bytes, as hex) and run <span className="font-mono">npm run fields:seal</span> to seal bank account numbers, employee PAN and Aadhaar numbers, and two-step secrets already stored. Keep the key safe: without it sealed values cannot be read.</>}
            </div>
          </Card>

          <EmployeeConsentGap show={!pipeda} />

          <Card className="space-y-3 p-5">
            <div>
              <h3 className="text-sm font-semibold">Who answers for personal data</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                {pipeda
                  ? 'PIPEDA makes a named person accountable for the personal data the business holds, and to answer questions and complaints about it. Records are kept six years from the end of the last tax year they relate to, as the CRA asks.'
                  : 'The contact the DPDP Act asks a business to publish for questions and grievances about personal data, and how long its records are kept.'}
              </p>
            </div>
            <div className="grid gap-3 sm:grid-cols-5" data-slot="privacy-officer" data-law={d.law ?? 'dpdp'}>
              {(['name', 'email', 'phone'] as const).map((k) => (
                <Field key={k} label={k === 'name' ? (pipeda ? 'Privacy officer' : 'Grievance officer') : k === 'email' ? 'Email' : 'Phone'}>
                  <Input defaultValue={d.settings.grievanceOfficer[k]} disabled={!canEdit}
                    onBlur={(e) => e.target.value !== d.settings.grievanceOfficer[k] &&
                      void post('gro', { action: 'settings', grievanceOfficer: { ...d.settings.grievanceOfficer, [k]: e.target.value } }, 'Saved')} />
                </Field>
              ))}
              <Field label="Keep records (years)" hint="After the year of the last document">
                <Input type="number" min={6} max={20} defaultValue={d.settings.retentionYears} disabled={!canEdit}
                  onBlur={(e) => Number(e.target.value) !== d.settings.retentionYears && void post('ret', { action: 'settings', retentionYears: Number(e.target.value) }, 'Saved')} />
              </Field>
              <Field label="Answer within (days)" hint={pipeda ? 'At most 30 (PIPEDA s.8(3))' : 'At most 90 for a grievance'}>
                <Input type="number" min={1} max={pipeda ? 30 : 90} defaultValue={d.settings.responseDays} disabled={!canEdit}
                  onBlur={(e) => Number(e.target.value) !== d.settings.responseDays && void post('days', { action: 'settings', responseDays: Number(e.target.value) }, 'Saved')} />
              </Field>
            </div>
          </Card>

          {/* Customers' and vendors' details sealed at rest (migration 167). */}
          <Card className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between" data-slot="privacy-seal-contacts">
            <div className="max-w-2xl">
              <h3 className="text-sm font-semibold">Seal customers&apos; and vendors&apos; personal details</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                Email, phone numbers and addresses of customers, vendors and their contact persons are stored encrypted (AES-256-GCM, like bank account numbers) and opened only when read.
                Turning it on seals what is already on file. A sealed email is found by typing it in full; a part of one no longer matches.
                {!d.encryptionAtRest && ' FIELD_ENCRYPTION_KEY is not set on this server, so this cannot be turned on yet.'}
              </p>
            </div>
            <Switch checked={!!d.settings.sealContacts} disabled={!canEdit || !d.encryptionAtRest || busy === 'seal'} data-slot="privacy-seal-switch"
              onCheckedChange={(v) => void post('seal', { action: 'settings', sealContacts: v }, v ? 'Personal details are sealed at rest' : 'Sealing turned off for new records')} />
          </Card>

          <Card className="space-y-3 p-5">
            <div>
              <h3 className="text-sm font-semibold">Requests about personal data</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                To see their data, correct it, erase it, withdraw consent, or complain. Erasing keeps what the tax laws require:
                a party with documents inside the retention period has only email, phone, bank details and notes cleared.
                {pipeda && ` Under PIPEDA a request is answered within 30 days; it can be extended once, by up to ${d.extensionDays ?? 30} more, if the person is told why, and of their right to complain to the Privacy Commissioner, before the first 30 are up.`}
              </p>
            </div>
            {canEdit && (
              <div className="grid gap-2 rounded-md border bg-muted/20 p-3 sm:grid-cols-6 sm:items-end">
                <Field label="Who">
                  <div>
                    <select value={req.subjectType === 'contact' ? req.party : req.subjectType}
                      onChange={(e) => { const v = e.target.value; setReq({ ...req, ...(v === 'customer' || v === 'vendor' ? { subjectType: 'contact', party: v } : { subjectType: v as Request['subjectType'] }), contactId: '' }); }}
                      className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
                      <option value="customer">A customer</option><option value="vendor">A supplier</option>
                      <option value="employee">An employee</option><option value="user">A user</option><option value="other">Someone else</option>
                    </select>
                  </div>
                </Field>
                <div className="sm:col-span-2">
                  {req.subjectType === 'contact' ? (
                    <Field label="Party"><ContactPicker kind={req.party} value={req.contactId} onChange={(id) => setReq({ ...req, contactId: id })} canCreate={false} /></Field>
                  ) : (
                    <Field label="Name"><Input value={req.subjectName} onChange={(e) => setReq({ ...req, subjectName: e.target.value })} /></Field>
                  )}
                </div>
                <Field label="Asks to">
                  <div>
                    <select value={req.kind} onChange={(e) => setReq({ ...req, kind: e.target.value as Kind })} className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
                      {(Object.keys(KIND) as Kind[]).map((k) => <option key={k} value={k}>{KIND[k]}</option>)}
                    </select>
                  </div>
                </Field>
                <Field label="Received"><Input type="date" value={req.receivedOn} onChange={(e) => setReq({ ...req, receivedOn: e.target.value })} /></Field>
                <Button size="sm" className="gap-1.5" disabled={busy === 'req' || (req.subjectType === 'contact' ? !req.contactId : !req.subjectName.trim())}
                  onClick={() => void post('req', {
                    action: 'log-request', subjectType: req.subjectType, subjectId: req.contactId || null, kind: req.kind, receivedOn: req.receivedOn,
                    subjectName: req.subjectType === 'contact' ? `${req.party === 'customer' ? 'Customer' : 'Supplier'} #${req.contactId}` : req.subjectName,
                  }, 'Request logged').then((r) => r && setReq({ ...req, contactId: '', subjectName: '' }))}>
                  <Plus className="size-3.5" /> Log
                </Button>
              </div>
            )}
            {d.requests.length === 0 ? (
              <p className="py-3 text-center text-sm text-muted-foreground">No requests yet.</p>
            ) : (
              <ul className="divide-y rounded-md border text-sm">
                {d.requests.map((r) => (
                  <li key={r.id} className="space-y-1.5 px-3 py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline" className="text-[10px]">{KIND[r.kind]}</Badge>
                      <span className="font-medium">{r.subjectName}</span>
                      <span className="text-xs text-muted-foreground">received {dmy(r.receivedOn)}</span>
                      {r.status === 'open'
                        ? <Badge variant="outline" className={cn('text-[10px]', r.overdue && 'border-destructive/40 text-destructive')}>{r.overdue ? 'Overdue' : 'Due'} {dmy(r.dueOn)}</Badge>
                        : <Badge variant="secondary" className="text-[10px] capitalize">{r.status}{r.handledBy ? ` by ${r.handledBy}` : ''}</Badge>}
                      {canEdit && r.subjectType === 'contact' && r.subjectId && (
                        <span className="ml-auto flex gap-1">
                          <Button size="xs" variant="outline" className="gap-1" disabled={busy === r.id}
                            onClick={() => void post<unknown>(r.id, { action: 'contact-data', contactId: r.subjectId }).then((data) => data && downloadJson(`personal-data-${r.subjectId}.json`, data))}>
                            <Download className="size-3" /> Their data
                          </Button>
                          {r.kind === 'erasure' && r.status === 'open' && (
                            <Button size="xs" variant="outline" className="gap-1" disabled={busy === r.id}
                              onClick={() => window.confirm('Erase this party\'s personal details as far as the tax laws allow? This cannot be undone.') &&
                                void post<{ full: boolean; keptUntil: string | null }>(r.id, { action: 'erase-contact', contactId: r.subjectId }).then((x) => x && toast.success(
                                  x.full ? 'Erased' : 'Contact details erased',
                                  { description: x.full ? 'Documents stay under an anonymous name.' : `Name and address stay with the documents until ${dmy(x.keptUntil!)}.` },
                                ))}>
                              <Eraser className="size-3" /> Erase
                            </Button>
                          )}
                        </span>
                      )}
                      {r.extendedTo && <Badge variant="outline" className="text-[10px]" data-slot="privacy-extended">Extended from {dmy(r.firstDueOn ?? r.dueOn)}</Badge>}
                      {canEdit && pipeda && r.status === 'open' && !r.extendedTo && !r.overdue && (
                        <Button size="xs" variant="ghost" className={r.subjectType === 'contact' ? '' : 'ml-auto'} data-slot="privacy-extend" onClick={() => setExtending({ id: r.id, days: '30', reason: '' })}>Extend</Button>
                      )}
                      {canEdit && r.status === 'open' && (
                        <Button size="xs" variant="ghost" className={r.subjectType === 'contact' || (pipeda && !r.extendedTo && !r.overdue) ? '' : 'ml-auto'} onClick={() => setClosing({ id: r.id, status: 'done', response: '' })}>Close</Button>
                      )}
                      {/* A closed request is the record of the answer the person was owed: it stays as it is. */}
                      {canEdit && r.status === 'open' && (
                        <RowActions
                          onEdit={() => setEditReq({ id: r.id, subjectName: r.subjectName, kind: r.kind, details: r.details ?? '', receivedOn: r.receivedOn, contact: r.subjectType === 'contact' })}
                          onDelete={() => del.ask({
                            title: `Delete the request from ${r.subjectName}?`,
                            description: 'Only a request still open, logged in error, can be deleted. A closed one stays: it is the record of what was done or why it was refused.',
                            reason: false, run: () => api.post('/api/privacy', { action: 'delete-request', id: r.id }),
                            done: 'Request deleted', onDone: () => void state.refetch(),
                          })} />
                      )}
                    </div>
                    {editReq?.id === r.id && (
                      <div className="flex flex-wrap items-end gap-2 rounded-md border bg-muted/20 p-2" data-slot="privacy-request-edit">
                        {!editReq.contact && <Input value={editReq.subjectName} onChange={(e) => setEditReq({ ...editReq, subjectName: e.target.value })} className="h-8 w-48 text-xs" aria-label="Name" />}
                        <select value={editReq.kind} onChange={(e) => setEditReq({ ...editReq, kind: e.target.value as Kind })} className="h-8 rounded-md border border-input bg-background px-2 text-xs">
                          {(Object.keys(KIND) as Kind[]).map((k) => <option key={k} value={k}>{KIND[k]}</option>)}
                        </select>
                        <Input type="date" value={editReq.receivedOn} onChange={(e) => setEditReq({ ...editReq, receivedOn: e.target.value })} className="h-8 w-40 text-xs" aria-label="Received" />
                        <Input value={editReq.details} onChange={(e) => setEditReq({ ...editReq, details: e.target.value })} placeholder="Details" className="h-8 min-w-48 flex-1 text-xs" />
                        <Button size="xs" disabled={busy === r.id || !editReq.subjectName.trim()}
                          onClick={() => void post(r.id, { action: 'update-request', id: r.id, subjectName: editReq.subjectName, kind: editReq.kind, details: editReq.details || null, receivedOn: editReq.receivedOn }, 'Request saved').then((x) => x && setEditReq(null))}>Save</Button>
                        <Button size="xs" variant="ghost" onClick={() => setEditReq(null)}>Cancel</Button>
                      </div>
                    )}
                    {r.extensionReason && <p className="text-xs text-muted-foreground">Extended: {r.extensionReason}</p>}
                    {extending?.id === r.id && (
                      <div className="flex flex-wrap items-end gap-2 rounded-md border bg-muted/20 p-2" data-slot="privacy-extend-form">
                        <Input type="number" min={1} max={d.extensionDays ?? 30} value={extending.days} onChange={(e) => setExtending({ ...extending, days: e.target.value })} className="h-8 w-20 text-xs" aria-label="Days" />
                        <Input value={extending.reason} onChange={(e) => setExtending({ ...extending, reason: e.target.value })} placeholder="Why: consultations needed, another format, or answering in time would disrupt the business" className="h-8 min-w-64 flex-1 text-xs" aria-label="Reason" />
                        <Button size="xs" disabled={!extending.reason.trim() || busy === r.id}
                          onClick={() => void post(r.id, { action: 'extend-request', id: r.id, days: Number(extending.days), reason: extending.reason }, 'Extended: tell the person the new date, the reason and their right to complain to the Commissioner').then((x) => x && setExtending(null))}>Extend</Button>
                        <Button size="xs" variant="ghost" onClick={() => setExtending(null)}>Cancel</Button>
                      </div>
                    )}
                    {r.response && <p className="text-xs text-muted-foreground">{r.response}</p>}
                    {closing?.id === r.id && (
                      <div className="flex flex-wrap items-end gap-2">
                        <select value={closing.status} onChange={(e) => setClosing({ ...closing, status: e.target.value as 'done' | 'refused' })} className="h-8 rounded-md border border-input bg-background px-2 text-xs">
                          <option value="done">Done</option><option value="refused">Refused</option>
                        </select>
                        <Input value={closing.response} onChange={(e) => setClosing({ ...closing, response: e.target.value })} placeholder="What was done, or why not" className="h-8 min-w-64 flex-1 text-xs" />
                        <Button size="xs" disabled={!closing.response.trim() || busy === r.id}
                          onClick={() => void post(r.id, { action: 'close-request', ...closing }, 'Request closed').then((x) => x && setClosing(null))}>Save</Button>
                        <Button size="xs" variant="ghost" onClick={() => setClosing(null)}>Cancel</Button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card className="space-y-3 p-5">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" />
              <div>
                <h3 className="text-sm font-semibold">{pipeda ? 'Breaches of security safeguards' : 'Personal data breaches'}</h3>
                <p className="mt-1 text-xs text-muted-foreground">
                  {pipeda
                    ? 'Assess each breach for a real risk of significant harm, weighing how sensitive the data is and how likely it is to be misused. With a real risk, report it to the Privacy Commissioner and tell the people affected as soon as feasible, and tell any organization that can reduce the harm. Every breach stays on record for 24 months, whatever the assessment (PIPEDA s.10.1; Breach of Security Safeguards Regulations).'
                    : 'A breach is to be told to the Data Protection Board and to each person affected, with a detailed report to the Board within 72 hours of it becoming known (DPDP Rules, 2025).'}
                </p>
              </div>
            </div>
            {canEdit && (
              <div className="grid gap-2 rounded-md border bg-muted/20 p-3 sm:grid-cols-[180px_1fr_1fr_100px_auto] sm:items-end">
                <Field label="Found"><Input type="datetime-local" value={breach.discoveredAt} onChange={(e) => setBreach({ ...breach, discoveredAt: e.target.value })} /></Field>
                <Field label="What happened"><Input value={breach.description} onChange={(e) => setBreach({ ...breach, description: e.target.value })} /></Field>
                <Field label="Data affected"><Input value={breach.dataAffected} onChange={(e) => setBreach({ ...breach, dataAffected: e.target.value })} placeholder="e.g. customer phone numbers" /></Field>
                <Field label="People"><Input type="number" min={0} value={breach.peopleAffected} onChange={(e) => setBreach({ ...breach, peopleAffected: e.target.value })} /></Field>
                <Button size="sm" disabled={busy === 'breach' || !breach.description.trim()}
                  onClick={() => void post('breach', {
                    action: 'log-breach', discoveredAt: new Date(breach.discoveredAt).toISOString(), description: breach.description,
                    dataAffected: breach.dataAffected || null, peopleAffected: breach.peopleAffected ? Number(breach.peopleAffected) : null,
                  }, 'Breach logged').then((x) => x && setBreach({ ...breach, description: '', dataAffected: '', peopleAffected: '' }))}>
                  Log
                </Button>
              </div>
            )}
            {d.breaches.length === 0 ? (
              <p className="py-3 text-center text-sm text-muted-foreground">None recorded.</p>
            ) : (
              <ul className="divide-y rounded-md border text-sm">
                {d.breaches.map((b) => (
                  <li key={b.id} className="flex flex-wrap items-center gap-2 px-3 py-2" data-slot="privacy-breach">
                    <span className="text-xs text-muted-foreground">{new Date(b.discoveredAt).toLocaleString(LOCALE)}</span>
                    <span className="font-medium">{b.description}</span>
                    {b.peopleAffected !== null && <span className="text-xs text-muted-foreground">{b.peopleAffected} people</span>}
                    {pipeda && (b.realRisk === null || b.realRisk === undefined
                      ? <Badge variant="outline" className="border-amber-500/50 text-[10px]" data-slot="breach-risk">Not assessed</Badge>
                      : <Badge variant="outline" className={cn('text-[10px]', b.realRisk ? 'border-destructive/40 text-destructive' : 'border-emerald-500/40')} data-slot="breach-risk">{b.realRisk ? 'Real risk of significant harm' : 'No real risk of significant harm'}</Badge>)}
                    <span className="ml-auto flex flex-wrap gap-1">
                      {pipeda && canEdit && !b.commissionerReportedAt && (
                        <Button size="xs" variant="outline" data-slot="breach-assess" onClick={() => setAssessing({ id: b.id, realRisk: b.realRisk ?? true, assessment: b.riskAssessment ?? '' })}>{b.realRisk === null || b.realRisk === undefined ? 'Assess' : 'Reassess'}</Button>
                      )}
                      {(pipeda
                        ? ([['commissioner_reported', 'Commissioner told', b.commissionerReportedAt ?? null], ['people_informed', 'People told', b.peopleInformedAt], ['orgs_notified', 'Organizations told', b.orgsNotifiedAt ?? null]] as const)
                        : ([['board_informed', 'Board told', b.boardInformedAt], ['board_report', 'Report sent', b.boardReportAt], ['people_informed', 'People told', b.peopleInformedAt]] as const)
                      ).map(([step, label, at]) => (
                        at ? <Badge key={step} variant="outline" className="border-emerald-500/40 text-[10px]">{label} {new Date(at).toLocaleDateString(LOCALE)}{step === 'orgs_notified' && b.orgsNotified ? ` (${b.orgsNotified})` : ''}</Badge>
                          : canEdit && <Button key={step} size="xs" variant="outline" disabled={busy === b.id} data-slot={`breach-${step}`} onClick={() => {
                            if (step === 'orgs_notified') {
                              const orgs = window.prompt('Which organizations were told? (the police, a bank, a credit bureau…)');
                              if (orgs?.trim()) void post(b.id, { action: 'mark-breach', id: b.id, step, orgs: orgs.trim() }, label);
                            } else void post(b.id, { action: 'mark-breach', id: b.id, step }, label);
                          }}>{label}?</Button>
                      ))}
                      {pipeda && (
                        <Button size="xs" variant="ghost" className="gap-1" disabled={busy === b.id} data-slot="breach-report-text"
                          onClick={() => void post<{ text: string; fileName: string }>(b.id, { action: 'commissioner-report', id: b.id }).then((r) => r && downloadText(r.fileName, r.text))}>
                          <Download className="size-3" /> Report text
                        </Button>
                      )}
                      {pipeda && b.keepUntil && <Badge variant="outline" className="text-[10px]" data-slot="breach-keep">Kept until {dmy(b.keepUntil)}</Badge>}
                      {!pipeda && !b.boardReportAt && <Badge variant="outline" className={cn('text-[10px]', new Date(b.reportDueBy) < new Date() && 'border-destructive/40 text-destructive')}>Report due {new Date(b.reportDueBy).toLocaleString(LOCALE)}</Badge>}
                      {canEdit && (
                        <RowActions
                          onEdit={() => setEditBreach({ id: b.id, discoveredAt: local(b.discoveredAt), description: b.description, dataAffected: b.dataAffected ?? '', peopleAffected: b.peopleAffected === null ? '' : String(b.peopleAffected), measures: b.measures ?? '' })}
                          onDelete={!b.boardInformedAt && !b.boardReportAt && !b.peopleInformedAt && !b.commissionerReportedAt && !b.orgsNotifiedAt && (() => del.ask({
                            title: 'Delete this breach record?',
                            description: pipeda
                              ? 'Only one logged in error, taken off the same day before it was assessed, can be deleted: PIPEDA keeps a record of every breach for 24 months.'
                              : 'Only one logged in error, before the Board or anyone affected was told, can be deleted. Once they have been, the record stays.',
                            reason: false, run: () => api.post('/api/privacy', { action: 'delete-breach', id: b.id }),
                            done: 'Breach record deleted', onDone: () => void state.refetch(),
                          }))} />
                      )}
                    </span>
                    {editBreach?.id === b.id && (
                      <div className="grid w-full basis-full gap-2 rounded-md border bg-muted/20 p-2 sm:grid-cols-[180px_1fr_1fr_90px_auto] sm:items-end" data-slot="privacy-breach-edit">
                        <Field label="Found"><Input type="datetime-local" value={editBreach.discoveredAt} disabled={!!b.boardInformedAt} onChange={(e) => setEditBreach({ ...editBreach, discoveredAt: e.target.value })} /></Field>
                        <Field label="What happened"><Input value={editBreach.description} onChange={(e) => setEditBreach({ ...editBreach, description: e.target.value })} /></Field>
                        <Field label="Data affected"><Input value={editBreach.dataAffected} onChange={(e) => setEditBreach({ ...editBreach, dataAffected: e.target.value })} /></Field>
                        <Field label="People"><Input type="number" min={0} value={editBreach.peopleAffected} onChange={(e) => setEditBreach({ ...editBreach, peopleAffected: e.target.value })} /></Field>
                        <div className="flex gap-1">
                          <Button size="sm" disabled={busy === b.id || !editBreach.description.trim()}
                            onClick={() => void post(b.id, {
                              action: 'update-breach', id: b.id, discoveredAt: new Date(editBreach.discoveredAt).toISOString(), description: editBreach.description,
                              dataAffected: editBreach.dataAffected || null, peopleAffected: editBreach.peopleAffected ? Number(editBreach.peopleAffected) : null, measures: editBreach.measures || null,
                            }, 'Breach record saved').then((x) => x && setEditBreach(null))}>Save</Button>
                          <Button size="sm" variant="ghost" onClick={() => setEditBreach(null)}>Cancel</Button>
                        </div>
                        {pipeda && (
                          <Field label="Steps taken to reduce the risk of harm" className="sm:col-span-5">
                            <Input value={editBreach.measures} onChange={(e) => setEditBreach({ ...editBreach, measures: e.target.value })} placeholder="e.g. passwords reset, the laptop wiped remotely" />
                          </Field>
                        )}
                      </div>
                    )}
                    {pipeda && b.riskAssessment && assessing?.id !== b.id && <p className="w-full basis-full text-xs text-muted-foreground">Assessment: {b.riskAssessment}</p>}
                    {assessing?.id === b.id && (
                      <div className="flex w-full basis-full flex-wrap items-end gap-2 rounded-md border bg-muted/20 p-2" data-slot="breach-assess-form">
                        <select value={assessing.realRisk ? 'yes' : 'no'} onChange={(e) => setAssessing({ ...assessing, realRisk: e.target.value === 'yes' })} className="h-8 rounded-md border border-input bg-background px-2 text-xs" aria-label="Real risk of significant harm">
                          <option value="yes">A real risk of significant harm</option><option value="no">No real risk of significant harm</option>
                        </select>
                        <Input value={assessing.assessment} onChange={(e) => setAssessing({ ...assessing, assessment: e.target.value })} placeholder="How sensitive the data is, and how likely it is to be misused" className="h-8 min-w-64 flex-1 text-xs" aria-label="Assessment" />
                        <Button size="xs" disabled={!assessing.assessment.trim() || busy === b.id}
                          onClick={() => void post(b.id, { action: 'assess-breach', id: b.id, realRisk: assessing.realRisk, assessment: assessing.assessment }, assessing.realRisk ? 'Assessed: report it to the Commissioner and tell the people affected' : 'Assessed: kept on record for 24 months').then((x) => x && setAssessing(null))}>Save</Button>
                        <Button size="xs" variant="ghost" onClick={() => setAssessing(null)}>Cancel</Button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      )}
    </AsyncPage>
  );
}
