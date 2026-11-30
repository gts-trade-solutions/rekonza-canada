'use client';

// ─────────────────────────────────────────────────────────────────────────────
// A company-wide screen, opened by someone who sees only their own records.
//
// The server refuses the API behind such a screen (403 company_wide,
// lib/server/own-records.ts); that is the control. This is what the person
// reads instead of a raw error: the plain-words reason, and where to go. Two
// ways in: the screens known to add up the whole company (lib/own-reports.ts)
// show the message in place of the page, and any other screen whose data the
// server refuses as company-wide (use-api.ts raises the event) shows it above
// the page.
// ─────────────────────────────────────────────────────────────────────────────

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Lock } from 'lucide-react';
import { useSession } from '@/components/layout/session-provider';
import { COMPANY_WIDE_MESSAGE, isCompanyWideScreen } from '@/lib/own-reports';

export const COMPANY_WIDE_EVENT = 'rekonza:company-wide';

export function CompanyWideMessage() {
  return (
    <div className="mx-auto mt-10 max-w-xl rounded-lg border bg-muted/30 p-6 text-center" data-slot="company-wide-message" role="status">
      <Lock className="mx-auto mb-3 size-7 text-muted-foreground" />
      <h1 className="text-base font-semibold">This screen is for the whole company</h1>
      <p className="mt-2 text-sm text-muted-foreground">{COMPANY_WIDE_MESSAGE}</p>
      <p className="mt-3 text-sm">
        Your own documents and your own reports are in the menu, and in <Link href="/reports" className="text-primary underline">Reports</Link>.
      </p>
    </div>
  );
}

export function CompanyWideGuard({ children }: { children: React.ReactNode }) {
  const session = useSession();
  const pathname = usePathname() ?? '/';
  const restricted = session.user.seesAll === false;
  const [refused, setRefused] = useState(false);

  // A refusal belongs to the screen it happened on: a new screen starts clear.
  useEffect(() => { setRefused(false); }, [pathname]);
  useEffect(() => {
    if (!restricted) return;
    const on = () => setRefused(true);
    window.addEventListener(COMPANY_WIDE_EVENT, on);
    return () => window.removeEventListener(COMPANY_WIDE_EVENT, on);
  }, [restricted]);

  if (restricted && isCompanyWideScreen(pathname)) return <CompanyWideMessage />;
  return (
    <>
      {restricted && refused && <CompanyWideMessage />}
      {children}
    </>
  );
}
