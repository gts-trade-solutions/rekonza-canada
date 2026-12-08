'use client';

// Settings → Integrations for a Canadian company.
//
// India's panels (the e-invoice and e-way bill portals, GSTN returns, Razorpay
// in rupees) mean nothing to a company with a business number and dollar
// books, so they are not shown to one. What a Canadian company exchanges with
// its bank, the CRA and Service Canada works by file, with nothing to connect:
// this card says what, and where each one is.

import Link from 'next/link';
import { FileDown, FileUp } from 'lucide-react';
import { Card } from '@/components/ui/card';

const ROUTES: { name: string; what: string; href: string; where: string; dir: 'in' | 'out' }[] = [
  {
    name: 'Bank statements',
    what: 'CSV, Excel, OFX/QFX, QIF, CAMT.053 or MT940, as your bank gives it, or forwarded by email to the account’s own statement address. Duplicates are kept out, and your bank rules run on each line.',
    href: '/banking/imports', where: 'Banking → Import statements', dir: 'in',
  },
  {
    name: 'Pre-authorized debits',
    what: 'A CPA-005 debit file for your bank, under Payments Canada Rule H1, from the customers who signed a PAD agreement.',
    href: '/sales/pad', where: 'Sales → Pre-authorized debits', dir: 'out',
  },
  {
    name: 'Paying vendors by EFT',
    what: 'A CPA-005 credit file from a payment batch, with each vendor’s institution, transit and account numbers.',
    href: '/purchases/payment-batches', where: 'Purchases → Payment batches', dir: 'out',
  },
  {
    name: 'T4 and Record of Employment',
    what: 'T4 XML for the CRA’s Internet file transfer, and the ROE Web file for Service Canada.',
    href: '/payroll/canada?tab=t4', where: 'Payroll → T4 slips, Record of Employment', dir: 'out',
  },
  {
    name: 'T5018 and NR4',
    what: 'XML for the CRA’s Internet file transfer: subcontractor payments, and Part XIII tax held back from non-residents.',
    href: '/tax-returns', where: 'Tax Returns', dir: 'out',
  },
];

export function CanadaConnections() {
  return (
    <Card className="p-4" data-slot="ca-connections">
      <h3 className="text-sm font-semibold">Works without connecting anything</h3>
      <p className="mt-1 max-w-prose text-xs leading-relaxed text-muted-foreground">
        A Canadian company exchanges these with its bank, the CRA and Service Canada as files. There is no account to link and no key to store: download the file, and upload it where it goes.
      </p>
      <ul className="mt-3 divide-y">
        {ROUTES.map((r) => {
          const Icon = r.dir === 'in' ? FileUp : FileDown;
          return (
            <li key={r.name} className="flex items-start gap-3 py-2.5" data-slot="ca-connection">
              <div className="rounded-lg bg-muted p-2"><Icon className="size-4 text-muted-foreground" /></div>
              <div className="min-w-0 flex-1">
                <p className="font-medium">{r.name}</p>
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{r.what}</p>
              </div>
              <Link href={r.href} className="shrink-0 text-xs text-link hover:underline">{r.where}</Link>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
