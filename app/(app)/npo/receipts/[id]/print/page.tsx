'use client';

// One official donation receipt, laid out to print (Income Tax Regulations
// 3501): the charity, its registration number, the serial number, the donor,
// the dates, the amounts, and the CRA's address.

import { use } from 'react';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { formatINR } from '@/lib/money';
import { dayLabel } from '@/lib/date-range';

interface Print {
  receipt: { number: string; receivedOn: string; issuedOn: string; kind: 'cash' | 'in_kind'; amountPaise: number; advantagePaise: number; eligiblePaise: number; description: string | null; appraiser: string | null; placeIssued: string | null; status: string; replaces: string | null; cancelReason: string | null };
  charity: { name: string; address: string | null; registration: string | null; signatory: string | null };
  donor: { name: string; address: string };
  craNotice: string;
}

export default function ReceiptPrintPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const state = useApi(() => api.get<Print>('/api/npo', { view: 'print', id }), [id]);
  const d = state.data;
  if (!d) return <p className="p-6 text-sm text-muted-foreground">{state.error ? String(state.error) : 'Loading…'}</p>;
  const r = d.receipt;
  return (
    <div className="mx-auto max-w-2xl space-y-6 p-8 print:p-0" data-slot="receipt-print">
      <div className="flex justify-end gap-2 print:hidden"><Button variant="outline" onClick={() => window.print()}>Print</Button></div>
      <div className="rounded-lg border p-8 print:border-0 print:p-0">
        {r.status !== 'issued' && <p className="mb-4 rounded-md border border-destructive/40 bg-destructive/5 p-2 text-center text-sm font-semibold uppercase text-destructive">{r.status}{r.cancelReason ? ` — ${r.cancelReason}` : ''}</p>}
        <p className="text-center text-xs font-semibold uppercase tracking-wide">Official receipt for income tax purposes</p>
        <h1 className="mt-2 text-center text-xl font-semibold">{d.charity.name}</h1>
        {d.charity.address && <p className="text-center text-sm">{d.charity.address}</p>}
        <p className="text-center text-sm">Charity registration number: <span className="font-mono">{d.charity.registration ?? '—'}</span></p>
        <div className="mt-6 grid grid-cols-2 gap-x-6 gap-y-2 text-sm">
          <p><span className="text-muted-foreground">Receipt number</span><br /><span className="font-mono text-base">{r.number}</span></p>
          <p><span className="text-muted-foreground">Place issued</span><br />{r.placeIssued ?? '—'}</p>
          <p><span className="text-muted-foreground">Donated by</span><br />{d.donor.name}{d.donor.address && <><br />{d.donor.address}</>}</p>
          <p><span className="text-muted-foreground">Date gift received</span><br />{dayLabel(r.receivedOn)}<br /><span className="text-muted-foreground">Date receipt issued</span><br />{dayLabel(r.issuedOn)}</p>
          {r.kind === 'in_kind' && <p className="col-span-2"><span className="text-muted-foreground">Description of property received</span><br />{r.description}{r.appraiser && <><br /><span className="text-muted-foreground">Appraised by</span> {r.appraiser}</>}</p>}
          <p><span className="text-muted-foreground">{r.kind === 'in_kind' ? 'Fair market value of the gift' : 'Amount received'}</span><br /><span className="tabular">{formatINR(r.amountPaise)}</span></p>
          <p><span className="text-muted-foreground">Value of advantage</span><br /><span className="tabular">{formatINR(r.advantagePaise)}</span></p>
          <p className="col-span-2 text-base"><span className="text-muted-foreground">Eligible amount of gift for tax purposes</span><br /><span className="tabular font-semibold">{formatINR(r.eligiblePaise)}</span></p>
          {r.replaces && <p className="col-span-2 text-xs">This receipt cancels and replaces receipt {r.replaces}.</p>}
        </div>
        <div className="mt-10 flex items-end justify-between text-sm">
          <p><span className="block border-t pt-1">{d.charity.signatory ?? 'Authorized signature'}</span></p>
          <p className="text-xs text-muted-foreground">{d.craNotice}</p>
        </div>
      </div>
    </div>
  );
}
