'use client';

// The "Uncategorised" tab of Payments Made and Payments Received.
//
// Banking's unmatched statement lines, money out on Payments Made and money in
// on Payments Received, across every bank, cash and card account, each with
// banking's best match (lib/server/services/uncategorised-payments.ts). From a
// line a person either records the payment it was (the payment form opens
// filled with the line's amount, date, reference and account, and saving it
// matches the line), or matches it to a payment already recorded, through
// banking's own match action.
//
// Banking is company-wide: the tab shows only for an admin or someone who sees
// all records, and the server refuses the lines to anyone else.

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Link2, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Money } from '@/components/shared/money';
import { EmptyState } from '@/components/shared/empty-state';
import { LoadingRows } from '@/components/shared/async-state';
import { useSession } from '@/components/layout/session-provider';
import { usePermission } from '@/lib/store/hooks';
import { api, ApiError } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { cn } from '@/lib/utils';

type Kind = 'received' | 'made';
export type PaymentsView = 'all' | 'uncategorised';

interface MatchHint { type: string; id: string; number: string; party: string | null; date: string; amountPaise: number; score: number; reasons: string[] }
interface Line {
  id: string; date: string; bankAccountId: string; bankName: string; bankKind: string; narration: string; reference: string | null;
  amountPaise: number; direction: 'in' | 'out'; best: MatchHint[];
}
interface LinesResponse { lines: Line[]; count: number; totalPaise: number }

/** Said by the panel when a line is matched, so the tab's count follows. */
const CHANGED = 'payments-uncategorised-changed';

const TYPE_LABEL: Record<string, string> = { invoice: 'Invoice', bill: 'Bill', payment: 'Payment', expense: 'Expense', transfer: 'Transfer', journal: 'Journal' };
const fmtDate = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });

/** Whether this person may see banking's lines: an admin, or someone who sees all records, with banking open to their role. */
export function useSeesBanking(): boolean {
  const session = useSession();
  const canBank = usePermission('banking', 'view');
  const u = session?.user;
  return !!u && canBank && (u.role === 'admin' || u.seesAll === true);
}

/** The list's view, kept in ?tab= so the payment form can come back to the Uncategorised tab. */
export function usePaymentsView(): [PaymentsView, (v: PaymentsView) => void] {
  const [view, setViewState] = useState<PaymentsView>('all');
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('tab') === 'uncategorised') setViewState('uncategorised');
  }, []);
  const setView = (v: PaymentsView) => {
    setViewState(v);
    const url = new URL(window.location.href);
    if (v === 'uncategorised') url.searchParams.set('tab', 'uncategorised'); else url.searchParams.delete('tab');
    window.history.replaceState(null, '', url.toString());
  };
  return [view, setView];
}

/** "All payments | Uncategorised (n)", under the page header. Nothing for someone who cannot see banking. */
export function PaymentsUncategorisedTabs({ kind, view, onView }: { kind: Kind; view: PaymentsView; onView: (v: PaymentsView) => void }) {
  const sees = useSeesBanking();
  const counts = useApi<LinesResponse | null>(
    () => (sees ? api.get<LinesResponse>('/api/banking/uncategorised', { direction: kind === 'received' ? 'in' : 'out', limit: 1 }) : Promise.resolve(null)),
    [sees, kind, view],
  );
  // A line matched from the panel takes one off the count at once.
  const refetch = counts.refetch;
  useEffect(() => {
    const on = () => void refetch();
    window.addEventListener(CHANGED, on);
    return () => window.removeEventListener(CHANGED, on);
  }, [refetch]);
  if (!sees) return null;
  const count = counts.data?.count;
  const tab = (v: PaymentsView, label: React.ReactNode, slot?: string) => (
    <button type="button" onClick={() => onView(v)} data-slot={slot} data-active={view === v ? 'true' : 'false'}
      className={cn('-mb-px flex items-center gap-1.5 border-b-2 px-1 pb-2 text-sm transition-colors',
        view === v ? 'border-primary font-medium text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground')}>
      {label}
    </button>
  );
  return (
    <div className="flex items-center gap-6 border-b" role="tablist" data-slot="payments-tabs">
      {tab('all', kind === 'received' ? 'All Payments Received' : 'All Payments Made', 'payments-all-tab')}
      {tab('uncategorised', <>
        Uncategorised
        <Badge variant={count ? 'default' : 'secondary'} className="h-5 min-w-5 px-1.5 text-[11px]" data-slot="payments-uncategorised-count">
          {count ?? '…'}
        </Badge>
      </>, 'payments-uncategorised-tab')}
    </div>
  );
}

