'use client';

// A Canadian company's sales tax rates (2026-12-02): built in, dated, by
// province (lib/tax/canada.ts), shown on a chosen day. They are not typed in:
// India's TDS and TCS sections, which the Tax Rates page keeps for an Indian
// company, have no Canadian counterpart.

import { useMemo, useState } from 'react';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { PROVINCES, caRatesOn, provincialTaxName } from '@/lib/tax/canada';

export function CanadaRatesTable({ registrations }: { registrations: Record<string, string> }) {
  const [day, setDay] = useState(new Date().toISOString().slice(0, 10));
  const rows = useMemo(() => PROVINCES.map((p) => ({ ...p, r: caRatesOn(p.code, day) })), [day]);
  const pct = (n: number) => (n ? `${n}%` : '—');
  return (
    <div className="space-y-4" data-slot="canada-rates">
      <Card className="flex flex-wrap items-end gap-4 p-4 text-[13px]">
        <label className="space-y-1">
          <span className="block text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Rates on</span>
          <Input type="date" className="h-9 w-44" value={day} onChange={(e) => setDay(e.target.value)} />
        </label>
        <p className="max-w-2xl text-[12.5px] text-muted-foreground">
          Each line is charged its province&apos;s rate on the document&apos;s date: the HST in a harmonized province, otherwise the GST, with the
          province&apos;s PST, RST or QST on top where you are registered to collect it (Settings → Statutory). The rates are kept in the
          program with the date each took effect, so a back-dated document takes the rate of its day.
        </p>
      </Card>
      <Card className="overflow-x-auto p-0">
        <table className="w-full text-[13px]">
          <thead className="bg-muted/60 text-[10px] uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-3 py-2 text-left">Province</th><th className="px-3 py-2 text-right">GST</th><th className="px-3 py-2 text-right">HST</th><th className="px-3 py-2 text-left">Provincial tax</th><th className="px-3 py-2 text-right">Combined</th><th className="px-3 py-2 text-left">You collect it</th></tr>
          </thead>
          <tbody>
            {rows.map(({ code, name, r }) => {
              const provincial = provincialTaxName(code);
              return (
                <tr key={code} className="border-t" data-slot="canada-rate" data-province={code}>
                  <td className="px-3 py-2">{name} <span className="text-muted-foreground">{code}</span></td>
                  <td className="px-3 py-2 text-right tabular">{pct(r.gst)}</td>
                  <td className="px-3 py-2 text-right tabular">{pct(r.hst)}</td>
                  <td className="px-3 py-2">{r.pst ? `${r.pstName ?? provincial ?? 'PST'} ${r.pst}%` : '—'}</td>
                  <td className="px-3 py-2 text-right font-medium tabular">{`${Math.round((r.gst + r.hst + r.pst) * 1000) / 1000}%`}</td>
                  <td className="px-3 py-2 text-[12px] text-muted-foreground">{r.kind === 'hst' || r.kind === 'gst' ? 'GST/HST registration' : registrations[code] ? `Registered (${registrations[code]})` : 'GST only: not registered for the provincial tax'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
