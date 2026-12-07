'use client';

// FINTRAC (migrations 147 and 164): the large cash transaction register — each
// day a payer paid $10,000 or more in cash, when its report is due, the report
// made with FINTRAC's reference — the identities verified (know your client)
// and the large-cash payers still to verify, and the suspicious transactions
// logged, reported or considered and not reported
// (lib/server/services/fintrac.ts).

import { useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { AlertTriangle, Plus } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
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
interface Row {
  contactId: string; contact: string; date: string; amountPaise: Paise; payments: { id: string; number: string; amountPaise: Paise }[]; single: boolean;
  dueBy: string; overdue: boolean; report: { id: string; reportedOn: string; reference: string; notes: string | null; by: string | null; keepUntil: string } | null;
}
interface Kyc {
  id: string; contactId: string; contact: string; method: string; idType: string | null; idLast4: string | null; issuer: string | null; expiresOn: string | null; verifiedOn: string;
  by: string | null; thirdParty: boolean; thirdPartyName: string | null; pep: boolean; relationship: string | null; notes: string | null; expired: boolean;
}
interface Str {
  id: string; contactId: string | null; contact: string | null; paymentNo: string | null; txnDate: string; amountPaise: Paise; description: string; grounds: string;
  status: 'under_review' | 'reported' | 'not_reported'; reportedOn: string | null; reference: string | null; note: string | null; by: string | null; decidedBy: string | null; loggedAt: string; keepUntil: string;
}
interface Register {
  from: string; to: string; settings: { sector: string; reportingEntity: boolean }; sectors: { value: string; label: string }[];
  threshold: Paise; days: number; keepYears: number; rows: Row[];
  hints: { contactId: string; contact: string; from: string; to: string; count: number; amountPaise: Paise; payments: string[] }[];
  summary: { cashReceipts: number; cashPaise: Paise; toReport: number; overdue: number; reported: number };
  kyc: Kyc[]; toVerify: { contactId: string; contact: string }[]; suspicious: Str[];
  kycMethods: { value: string; label: string }[]; idTypes: { value: string; label: string }[];
}

type Tab = 'register' | 'kyc' | 'suspicious';
const today = () => new Date().toISOString().slice(0, 10);
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
const sel = 'h-9 w-full rounded-[var(--radius-button)] border border-input bg-surface px-2 text-[13px]';
const STR_STATUS: Record<Str['status'], string> = { under_review: 'Under review', reported: 'Reported', not_reported: 'Not reported' };

export default function FintracPage() {
  const canEdit = usePermission('accountant', 'edit');
  const [tab, setTab] = useState<Tab>('register');
  const [range, setRange] = useState<{ from?: string; to?: string }>({});
  const data = useApi(() => api.get<Register>('/api/fintrac', range), [range.from, range.to]);
  const [reporting, setReporting] = useState<{ key: string; reportedOn: string; reference: string; notes: string } | null>(null);
  const [kycFor, setKycFor] = useState<{ contactId: string; contact: string } | 'new' | null>(null);
  const [strOpen, setStrOpen] = useState(false);
  const [deciding, setDeciding] = useState<Str | null>(null);
  const [busy, setBusy] = useState(false);
  const d = data.data;
  const post = async (payload: Record<string, unknown>, ok: string) => {
    setBusy(true);
    try { await api.post('/api/fintrac', payload); toast.success(ok); data.refetch(); return true; } catch (e) { toast.error('Not done', { description: errorText(e) }); return false; } finally { setBusy(false); }
  };
  const tabs: { value: Tab; label: string; count?: number }[] = [
    { value: 'register', label: 'Large cash register', count: d?.summary.toReport },
    { value: 'kyc', label: 'Identity (KYC)', count: d?.toVerify.length },
    { value: 'suspicious', label: 'Suspicious transactions', count: d?.suspicious.filter((s) => s.status === 'under_review').length },
  ];
  return (
    <div className="space-y-4" data-slot="fintrac-page">
      <div>
        <h1 className="text-[22px] font-semibold">FINTRAC Cash Reports</h1>
        <p className="max-w-3xl text-[13px] text-muted-foreground">
          A reporting entity reports to FINTRAC each receipt of $10,000 or more in cash, and several from the same payer within 24 hours that add up to it,
          within 15 calendar days; verifies who it received the cash from; and reports a transaction it has reasonable grounds to suspect, with no threshold.
          Reports and records are kept at least five years. The register is worked out from payments received in cash (mode Cash, or into a cash account).
        </p>
      </div>

      {d && (
        <Card className="flex flex-wrap items-end gap-4 p-4 text-[13px]" data-slot="fintrac-settings">
          <label className="space-y-1">
            <span className="block text-[11px] font-medium uppercase tracking-wide text-muted-foreground">This business is</span>
            <select className="h-9 rounded-md border bg-background px-2 text-[13px]" value={d.settings.sector} disabled={!canEdit || busy} data-slot="fintrac-sector"
              onChange={(e) => void post({ action: 'settings', sector: e.target.value }, 'Saved')}>
              {d.sectors.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </label>
          <label className="space-y-1">
            <span className="block text-[11px] font-medium uppercase tracking-wide text-muted-foreground">From</span>
            <Input type="date" className="h-9 w-40" value={range.from ?? d.from} onChange={(e) => setRange({ ...range, from: e.target.value })} />
          </label>
          <label className="space-y-1">
            <span className="block text-[11px] font-medium uppercase tracking-wide text-muted-foreground">To</span>
            <Input type="date" className="h-9 w-40" value={range.to ?? d.to} onChange={(e) => setRange({ ...range, to: e.target.value })} />
          </label>
          <div className="ml-auto grid grid-cols-2 gap-x-6 gap-y-0.5 text-[12.5px]" data-slot="fintrac-summary">
            <span className="text-muted-foreground">Cash received</span><span className="text-right tabular">{d.summary.cashReceipts} · {formatINR(d.summary.cashPaise)}</span>
            <span className="text-muted-foreground">Days to report</span><span className={cn('text-right tabular', d.summary.overdue > 0 && 'text-destructive')}>{d.summary.toReport}{d.summary.overdue ? ` (${d.summary.overdue} late)` : ''}</span>
            <span className="text-muted-foreground">Reported</span><span className="text-right tabular">{d.summary.reported}</span>
          </div>
          {!d.settings.reportingEntity && (
            <p className="basis-full text-[12px] text-muted-foreground" data-slot="fintrac-not-entity">
              Set as not a reporting entity: the register is shown for information. Most businesses that are not in a FINTRAC sector do not file these reports.
            </p>
          )}
        </Card>
      )}

      <div className="flex flex-wrap gap-1 border-b" data-slot="fintrac-tabs">
        {tabs.map((t) => (
          <button key={t.value} type="button" onClick={() => setTab(t.value)} data-slot={`fintrac-tab-${t.value}`}
            className={cn('-mb-px border-b-2 px-3 py-2 text-[13px]', tab === t.value ? 'border-primary font-medium text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground')}>
            {t.label}{t.count ? <span className="ml-1.5 rounded-full bg-amber-500/15 px-1.5 text-[11px] text-amber-700 dark:text-amber-400">{t.count}</span> : null}
          </button>
        ))}
      </div>

      {d && tab === 'register' && (
        <>
          <Card className="overflow-x-auto p-0">
            <table className="w-full text-[12.5px]" data-slot="fintrac-register">
              <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground">
                <tr><th className="px-3 py-2 text-left">Day</th><th className="px-3 py-2 text-left">Payer</th><th className="px-3 py-2 text-left">Receipts</th><th className="px-3 py-2 text-right">Cash</th><th className="px-3 py-2 text-left">Report</th></tr>
              </thead>
              <tbody>
                {d.rows.map((r) => {
                  const key = `${r.contactId}|${r.date}`;
                  const unverified = d.toVerify.some((v) => v.contactId === r.contactId);
                  return (
                    <tr key={key} className="border-t align-top" data-slot="fintrac-row" data-reported={r.report ? '1' : '0'}>
                      <td className="px-3 py-2 whitespace-nowrap">{dayLabel(r.date)}</td>
                      <td className="px-3 py-2">{r.contact}<span className="block text-[11px] text-muted-foreground">{r.single ? 'One receipt of $10,000 or more' : `${r.payments.length} receipts in the day add up to $10,000 or more`}</span>
                        {unverified && <button type="button" className="mt-0.5 text-[11px] text-amber-700 hover:underline dark:text-amber-400" onClick={() => setKycFor({ contactId: r.contactId, contact: r.contact })} data-slot="fintrac-verify-link">Identity not verified: record it</button>}
                      </td>
                      <td className="px-3 py-2 text-[11.5px]">{r.payments.map((p) => `${p.number} ${formatINR(p.amountPaise)}`).join(' · ')}</td>
                      <td className="px-3 py-2 text-right tabular">{formatINR(r.amountPaise)}</td>
                      <td className="px-3 py-2">
                        {r.report ? (
                          <span className="text-[12px]">
                            <Badge variant="outline" className="border-emerald-500/40 text-[10px]">Reported {dayLabel(r.report.reportedOn)}</Badge>{' '}
                            <span className="font-mono">{r.report.reference}</span>
                            <span className="block text-[11px] text-muted-foreground">Kept until {dayLabel(r.report.keepUntil)}{r.report.by ? ` · by ${r.report.by}` : ''}</span>
                          </span>
                        ) : reporting?.key === key ? (
                          <span className="flex flex-wrap items-center gap-1" data-slot="fintrac-report-form">
                            <Input type="date" className="h-8 w-36 text-xs" value={reporting.reportedOn} onChange={(e) => setReporting({ ...reporting, reportedOn: e.target.value })} aria-label="Reported on" />
                            <Input className="h-8 w-40 text-xs" placeholder="FINTRAC reference" value={reporting.reference} onChange={(e) => setReporting({ ...reporting, reference: e.target.value })} aria-label="Reference" />
                            <Button size="xs" disabled={busy || !reporting.reference.trim()} data-slot="fintrac-report-save"
                              onClick={() => void post({ action: 'report', contactId: r.contactId, date: r.date, reportedOn: reporting.reportedOn, reference: reporting.reference, notes: reporting.notes || null }, 'Report recorded').then((ok) => ok && setReporting(null))}>Save</Button>
                            <Button size="xs" variant="ghost" onClick={() => setReporting(null)}>Cancel</Button>
                          </span>
                        ) : (
                          <span className="flex flex-wrap items-center gap-1">
                            <Badge variant="outline" className={cn('text-[10px]', r.overdue ? 'border-destructive/40 text-destructive' : 'border-amber-500/50')}>{r.overdue ? 'Late: was due' : 'Due by'} {dayLabel(r.dueBy)}</Badge>
                            {canEdit && <Button size="xs" variant="outline" data-slot="fintrac-report" onClick={() => setReporting({ key, reportedOn: today(), reference: '', notes: '' })}>Record report</Button>}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {!d.rows.length && <tr><td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">No day with $10,000 or more in cash from one payer in this period.</td></tr>}
              </tbody>
            </table>
          </Card>

          {d.hints.length > 0 && (
            <Card className="space-y-2 border-amber-500/40 bg-amber-500/5 p-4" data-slot="fintrac-hints">
              <p className="flex items-center gap-2 text-sm font-medium"><AlertTriangle className="size-4 text-amber-600" />Cash kept just under $10,000</p>
              <p className="text-[12px] text-muted-foreground">
                Several cash receipts of $8,000 to $9,999.99 from one payer within seven days, none reaching the threshold in a day. It may be innocent.
                If you have reasonable grounds to suspect money laundering or terrorist financing, log it under Suspicious transactions: the report has no threshold and is sent as soon as practicable. Only a person can make that call.
              </p>
              <ul className="space-y-1 text-[12.5px]">
                {d.hints.map((h) => (
                  <li key={`${h.contactId}-${h.from}`} data-slot="fintrac-hint" className="flex flex-wrap items-center gap-2">
                    <span><span className="font-medium">{h.contact}</span>: {h.count} receipts, {formatINR(h.amountPaise)}, {dayLabel(h.from)} to {dayLabel(h.to)} ({h.payments.join(', ')})</span>
                    {canEdit && <Button size="xs" variant="outline" onClick={() => setStrOpen(true)}>Log as suspicious</Button>}
                  </li>
                ))}
              </ul>
            </Card>
          )}
          <p className="text-[11.5px] text-muted-foreground">
            Reports are made in FINTRAC&apos;s own system (FWR or batch); record each one&apos;s reference here. Cash is a payment received with mode Cash or into a cash account under <Link className="text-link hover:underline" href="/banking">Banking</Link>.
          </p>
        </>
      )}

      {d && tab === 'kyc' && (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <p className="max-w-3xl text-[12.5px] text-muted-foreground">
              Who the cash came from, verified against a government-issued photo ID (its type, number, issuer and expiry), a Canadian credit file at least three years old, or two reliable sources.
              Whether a third party is acting for them, and whether they are a politically exposed person, are part of the record. The document number is sealed; only its last four characters show.
            </p>
            {canEdit && <Button onClick={() => setKycFor('new')} data-slot="kyc-new"><Plus className="mr-1 size-3.5" />Record a verification</Button>}
          </div>
          {d.toVerify.length > 0 && (
            <p className="flex flex-wrap items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-[13px]" data-slot="kyc-to-verify">
              <AlertTriangle className="size-4 text-amber-600" />
              Large cash from {d.toVerify.length} payer{d.toVerify.length === 1 ? '' : 's'} whose identity is not on record:
              {d.toVerify.map((v) => <button key={v.contactId} type="button" className="text-link hover:underline" onClick={() => setKycFor(v)}>{v.contact}</button>)}
            </p>
          )}
          <Card className="overflow-x-auto p-0">
            <table className="w-full text-[12.5px]" data-slot="kyc-table">
              <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground">
                <tr><th className="px-3 py-2 text-left">Client</th><th className="px-3 py-2 text-left">How</th><th className="px-3 py-2 text-left">Document</th><th className="px-3 py-2 text-left">Verified</th><th className="px-3 py-2 text-left">Flags</th></tr>
              </thead>
              <tbody>
                {d.kyc.map((k) => (
                  <tr key={k.id} className="border-t align-top" data-slot="kyc-row">
                    <td className="px-3 py-2">{k.contact}{k.relationship && <span className="block text-[11px] text-muted-foreground">{k.relationship}</span>}</td>
                    <td className="px-3 py-2">{d.kycMethods.find((m) => m.value === k.method)?.label ?? k.method}</td>
                    <td className="px-3 py-2">{k.idType ? `${d.idTypes.find((t) => t.value === k.idType)?.label ?? k.idType} ····${k.idLast4 ?? ''}` : '—'}
                      {k.issuer && <span className="block text-[11px] text-muted-foreground">{k.issuer}{k.expiresOn ? ` · expires ${dayLabel(k.expiresOn)}` : ''}</span>}
                      {k.expired && <Badge variant="outline" className="border-destructive/40 text-[10px] text-destructive">Expired: verify again</Badge>}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">{dayLabel(k.verifiedOn)}{k.by && <span className="block text-[11px] text-muted-foreground">by {k.by}</span>}</td>
                    <td className="px-3 py-2 space-x-1">
                      {k.pep && <Badge variant="outline" className="border-amber-500/50 text-[10px]">PEP</Badge>}
                      {k.thirdParty && <Badge variant="outline" className="text-[10px]">Third party: {k.thirdPartyName}</Badge>}
                      {k.notes && <span className="block text-[11px] text-muted-foreground">{k.notes}</span>}
                    </td>
                  </tr>
                ))}
                {!d.kyc.length && <tr><td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">No identity verified yet.</td></tr>}
              </tbody>
            </table>
          </Card>
        </>
      )}

      {d && tab === 'suspicious' && (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <p className="max-w-3xl text-[12.5px] text-muted-foreground">
              A transaction, or attempted transaction, that someone has reasonable grounds to suspect is related to money laundering or terrorist financing. Log it with the grounds; decide whether it is reported (as soon as practicable, with FINTRAC&apos;s reference) or considered and not reported, with why. Never tell the client. Records are kept five years.
            </p>
            {canEdit && <Button onClick={() => setStrOpen(true)} data-slot="str-new"><Plus className="mr-1 size-3.5" />Log a transaction</Button>}
          </div>
          <Card className="overflow-x-auto p-0">
            <table className="w-full text-[12.5px]" data-slot="str-table">
              <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground">
                <tr><th className="px-3 py-2 text-left">Date</th><th className="px-3 py-2 text-left">Transaction</th><th className="px-3 py-2 text-right">Amount</th><th className="px-3 py-2 text-left">Grounds</th><th className="px-3 py-2 text-left">Decision</th></tr>
              </thead>
              <tbody>
                {d.suspicious.map((s) => (
                  <tr key={s.id} className="border-t align-top" data-slot="str-row" data-status={s.status}>
                    <td className="px-3 py-2 whitespace-nowrap">{dayLabel(s.txnDate)}</td>
                    <td className="px-3 py-2">{s.description}<span className="block text-[11px] text-muted-foreground">{s.contact ?? 'No client named'}{s.paymentNo ? ` · ${s.paymentNo}` : ''}{s.by ? ` · logged by ${s.by}` : ''}</span></td>
                    <td className="px-3 py-2 text-right tabular">{s.amountPaise ? formatINR(s.amountPaise) : '—'}</td>
                    <td className="max-w-md px-3 py-2 text-[12px]">{s.grounds}</td>
                    <td className="px-3 py-2">
                      <Badge variant="outline" className={cn('text-[10px]', s.status === 'reported' && 'border-emerald-500/40', s.status === 'under_review' && 'border-amber-500/50')}>{STR_STATUS[s.status]}</Badge>
                      {s.status === 'reported' && <span className="block text-[11px]">{dayLabel(s.reportedOn!)} · <span className="font-mono">{s.reference}</span></span>}
                      {s.note && <span className="block text-[11px] text-muted-foreground">{s.note}</span>}
                      <span className="block text-[11px] text-muted-foreground">Kept until {dayLabel(s.keepUntil)}</span>
                      {canEdit && s.status === 'under_review' && <Button size="xs" variant="outline" className="mt-1" onClick={() => setDeciding(s)} data-slot="str-decide">Decide</Button>}
                    </td>
                  </tr>
                ))}
                {!d.suspicious.length && <tr><td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">Nothing logged.</td></tr>}
              </tbody>
            </table>
          </Card>
        </>
      )}

      {d && kycFor && <KycDialog d={d} preset={kycFor === 'new' ? null : kycFor} busy={busy} onClose={() => setKycFor(null)} post={post} />}
      {strOpen && <StrDialog busy={busy} onClose={() => setStrOpen(false)} post={post} />}
      {deciding && <DecideDialog s={deciding} busy={busy} onClose={() => setDeciding(null)} post={post} />}
    </div>
  );
}

type Post = (payload: Record<string, unknown>, ok: string) => Promise<boolean>;

function KycDialog({ d, preset, busy, onClose, post }: { d: Register; preset: { contactId: string; contact: string } | null; busy: boolean; onClose: () => void; post: Post }) {
  const [f, setF] = useState({
    contactId: preset?.contactId ?? '', method: 'government_id', idType: 'drivers_licence', idNumber: '', issuer: '', expiresOn: '', verifiedOn: today(),
    thirdParty: false, thirdPartyName: '', pep: false, relationship: '', notes: '',
  });
  const save = async () => {
    const ok = await post({
      action: 'kyc', contactId: f.contactId, method: f.method, idType: f.method === 'government_id' ? f.idType : null, idNumber: f.idNumber || null, issuer: f.issuer || null,
      expiresOn: f.expiresOn || null, verifiedOn: f.verifiedOn, thirdParty: f.thirdParty, thirdPartyName: f.thirdPartyName || null, pep: f.pep, relationship: f.relationship || null, notes: f.notes || null,
    }, 'Verification recorded');
    if (ok) onClose();
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-xl" data-slot="kyc-dialog">
        <DialogHeader><DialogTitle>Record an identity verification</DialogTitle><DialogDescription>{preset ? preset.contact : 'The client, and how their identity was verified.'}</DialogDescription></DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          {!preset && <Field label="Client" className="sm:col-span-2"><ContactPicker kind="customer" value={f.contactId} onChange={(v) => setF({ ...f, contactId: v })} canCreate={false} /></Field>}
          <Field label="How" className="sm:col-span-2"><select className={sel} value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })} data-slot="kyc-method">{d.kycMethods.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}</select></Field>
          {f.method === 'government_id' && (
            <>
              <Field label="Document"><select className={sel} value={f.idType} onChange={(e) => setF({ ...f, idType: e.target.value })}>{d.idTypes.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}</select></Field>
              <Field label="Document number"><Input value={f.idNumber} onChange={(e) => setF({ ...f, idNumber: e.target.value })} data-slot="kyc-id-number" /></Field>
              <Field label="Issued by" hint="The province, or the country for a passport"><Input value={f.issuer} onChange={(e) => setF({ ...f, issuer: e.target.value })} data-slot="kyc-issuer" /></Field>
              <Field label="Expires on"><Input type="date" value={f.expiresOn} onChange={(e) => setF({ ...f, expiresOn: e.target.value })} /></Field>
            </>
          )}
          <Field label="Verified on"><Input type="date" value={f.verifiedOn} onChange={(e) => setF({ ...f, verifiedOn: e.target.value })} data-slot="kyc-verified-on" /></Field>
          <Field label="Purpose of the relationship" hint="What they buy, or why they pay"><Input value={f.relationship} onChange={(e) => setF({ ...f, relationship: e.target.value })} /></Field>
          <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={f.thirdParty} onChange={(e) => setF({ ...f, thirdParty: e.target.checked })} /> A third party is acting for them</label>
          {f.thirdParty && <Field label="Third party"><Input value={f.thirdPartyName} onChange={(e) => setF({ ...f, thirdPartyName: e.target.value })} /></Field>}
          <label className="flex items-center gap-2 text-[13px] sm:col-span-2"><input type="checkbox" checked={f.pep} onChange={(e) => setF({ ...f, pep: e.target.checked })} data-slot="kyc-pep" /> Politically exposed person, or head of an international organisation, or a family member or close associate of one</label>
          <Field label="Notes" className="sm:col-span-2"><Input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
        </div>
        <DialogFooter><Button variant="ghost" onClick={onClose}>Cancel</Button><Button disabled={busy || !f.contactId} onClick={() => void save()} data-slot="kyc-save">Record</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function StrDialog({ busy, onClose, post }: { busy: boolean; onClose: () => void; post: Post }) {
  const [f, setF] = useState({ contactId: '', txnDate: today(), amountPaise: 0, description: '', grounds: '' });
  const save = async () => {
    const ok = await post({ action: 'suspicious', contactId: f.contactId || null, txnDate: f.txnDate, amountPaise: f.amountPaise, description: f.description, grounds: f.grounds }, 'Logged for review');
    if (ok) onClose();
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-xl" data-slot="str-dialog">
        <DialogHeader><DialogTitle>Log a suspicious transaction</DialogTitle><DialogDescription>What happened, and the grounds for suspicion. Nothing is sent from here; the decision to report is made on the record.</DialogDescription></DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Client (if known)" className="sm:col-span-2"><ContactPicker kind="customer" value={f.contactId} onChange={(v) => setF({ ...f, contactId: v })} canCreate={false} /></Field>
          <Field label="Date"><Input type="date" value={f.txnDate} onChange={(e) => setF({ ...f, txnDate: e.target.value })} /></Field>
          <Field label="Amount"><MoneyInput valuePaise={f.amountPaise} onChangePaise={(v) => setF({ ...f, amountPaise: v })} /></Field>
          <Field label="What happened" className="sm:col-span-2"><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} data-slot="str-description" /></Field>
          <Field label="Grounds for suspicion" hint="What was seen and why it does not fit: the pattern, the explanation given, what was refused" className="sm:col-span-2">
            <textarea className="min-h-24 w-full rounded-md border border-input bg-surface px-2 py-1.5 text-[13px]" value={f.grounds} onChange={(e) => setF({ ...f, grounds: e.target.value })} data-slot="str-grounds" />
          </Field>
        </div>
        <DialogFooter><Button variant="ghost" onClick={onClose}>Cancel</Button><Button disabled={busy || !f.description.trim() || f.grounds.trim().length < 20} onClick={() => void save()} data-slot="str-save">Log</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DecideDialog({ s, busy, onClose, post }: { s: Str; busy: boolean; onClose: () => void; post: Post }) {
  const [f, setF] = useState<{ status: 'reported' | 'not_reported'; reportedOn: string; reference: string; note: string }>({ status: 'reported', reportedOn: today(), reference: '', note: '' });
  const save = async () => {
    const ok = await post(f.status === 'reported'
      ? { action: 'decide', id: s.id, status: 'reported', reportedOn: f.reportedOn, reference: f.reference, note: f.note || null }
      : { action: 'decide', id: s.id, status: 'not_reported', note: f.note }, 'Decision recorded');
    if (ok) onClose();
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent data-slot="str-decide-dialog">
        <DialogHeader><DialogTitle>Decide: {s.description}</DialogTitle><DialogDescription>{dayLabel(s.txnDate)}{s.contact ? ` · ${s.contact}` : ''}</DialogDescription></DialogHeader>
        <div className="space-y-3">
          <Field label="Decision"><select className={sel} value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as 'reported' | 'not_reported' })} data-slot="str-status">
            <option value="reported">Reported to FINTRAC</option><option value="not_reported">Considered and not reported</option></select></Field>
          {f.status === 'reported' && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Reported on"><Input type="date" value={f.reportedOn} onChange={(e) => setF({ ...f, reportedOn: e.target.value })} /></Field>
              <Field label="FINTRAC reference"><Input value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} data-slot="str-reference" /></Field>
            </div>
          )}
          <Field label={f.status === 'reported' ? 'Note' : 'Why not'} hint={f.status === 'reported' ? undefined : 'The reasoning is part of the record kept'}><Input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} data-slot="str-note" /></Field>
        </div>
        <DialogFooter><Button variant="ghost" onClick={onClose}>Cancel</Button><Button disabled={busy || (f.status === 'reported' ? !f.reference.trim() : !f.note.trim())} onClick={() => void save()} data-slot="str-decide-save">Save</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
