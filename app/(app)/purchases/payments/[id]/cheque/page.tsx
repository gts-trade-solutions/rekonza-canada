'use client';

// Printing a cheque for a payment made by cheque, on the standard CTS-2010
// leaf every Indian bank issues (8 × 3⅔ inches): the date in its eight boxes,
// the payee, the amount in words and in figures, and "A/c Payee" across the
// top left when the cheque is to be crossed.
//
// A Canadian company's cheque is the CPA Standard 006 business cheque at the
// top of a letter-size sheet (8½ × 3½ inches): the date as YYYYMMDD over its
// format indicator, the amount in words with the cents as a fraction of a
// hundred ("… and 56/100 Dollars"), the figure guarded by asterisks, and no
// crossing, which Canadian cheques do not have.
//
// Banks place the boxes a few millimetres differently, and every printer
// feeds a little off, so the layout can be nudged up, down, left and right;
// the nudge is remembered on this computer for the next cheque.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ArrowLeft, Printer } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { AsyncPage } from '@/components/shared/async-state';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { chequeWords, rupeesInWords } from '@/lib/billing/words';
import { useAppStore } from '@/lib/store';
import { printPage } from '@/lib/output-guard';
import { companyModeLabel } from '@/lib/use-payment-modes';

interface Payment { id: string; number: string; kind: string; date: string; status: string; payeeName: string; mode: string; reference: string | null; bankName: string | null; amountPaise: number }

const STORE = 'rekonza.cheque-offset';
const readOffset = () => {
  try { return JSON.parse(localStorage.getItem(STORE) ?? '') as { x: number; y: number }; } catch { return { x: 0, y: 0 }; }
};

