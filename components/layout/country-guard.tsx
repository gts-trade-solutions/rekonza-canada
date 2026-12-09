'use client';

// ─────────────────────────────────────────────────────────────────────────────
// A screen that belongs to the other country's books, opened by URL.
//
// The menu already offers a company only its own country's screens
// (nav-config.ts). A bookmark or a typed link can still reach India's GST
// returns from a Canadian company, or Canada's pre-authorized debits from an
// Indian one; this says so in plain words and points to the company's own
// screen, in place of a page whose rules do not apply.
// ─────────────────────────────────────────────────────────────────────────────

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Globe } from 'lucide-react';
import { useSession } from '@/components/layout/session-provider';
import { foreignScreen } from './nav-config';

const NAME = { IN: 'India', CA: 'Canada' } as const;

export function CountryGuard({ children }: { children: React.ReactNode }) {
  const session = useSession();
  const pathname = usePathname() ?? '/';
  const country = session.org?.country === 'CA' ? 'CA' : 'IN';
  const foreign = foreignScreen(pathname, country);
  if (!foreign) return <>{children}</>;
  return (
    <div className="mx-auto mt-10 max-w-xl rounded-lg border bg-muted/30 p-6 text-center" data-slot="country-guard" role="status">
      <Globe className="mx-auto mb-3 size-7 text-muted-foreground" />
      <h1 className="text-base font-semibold">This screen is for companies in {NAME[foreign.other]}</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        {session.org?.name ?? 'This company'} keeps its books in {NAME[country]}, so {NAME[foreign.other]}&rsquo;s rules on this screen do not apply to it.
      </p>
      <p className="mt-3 text-sm">
        {foreign.instead
          ? <>Your own is <Link href={foreign.instead.href} className="text-primary underline">{foreign.instead.label}</Link>.</>
          : <>Everything that applies to you is in the menu.</>}
      </p>
    </div>
  );
}