/** The lines themselves, with Record as payment and Match on each. */
export function PaymentsUncategorisedPanel({ kind, onChanged }: { kind: Kind; onChanged?: () => void }) {
  const isReceipt = kind === 'received';
  const canCreate = usePermission(isReceipt ? 'sales' : 'purchases', 'create');
  const canMatch = usePermission('banking', 'edit');
  const state = useApi<LinesResponse>(() => api.get('/api/banking/uncategorised', { direction: isReceipt ? 'in' : 'out' }), [kind]);
  const [matching, setMatching] = useState<Line | null>(null);

  const recordHref = (l: Line) => {
    const q = new URLSearchParams({ bank_line: l.id, bank: l.bankAccountId, date: l.date, amount: String(l.amountPaise) });
    if (l.reference || l.narration) q.set('ref', (l.reference || l.narration).slice(0, 100));
    return `${isReceipt ? '/sales/payments/new' : '/purchases/payments/new'}?${q.toString()}`;
  };

  if (state.loading && !state.data) return <LoadingRows rows={4} />;
  if (state.error) return <p className="rounded-md border border-destructive/40 p-4 text-sm text-destructive" data-slot="uncat-error">{state.error}</p>;
  const data = state.data!;
  if (!data.lines.length) {
    return (
      <EmptyState icon={Link2} title="Nothing uncategorised"
        description={isReceipt
          ? 'Every deposit in your bank and cash accounts is matched or categorised.'
          : 'Every withdrawal from your bank and cash accounts is matched or categorised.'} />
    );
  }

  return (
    <div className="space-y-3" data-slot="payments-uncategorised">
      <p className="text-xs leading-relaxed text-muted-foreground">
        <span className="font-medium text-foreground" data-slot="uncat-summary">{data.count} {isReceipt ? 'deposit' : 'withdrawal'}{data.count === 1 ? '' : 's'}</span>{' '}
        (<Money value={data.totalPaise} />) {isReceipt ? 'came into' : 'went out of'} your bank and cash accounts with no{' '}
        {isReceipt ? 'receipt' : 'payment'} against {data.count === 1 ? 'it' : 'them'} yet. Record the {isReceipt ? 'receipt' : 'payment'} each
        one was, or match it to one already recorded; either way Banking shows it matched.
      </p>
      <div className="overflow-x-auto rounded-lg border thin-scroll">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
              <th className="px-3 py-2 text-left font-semibold">Date</th>
              <th className="px-3 py-2 text-left font-semibold">Bank account</th>
              <th className="px-3 py-2 text-left font-semibold">Description / reference</th>
              <th className="px-3 py-2 text-right font-semibold">Amount</th>
              <th className="px-3 py-2 text-left font-semibold">Best match</th>
              <th className="px-3 py-2 text-right font-semibold" />
            </tr>
          </thead>
          <tbody>
            {data.lines.map((l) => {
              const b = l.best[0];
              return (
                <tr key={l.id} className="border-b last:border-0" data-slot="uncat-row" data-line-id={l.id}>
                  <td className="whitespace-nowrap px-3 py-2">{fmtDate(l.date)}</td>
                  <td className="px-3 py-2">{l.bankName}</td>
                  <td className="max-w-[22rem] px-3 py-2">
                    <p className="truncate" title={l.narration}>{l.narration}</p>
                    {l.reference && <p className="text-xs text-muted-foreground">Ref {l.reference}</p>}
                  </td>
                  <td className="px-3 py-2 text-right tabular" data-slot="uncat-amount"><Money value={l.amountPaise} /></td>
                  <td className="px-3 py-2 text-xs" data-slot="uncat-best">
                    {b ? (
                      <span title={b.reasons.join('; ')}>
                        <Badge variant="outline" className="mr-1 text-[10px]">{TYPE_LABEL[b.type] ?? b.type}</Badge>
                        {b.number}{b.party ? ` · ${b.party}` : ''} · <Money value={b.amountPaise} />
                      </span>
                    ) : <span className="text-muted-foreground">No match found</span>}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">
                    <div className="flex justify-end gap-2">
                      {canCreate && (
                        <Button size="sm" asChild data-slot="uncat-record-payment">
                          <Link href={recordHref(l)}>Record as payment</Link>
                        </Button>
                      )}
                      {canMatch && (
                        <Button size="sm" variant="outline" onClick={() => setMatching(l)} data-slot="uncat-match">Match</Button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <MatchDialog line={matching} kind={kind} onClose={() => setMatching(null)}
        onMatched={() => { setMatching(null); void state.refetch(); window.dispatchEvent(new Event(CHANGED)); onChanged?.(); }} />
    </div>
  );
}

interface FoundMatches { best: MatchHint[]; possible: MatchHint[]; results: MatchHint[] | null }

/** Banking's matching for one line, narrowed to payments of this direction already recorded through its account. */
function MatchDialog({ line, kind, onClose, onMatched }: { line: Line | null; kind: Kind; onClose: () => void; onMatched: () => void }) {
  const isReceipt = kind === 'received';
  const found = useApi<FoundMatches | null>(
    () => (line ? api.get<FoundMatches>(`/api/banking/transactions/${line.id}`, { type: 'payment', search: '1' }) : Promise.resolve(null)),
    [line?.id],
  );
  const [busy, setBusy] = useState<string | null>(null);
  const bestIds = new Set((found.data?.best ?? []).filter((c) => c.type === 'payment').map((c) => c.id));
  const payments = (found.data?.results ?? []).filter((c) => c.type === 'payment');

  const match = async (p: MatchHint) => {
    if (!line) return;
    setBusy(p.id);
    try {
      await api.post('/api/banking/transactions', { action: 'match_many', transactionId: line.id, picks: [{ type: 'payment', id: p.id }] });
      toast.success(`Matched to ${p.number}`, { description: 'Banking shows the line matched; nothing new was posted.' });
      onMatched();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Could not match the line.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={!!line} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-2xl" data-slot="uncat-match-dialog">
        <DialogHeader>
          <DialogTitle>Match to a {isReceipt ? 'payment received' : 'payment made'}</DialogTitle>
          <DialogDescription>
            {line && <>{fmtDate(line.date)} · {line.bankName} · <Money value={line.amountPaise} /> · {line.narration}</>}
          </DialogDescription>
        </DialogHeader>
        {found.loading && !found.data ? (
          <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Looking for payments…</div>
        ) : payments.length === 0 ? (
          <p className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground" data-slot="uncat-match-none">
            No {isReceipt ? 'payment received' : 'payment made'} through {line?.bankName} is waiting for a bank line. Use Record as payment instead.
          </p>
        ) : (
          <div className="max-h-[50vh] overflow-y-auto rounded-lg border thin-scroll">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
                  <th className="px-3 py-2 text-left font-semibold">Payment</th>
                  <th className="px-3 py-2 text-left font-semibold">{isReceipt ? 'Customer' : 'Vendor'}</th>
                  <th className="px-3 py-2 text-left font-semibold">Date</th>
                  <th className="px-3 py-2 text-right font-semibold">Amount</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {payments.map((p) => (
                  <tr key={p.id} className="border-b last:border-0" data-slot="uncat-match-option" data-number={p.number}>
                    <td className="px-3 py-2">
                      <span className="font-medium">{p.number}</span>
                      {bestIds.has(p.id) && <Badge className="ml-2 text-[10px]" data-slot="uncat-match-best">Best match</Badge>}
                      <p className="text-[11px] text-muted-foreground">{p.reasons.slice(0, 2).join('; ')}</p>
                    </td>
                    <td className="px-3 py-2">{p.party ?? '—'}</td>
                    <td className="whitespace-nowrap px-3 py-2">{fmtDate(p.date)}</td>
                    <td className="px-3 py-2 text-right"><Money value={p.amountPaise} /></td>
                    <td className="px-3 py-2 text-right">
                      <Button size="sm" onClick={() => void match(p)} disabled={!!busy || p.amountPaise !== line?.amountPaise}
                        title={p.amountPaise !== line?.amountPaise ? 'The amount differs from the bank line: match it in Banking, where the difference can be posted.' : undefined}
                        data-slot="uncat-match-confirm">
                        {busy === p.id ? 'Matching…' : 'Match'}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
