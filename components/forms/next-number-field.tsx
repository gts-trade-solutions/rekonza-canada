'use client';

// The number box of a new document's form, filled with the number the save will
// give it, as Zoho Books shows it (the client's query list, item 3: "Service
// Invoice Number not auto filled"). The number is peeked, never taken
// (GET /api/numbering/next, services/numbering.ts peekNextNumber): an abandoned
// form leaves no gap in the series. So two people raising the same kind of
// document at once may both see the same number; the first to save keeps it,
// and the line under the box says so.
//
// The box is editable only where the save accepts a typed number (a tax
// invoice); everywhere else it is read-only, because the series alone numbers
// the document. An edit keeps the number the document already has.

import { useApi } from '@/lib/api/use-api';
import { api } from '@/lib/api/client';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

export type NextNumberKind =
  | 'invoice' | 'debit-note' | 'estimate' | 'sales-order' | 'challan' | 'credit-note'
  | 'purchase-order' | 'vendor-credit' | 'goods-receipt'
  | 'retainer' | 'payment-received' | 'payment-made' | 'bill' | 'expense' | 'journal';

export interface NextNumberAnswer { kind: NextNumberKind; number: string; editable: boolean; scope: 'branch' | 'org' | 'journal' }

export const NEXT_NUMBER_HINT = 'Assigned on save if someone else takes this one first';

const localToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

/**
 * The next number of a series, for a new document; null while it loads, or when
 * `kind` is null (an edit, which keeps its own number).
 */
export function useNextNumber(q: { kind: NextNumberKind | null; date?: string; branchId?: string | number | null; voucherTypeId?: string | number | null }) {
  // Today's date is left out of the question, so the online demo's recording answers it on any day.
  const date = q.date && q.date !== localToday() ? q.date : undefined;
  const branchId = q.branchId ? String(q.branchId) : undefined;
  const voucherTypeId = q.voucherTypeId ? String(q.voucherTypeId) : undefined;
  const state = useApi<NextNumberAnswer | null>(
    () => (q.kind ? api.get<NextNumberAnswer>('/api/numbering/next', { kind: q.kind, date, branchId, voucherTypeId }) : Promise.resolve(null)),
    [q.kind, date, branchId, voucherTypeId],
  );
  return { next: state.data, loading: state.loading, error: state.error };
}

/** The line under a new document's number box. */
export function NextNumberHint({ className }: { className?: string }) {
  return <span data-slot="next-number-hint" className={cn('text-[11px] text-muted-foreground', className)}>{NEXT_NUMBER_HINT}</span>;
}

/**
 * The number box itself. `existing` is an edited document's own number (shown,
 * read-only, no hint; '' while it loads). `value`/`onChange` carry a typed number where the series
 * allows one; an empty value means "the next in the series".
 */
export function NextNumberField({
  kind, date, branchId, voucherTypeId, existing, value, onChange, className, hint = true,
}: {
  kind: NextNumberKind;
  date?: string;
  branchId?: string | number | null;
  voucherTypeId?: string | number | null;
  existing?: string | null;
  value?: string;
  onChange?: (v: string) => void;
  className?: string;
  hint?: boolean;
}) {
  const { next } = useNextNumber({ kind: existing != null ? null : kind, date, branchId, voucherTypeId });
  if (existing != null) return <Input value={existing} readOnly className={cn('font-mono', className)} data-slot="doc-number-next" />;
  const editable = !!next?.editable && !!onChange;
  return (
    <div className="space-y-1">
      <Input
        value={(editable && value) || next?.number || ''}
        readOnly={!editable}
        onChange={editable ? (e) => onChange!(e.target.value) : undefined}
        placeholder={next ? undefined : 'Loading the next number…'}
        className={cn('font-mono', !editable && 'bg-muted/40', className)}
        data-slot="doc-number-next"
        data-next-number={next?.number ?? ''}
        aria-label="Next number in the series"
      />
      {hint && <NextNumberHint className="block" />}
    </div>
  );
}
