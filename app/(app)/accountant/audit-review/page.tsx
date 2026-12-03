'use client';

// The audit trail read for what deserves a second look (stage 6): the rules'
// findings for a period, most serious first, each with its entries, and a
// written review, by an AI model that never sees a name, or by the rules
// (lib/server/analytics/audit-review.ts).

import { useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Sparkles } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { cn } from '@/lib/utils';

type Severity = 'high' | 'medium' | 'low';
interface Finding {
  kind: string; severity: Severity; title: string; why: string; userId: string | null; user: string | null; count: number;
  examples: { id: string; at: string; action: string; target: string; detail: string | null }[];
}
interface Review {
  from: string; to: string; timeZone: string; findings: Finding[];
  summary: { rows: number; people: number; high: number; medium: number; low: number }; ai: { mode: 'openai' | 'rules' };
}

const SEVERITY: Record<Severity, { label: string; cls: string }> = {
  high: { label: 'Look first', cls: 'border-destructive/40 text-destructive' },
  medium: { label: 'Worth a look', cls: 'border-amber-500/50 text-amber-700 dark:text-amber-400' },
  low: { label: 'For the record', cls: 'text-muted-foreground' },
};
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');

export default function AuditReviewPage() {
  const [range, setRange] = useState<{ from?: string; to?: string }>({});
  const data = useApi(() => api.get<Review>('/api/audit-review', range), [range.from, range.to]);
  const [written, setWritten] = useState<{ by: 'ai' | 'rules'; text: string; note: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const d = data.data;
  const write = async () => {
    setBusy(true);
    try { setWritten(await api.post<{ by: 'ai' | 'rules'; text: string; note: string }>('/api/audit-review', { action: 'written', from: d?.from, to: d?.to })); } catch (e) { toast.error('No review', { description: errorText(e) }); } finally { setBusy(false); }
  };
  const when = (iso: string) => new Date(iso).toLocaleString(undefined, { timeZone: d?.timeZone, dateStyle: 'medium', timeStyle: 'short' });
  return (
    <div className="space-y-4" data-slot="audit-review-page">
      <div>
        <h1 className="text-[22px] font-semibold">Audit Trail Review</h1>
        <p className="max-w-3xl text-[13px] text-muted-foreground">
          The audit trail read for what an auditor looks for: work at night or at weekends, many deletions and voids, documents made and then undone,
          approvals of one&apos;s own work, changes to access and controls, bulk exports and failed sign-ins. Each is a pattern worth a look, not a wrong.
          Journal-level checks (round sums, backdating, Benford&apos;s law) are on <Link className="text-link hover:underline" href="/analytics/risk">Risk &amp; Anomalies</Link>.
        </p>
      </div>
      <Card className="flex flex-wrap items-end gap-4 p-4 text-[13px]">
        <label className="space-y-1">
          <span className="block text-[11px] font-medium uppercase tracking-wide text-muted-foreground">From</span>
          <Input type="date" className="h-9 w-40" value={range.from ?? d?.from ?? ''} onChange={(e) => { setRange({ ...range, from: e.target.value }); setWritten(null); }} />
        </label>
        <label className="space-y-1">
          <span className="block text-[11px] font-medium uppercase tracking-wide text-muted-foreground">To</span>
          <Input type="date" className="h-9 w-40" value={range.to ?? d?.to ?? ''} onChange={(e) => { setRange({ ...range, to: e.target.value }); setWritten(null); }} />
        </label>
        {d && (
          <p className="text-[12.5px] text-muted-foreground" data-slot="audit-review-summary">
            {d.summary.rows} entries by {d.summary.people} {d.summary.people === 1 ? 'person' : 'people'}, read in {d.timeZone.replace('_', ' ')} time ·{' '}
            <span className="text-destructive">{d.summary.high} to look at first</span> · {d.summary.medium} worth a look · {d.summary.low} for the record
          </p>
        )}
        <Button className="ml-auto gap-1.5" disabled={busy || !d} onClick={() => void write()} data-slot="audit-review-write">
          <Sparkles className="size-3.5" />{busy ? 'Writing…' : d?.ai.mode === 'openai' ? 'Write the review (AI)' : 'Write the review'}
        </Button>
      </Card>
      {written && (
        <Card className="space-y-2 p-4" data-slot="audit-review-written" data-by={written.by}>
          <p className="whitespace-pre-line text-[13px] leading-relaxed">{written.text}</p>
          <p className="text-[11.5px] text-muted-foreground">{written.note}</p>
        </Card>
      )}
      {d && (
        <div className="space-y-2" data-slot="audit-review-findings">
          {d.findings.map((f, i) => (
            <Card key={`${f.kind}-${f.userId}-${i}`} className="space-y-2 p-4" data-slot="audit-finding" data-kind={f.kind} data-severity={f.severity}>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline" className={cn('text-[10px]', SEVERITY[f.severity].cls)}>{SEVERITY[f.severity].label}</Badge>
                <span className="text-[13.5px] font-medium">{f.title}</span>
              </div>
              <p className="text-[12.5px] text-muted-foreground">{f.why}</p>
              <ul className="space-y-0.5 text-[12px]">
                {f.examples.map((e) => (
                  <li key={e.id} className="flex flex-wrap gap-x-2"><span className="tabular text-muted-foreground">{when(e.at)}</span><span className="font-medium">{e.action}</span><span>{e.target}</span>{e.detail && <span className="text-muted-foreground">· {e.detail}</span>}</li>
                ))}
                {f.count > f.examples.length && <li className="text-muted-foreground">and {f.count - f.examples.length} more in the <Link className="text-link hover:underline" href="/accountant/audit-trail">audit trail</Link></li>}
              </ul>
            </Card>
          ))}
          {!d.findings.length && <Card className="p-6 text-center text-[13px] text-muted-foreground">Nothing stood out in this period.</Card>}
        </div>
      )}
    </div>
  );
}