export default function ChequePrintPage() {
  const { id } = useParams<{ id: string }>();
  const state = useApi<Payment>(() => api.get(`/api/payments/${id}`), [id]);
  const [crossed, setCrossed] = useState(true);
  const canadian = useAppStore((st) => st.org?.country) === 'CA';
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  useEffect(() => { setOffset(readOffset()); }, []);
  useEffect(() => { try { localStorage.setItem(STORE, JSON.stringify(offset)); } catch { /* private window */ } }, [offset]);

  return (
    <AsyncPage state={state}>
      {(p) => {
        const [y, m, d] = p.date.split('-');
        const digits = (canadian ? `${y}${m}${d}` : `${d}${m}${y}`).split('');
        const words = canadian ? `${chequeWords(p.amountPaise)} ****` : rupeesInWords(p.amountPaise).replace(/^Rupees\s*/i, '');
        const figure = (p.amountPaise / 100).toLocaleString(canadian ? 'en-CA' : 'en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const problem = p.kind !== 'made' ? 'This is a receipt; a cheque is printed only for a payment made.'
          : p.status === 'void' ? 'This payment is void.' : p.mode !== 'cheque' ? `This payment was made by ${companyModeLabel(p.mode)}, not by cheque.` : null;
        return (
          <div className="space-y-4">
            <div className="flex flex-wrap items-end justify-between gap-3 no-print">
              <Button variant="outline" size="sm" asChild><Link href="/purchases/payments"><ArrowLeft className="size-3.5" /> Payments made</Link></Button>
              <div className="flex flex-wrap items-end gap-3 text-xs">
                {!canadian && <label className="flex items-center gap-2">A/c Payee <Switch checked={crossed} onCheckedChange={setCrossed} /></label>}
                <label className="grid gap-1">Move right (mm)<Input type="number" className="h-8 w-20" value={offset.x} onChange={(e) => setOffset({ ...offset, x: Number(e.target.value) || 0 })} /></label>
                <label className="grid gap-1">Move down (mm)<Input type="number" className="h-8 w-20" value={offset.y} onChange={(e) => setOffset({ ...offset, y: Number(e.target.value) || 0 })} /></label>
                <Button size="sm" onClick={() => printPage()} disabled={!!problem} data-slot="print-cheque-button"><Printer className="size-3.5" /> Print cheque</Button>
              </div>
            </div>
            {problem && <p className="text-sm text-destructive no-print">{problem}</p>}
            <p className="text-xs text-muted-foreground no-print">
              {p.number} · {p.bankName ?? 'bank account'}{p.reference ? ` · cheque no. ${p.reference}` : ''}. Put the leaf in the printer face up, top edge first; print a test on plain paper and hold it against a leaf to set the nudge.
            </p>
            {/* The leaf itself: 203 × 93 mm, or 216 × 89 mm in Canada. Only this prints. */}
            <div className="mx-auto overflow-x-auto">
              {canadian ? (
              <div
                className="relative mx-auto bg-white text-[13px] text-black shadow-sm ring-1 ring-slate-300 print:shadow-none print:ring-0"
                style={{ width: '216mm', height: '89mm', fontFamily: 'Arial, sans-serif' }}
                data-slot="cheque-leaf" data-layout="cpa-006"
              >
                <div className="absolute inset-0" style={{ transform: `translate(${offset.x}mm, ${offset.y}mm)` }}>
                  {/* Date, top right: YYYYMMDD with the format indicator under it (CPA Standard 006). */}
                  <div className="absolute" style={{ left: '160mm', top: '10mm' }}>
                    <div className="flex">
                      {digits.map((c, i) => <span key={i} className="inline-block text-center font-semibold" style={{ width: '5mm' }}>{c}</span>)}
                    </div>
                    <div className="flex text-[7px] tracking-normal text-slate-700">
                      {'YYYYMMDD'.split('').map((c, i) => <span key={i} className="inline-block text-center" style={{ width: '5mm' }}>{c}</span>)}
                    </div>
                  </div>
                  <div className="absolute leading-[6mm]" style={{ left: '22mm', top: '28mm', width: '140mm' }} data-slot="cheque-words">{words}</div>
                  <div className="absolute font-semibold" style={{ left: '170mm', top: '28mm', width: '38mm' }} data-slot="cheque-figure">${'**'}{figure}</div>
                  <div className="absolute font-semibold uppercase" style={{ left: '22mm', top: '44mm', width: '120mm' }}>{p.payeeName}</div>
                </div>
              </div>
              ) : (
              <div
                className="relative mx-auto bg-white text-[13px] text-black shadow-sm ring-1 ring-slate-300 print:shadow-none print:ring-0"
                style={{ width: '203mm', height: '93mm', fontFamily: 'Arial, sans-serif' }}
                data-slot="cheque-leaf"
              >
                <div className="absolute inset-0" style={{ transform: `translate(${offset.x}mm, ${offset.y}mm)` }}>
                  {crossed && (
                    <div className="absolute text-[11px] font-semibold" style={{ left: '8mm', top: '6mm', transform: 'rotate(-20deg)', borderTop: '1px solid', borderBottom: '1px solid', padding: '1px 4px' }}>
                      A/c Payee
                    </div>
                  )}
                  {/* Date boxes, DDMMYYYY, top right. */}
                  <div className="absolute flex" style={{ left: '153mm', top: '8mm', gap: '0' }}>
                    {digits.map((c, i) => <span key={i} className="inline-block text-center font-semibold" style={{ width: '5mm', letterSpacing: 0 }}>{c}</span>)}
                  </div>
                  <div className="absolute font-semibold uppercase" style={{ left: '16mm', top: '21mm', width: '160mm' }}>{p.payeeName}</div>
                  <div className="absolute leading-[7.5mm]" style={{ left: '26mm', top: '29mm', width: '120mm' }}>{words}</div>
                  <div className="absolute font-semibold" style={{ left: '158mm', top: '37mm', width: '38mm' }}>{figure}/-</div>
                </div>
              </div>
              )}
            </div>
          </div>
        );
      }}
    </AsyncPage>
  );
}
