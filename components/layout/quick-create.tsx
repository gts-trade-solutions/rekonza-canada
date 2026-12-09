'use client';

import { useRouter } from 'next/navigation';
import {
  CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList,
} from '@/components/ui/command';
import { ALL_NAV_ITEMS } from './nav-config';
import { useSession } from './session-provider';
import { isCompanyWideScreen } from '@/lib/own-reports';
import {
  Banknote, FileText, Receipt, Wallet, CreditCard, Users, Building2, Split, BookOpen,
} from 'lucide-react';

/*
  Every href here must be a real route. Expenses, vendors and manual journals
  are created from a dialog on their list page, so they link to the list — not
  to a /new route that does not exist.
*/
const CREATE_ACTIONS = [
  { label: 'New Invoice', href: '/sales/invoices/new', icon: Receipt },
  { label: 'New Bill', href: '/purchases/bills/new', icon: FileText },
  { label: 'Record Payment Received', href: '/sales/payments/new', icon: Wallet },
  { label: 'Record Payment Made', href: '/purchases/payments/new', icon: Banknote },
  { label: 'Record Expense', href: '/purchases/expenses', icon: CreditCard },
  { label: 'New Customer', href: '/sales/customers/new', icon: Users },
  { label: 'New Vendor', href: '/purchases/vendors', icon: Building2 },
  { label: 'New Estimate', href: '/sales/estimates', icon: FileText },
  { label: 'New Manual Journal', href: '/accountant/journals', icon: BookOpen },
  { label: 'Reconcile Bank', href: '/banking/reconcile', icon: Split },
];

export function QuickCreate({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const router = useRouter();
  const go = (href: string) => {
    onOpenChange(false);
    router.push(href);
  };

  // Someone who sees only their own records is not offered the company-wide
  // screens (lib/own-reports.ts), as the sidebar does not offer them.
  const session = useSession();
  const restricted = session.user?.seesAll === false;
  // Only this company's country's screens, as the sidebar (India's GSTR-1 and
  // Form 16 are not a Canadian company's, nor Canada's GST/HST return an
  // Indian one's). Both payrolls have Expense Claims at one address: offered once.
  const country = session.org?.country ?? 'IN';
  const seen = new Set<string>();
  const allPages = ALL_NAV_ITEMS
    .filter((i) => (!i.country || i.country === country) && (!restricted || !isCompanyWideScreen(i.href)))
    .filter((i) => (seen.has(i.href) ? false : (seen.add(i.href), true)))
    .map((i) => (i.group ? { ...i, label: `${i.group} › ${i.label}` } : i));
  const actions = CREATE_ACTIONS.filter((a) => !restricted || !isCompanyWideScreen(a.href));

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange}>
      <CommandInput placeholder="Create something or jump to a screen…" />
      <CommandList>
        <CommandEmpty>No matches.</CommandEmpty>
        <CommandGroup heading="Create">
          {actions.map((a) => (
            <CommandItem key={a.href} onSelect={() => go(a.href)}>
              <a.icon className="mr-2 size-4" />
              {a.label}
            </CommandItem>
          ))}
        </CommandGroup>
        <CommandGroup heading="Go to">
          {allPages.map((p) => (
            <CommandItem key={p.href} onSelect={() => go(p.href)}>
              <p.icon className="mr-2 size-4" />
              {p.label}
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
