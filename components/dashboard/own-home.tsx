'use client';

// ─────────────────────────────────────────────────────────────────────────────
// Home for someone who sees only their own records.
//
// The company's Home adds up everyone's work (the control accounts, the profit
// and loss, the bank balances), which is an admin's to see. This one is built
// from the documents the person raised themselves (/api/dashboard answers them
// with reports/own-home.ts): what their customers still owe, what is still to
// pay on their bills, what they raised in the period, and their latest
// documents. Every figure can be checked against their own lists.
// ─────────────────────────────────────────────────────────────────────────────

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { FileText, Receipt, Wallet, Banknote } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { StatTile } from '@/components/shared/stat-tile';
import { AsyncPage, LoadingRows } from '@/components/shared/async-state';
import { PageHeader } from '@/components/shared/page-header';
import { useSession } from '@/components/layout/session-provider';
import { usePermission } from '@/lib/store/hooks';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { formatINR } from '@/lib/money';
import { today } from '@/lib/selectors';
import { describeRange, fromPreset, fyOf, fyRange, type RangeValue } from '@/lib/date-range';

interface OwnHomeData {
  own: true;
  period: { from: string; to: string };
  receivables: { outstandingPaise: number; overduePaise: number; openCount: number };
  payables: { outstandingPaise: number; overduePaise: number; openCount: number };
  raised: { invoicedPaise: number; invoiceCount: number; billedPaise: number; billCount: number; expensesPaise: number; expenseCount: number };
  drafts: { invoices: number; bills: number };
  recentInvoices: { id: string; number: string; date: string; dueDate: string; status: string; customerName: string; totalPaise: number; balancePaise: number }[];
  recentBills: { id: string; number: string; date: string; dueDate: string; status: string; vendorName: string; totalPaise: number; balancePaise: number }[];
}

const status = (s: string) => s.replace(/_/g, ' ');

export function OwnHome() {
  const session = useSession();
  // A salesperson's Home is about sales; the bills side shows for whoever may record bills.
  const purchases = usePermission('purchases', 'view');
  const sales = usePermission('sales', 'view');
  const [range] = useState<RangeValue>(() => fromPreset('last_90', today()));
  // The company's fiscal year (lib/date-range.ts): April in India, usually January in Canada.
  const fyStart = useMemo(() => fyRange(fyOf(today())).from, []);
  const state = useApi<OwnHomeData>(() => api.get('/api/dashboard', { from: range.from, to: range.to, fyStart }), [range.from, range.to, fyStart]);

  return (
    <>
      <PageHeader
        title={`Hello, ${session.user.name}`}
        description={`${session.org?.name ?? ''}: your own documents. The company's totals open for an admin or someone an admin lets see all records (Settings → Users).`}
      />
      <AsyncPage state={state} loading={<LoadingRows rows={6} />}>
        {(d) => (
          <div className="space-y-5" data-slot="own-home">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              {sales && <StatTile label="Your customers owe" value={formatINR(d.receivables.outstandingPaise)} sub={`${d.receivables.openCount} open invoice${d.receivables.openCount === 1 ? '' : 's'}; ${formatINR(d.receivables.overduePaise)} overdue`} icon={Wallet} href="/sales/invoices" />}
              {purchases && <StatTile label="You owe on your bills" value={formatINR(d.payables.outstandingPaise)} sub={`${d.payables.openCount} open bill${d.payables.openCount === 1 ? '' : 's'}; ${formatINR(d.payables.overduePaise)} overdue`} icon={Banknote} href="/purchases/bills" />}
              {sales && <StatTile label={`Invoiced, ${describeRange(range).toLowerCase()}`} value={formatINR(d.raised.invoicedPaise)} sub={`${d.raised.invoiceCount} invoice${d.raised.invoiceCount === 1 ? '' : 's'}${d.drafts.invoices ? `; ${d.drafts.invoices} draft${d.drafts.invoices === 1 ? '' : 's'}` : ''}`} icon={Receipt} />}
              {purchases && <StatTile label={`Bills and expenses, ${describeRange(range).toLowerCase()}`} value={formatINR(d.raised.billedPaise + d.raised.expensesPaise)} sub={`${d.raised.billCount} bill${d.raised.billCount === 1 ? '' : 's'}, ${d.raised.expenseCount} expense${d.raised.expenseCount === 1 ? '' : 's'}`} icon={FileText} />}
            </div>
            <div className="grid gap-5 lg:grid-cols-2">
              {sales && <Card className="gap-0 p-0" data-slot="own-home-invoices">
                <div className="flex items-center justify-between border-b px-4 py-2.5 text-sm font-semibold">Your latest invoices <Link href="/sales/invoices" className="text-xs font-normal text-primary">All your invoices</Link></div>
                {d.recentInvoices.length === 0 ? <p className="px-4 py-6 text-sm text-muted-foreground">You have not raised an invoice yet.</p> : (
                  <table className="w-full text-sm">
                    <tbody>
                      {d.recentInvoices.map((r) => (
                        <tr key={r.id} className="border-b last:border-0">
                          <td className="px-4 py-2"><Link href={`/sales/invoices/${r.id}`} className="text-primary">{r.number}</Link><div className="text-xs text-muted-foreground">{r.customerName}</div></td>
                          <td className="px-2 py-2 text-xs capitalize text-muted-foreground">{status(r.status)}</td>
                          <td className="px-4 py-2 text-right tabular-nums">{formatINR(r.totalPaise)}<div className="text-xs text-muted-foreground">due {formatINR(r.balancePaise)}</div></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </Card>}
              {purchases && <Card className="gap-0 p-0" data-slot="own-home-bills">
                <div className="flex items-center justify-between border-b px-4 py-2.5 text-sm font-semibold">Your latest bills <Link href="/purchases/bills" className="text-xs font-normal text-primary">All your bills</Link></div>
                {d.recentBills.length === 0 ? <p className="px-4 py-6 text-sm text-muted-foreground">You have not recorded a bill yet.</p> : (
                  <table className="w-full text-sm">
                    <tbody>
                      {d.recentBills.map((r) => (
                        <tr key={r.id} className="border-b last:border-0">
                          <td className="px-4 py-2"><Link href={`/purchases/bills/${r.id}`} className="text-primary">{r.number}</Link><div className="text-xs text-muted-foreground">{r.vendorName}</div></td>
                          <td className="px-2 py-2 text-xs capitalize text-muted-foreground">{status(r.status)}</td>
                          <td className="px-4 py-2 text-right tabular-nums">{formatINR(r.totalPaise)}<div className="text-xs text-muted-foreground">due {formatINR(r.balancePaise)}</div></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </Card>}
            </div>
          </div>
        )}
      </AsyncPage>
    </>
  );
}
