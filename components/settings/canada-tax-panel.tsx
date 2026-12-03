'use client';

// A Canadian company's sales tax registrations (app/api/settings/canada): its
// GST/HST number and province, its reporting period, and the provinces whose
// PST, RST or QST it collects. Shown in place of the Indian statutory
// settings for a company in Canada.

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { useAppStore } from '@/lib/store';
import { PROVINCES, businessNumberProblem, formatPostalCode, postalCodeProblem } from '@/lib/tax/canada';

interface CanadaSettings {
  country: 'IN' | 'CA';
  businessNumber: string | null;
  province: string | null;
  postalCode: string | null;
  city: string | null;
  address: string | null;
  gstRegistered: boolean;
  filingFrequency: 'monthly' | 'quarterly' | 'annual';
  provincialRegistrations: Record<string, string>;
}

const PROVINCIAL = [
  { code: 'BC', label: 'British Columbia PST', placeholder: 'PST-1234-5678' },
  { code: 'MB', label: 'Manitoba RST', placeholder: 'As Manitoba issued it' },
  { code: 'SK', label: 'Saskatchewan PST', placeholder: 'As Saskatchewan issued it' },
  { code: 'QC', label: 'Quebec QST', placeholder: '1234567890TQ0001' },
];

const selectCls = 'h-[34px] w-full rounded-[var(--radius-button)] border border-input bg-surface px-2 text-[13px]';

export function CanadaTaxPanel({ canEdit }: { canEdit: boolean }) {
  const state = useApi(() => api.get<CanadaSettings>('/api/settings/canada'), []);
  const [f, setF] = useState<CanadaSettings | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (state.data) setF(state.data); }, [state.data]);
  if (!f) return <p className="text-sm text-muted-foreground">{state.error ?? 'Loading…'}</p>;

  const bnProblem = businessNumberProblem(f.businessNumber);
  const pcProblem = postalCodeProblem(f.postalCode);
  const save = async () => {
    setBusy(true);
    try {
      const saved = await api.post<CanadaSettings>('/api/settings/canada', {
        businessNumber: f.businessNumber || null, province: f.province, postalCode: f.postalCode || null, city: f.city || null, address: f.address || null,
        filingFrequency: f.filingFrequency, provincialRegistrations: f.provincialRegistrations,
      });
      setF(saved);
      // The forms read the registrations from the app's own copy: brought up to date without a reload.
      useAppStore.setState((s) => (s.org ? {
        org: { ...s.org, provincialRegistrations: saved.provincialRegistrations, filingFrequency: saved.filingFrequency, gstRegistrationType: saved.gstRegistered ? 'regular' : 'unregistered' },
        branches: s.branches.map((b, i) => (i === 0 ? { ...b, gstin: saved.businessNumber ?? '', stateCode: saved.province ?? b.stateCode } : b)),
      } : {}));
      toast.success('Sales tax registrations saved');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'The registrations were not saved');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-w-3xl space-y-4" data-slot="canada-tax-panel">
      <Card className="space-y-4 p-5">
        <div>
          <p className="font-semibold">GST/HST</p>
          <p className="text-[12px] text-muted-foreground">
            Your GST/HST number is your nine-digit Business Number with RT and an account number. Without one you are not registered
            (a small supplier, under $30,000 of taxable sales in four quarters) and charge no GST/HST.
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="space-y-1 text-[13px]">
            <span className="text-muted-foreground">GST/HST number</span>
            <Input value={f.businessNumber ?? ''} placeholder="123456789RT0001" className="font-mono" disabled={!canEdit} data-slot="canada-bn"
              onChange={(e) => setF({ ...f, businessNumber: e.target.value.toUpperCase().replace(/\s/g, '') })} />
            {f.businessNumber && bnProblem && <span className="text-[12px] text-destructive">{bnProblem}</span>}
          </label>
          <label className="space-y-1 text-[13px]">
            <span className="text-muted-foreground">Reporting period</span>
            <select className={selectCls} value={f.filingFrequency} disabled={!canEdit} data-slot="canada-frequency"
              onChange={(e) => setF({ ...f, filingFrequency: e.target.value as CanadaSettings['filingFrequency'] })}>
              <option value="monthly">Monthly (over $6 million of sales, or by choice)</option>
              <option value="quarterly">Quarterly ($1.5 to $6 million)</option>
              <option value="annual">Annual (up to $1.5 million)</option>
            </select>
          </label>
          <label className="space-y-1 text-[13px]">
            <span className="text-muted-foreground">Province or territory</span>
            <select className={selectCls} value={f.province ?? ''} disabled={!canEdit} data-slot="canada-province"
              onChange={(e) => setF({ ...f, province: e.target.value })}>
              {PROVINCES.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}
            </select>
          </label>
          <label className="space-y-1 text-[13px]">
            <span className="text-muted-foreground">Postal code</span>
            <Input value={formatPostalCode(f.postalCode)} placeholder="K1A 0B1" disabled={!canEdit} data-slot="canada-postal"
              onChange={(e) => setF({ ...f, postalCode: e.target.value.toUpperCase().replace(/\s/g, '').slice(0, 6) })} />
            {f.postalCode && pcProblem && <span className="text-[12px] text-destructive">{pcProblem}</span>}
          </label>
          <label className="space-y-1 text-[13px]">
            <span className="text-muted-foreground">City</span>
            <Input value={f.city ?? ''} disabled={!canEdit} onChange={(e) => setF({ ...f, city: e.target.value })} />
          </label>
          <label className="space-y-1 text-[13px]">
            <span className="text-muted-foreground">Street address</span>
            <Input value={f.address ?? ''} disabled={!canEdit} onChange={(e) => setF({ ...f, address: e.target.value })} />
          </label>
        </div>
      </Card>
      <Card className="space-y-4 p-5">
        <div>
          <p className="font-semibold">Provincial sales taxes</p>
          <p className="text-[12px] text-muted-foreground">
            You charge a province&apos;s PST, RST or QST only once you are registered to collect it there. Leave a province empty if you are not.
            The HST provinces (Ontario, the Atlantic provinces) have none of their own: their tax is the HST, under your GST/HST number.
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {PROVINCIAL.map((p) => (
            <label key={p.code} className="space-y-1 text-[13px]">
              <span className="text-muted-foreground">{p.label}</span>
              <Input value={f.provincialRegistrations[p.code] ?? ''} placeholder={p.placeholder} className="font-mono" disabled={!canEdit} data-slot={`canada-reg-${p.code}`}
                onChange={(e) => setF({ ...f, provincialRegistrations: { ...f.provincialRegistrations, [p.code]: e.target.value.toUpperCase() } })} />
            </label>
          ))}
        </div>
      </Card>
      {canEdit && (
        <Button onClick={() => void save()} disabled={busy || (!!f.businessNumber && !!bnProblem) || (!!f.postalCode && !!pcProblem)} data-slot="canada-save">
          {busy ? 'Saving…' : 'Save'}
        </Button>
      )}
    </div>
  );
}
