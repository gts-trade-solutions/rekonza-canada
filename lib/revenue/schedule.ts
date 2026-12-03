// ─────────────────────────────────────────────────────────────────────────────
// Revenue recognized over time (migration 145): a service given from one day
// to another earns its revenue evenly over those days (ASC 606-10-25-27,
// IFRS 15.35, ASPE 3400), so each month takes the share of its days. The
// last month takes what the rounding left, so the months add up to the
// amount exactly.
// ─────────────────────────────────────────────────────────────────────────────

export interface RevenueLine {
  /** yyyy-mm. */
  period: string;
  /** The day the month's share is recognized: the month's last day, or the service's last day. */
  recognizeOn: string;
  days: number;
  amountCents: number;
}

const DAY = 86_400_000;
const t = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** What is wrong with a recognition period, in the form's words; null when nothing is. */
export function revenuePeriodProblem(start: string, end: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return 'Give the first and the last day of the service.';
  if (end < start) return 'The service cannot end before it starts.';
  if ((t(end) - t(start)) / DAY > 366 * 10) return 'Recognize over ten years at most.';
  return null;
}

export function revenueLines(amountCents: number, start: string, end: string): RevenueLine[] {
  const problem = revenuePeriodProblem(start, end);
  if (problem) throw new Error(problem);
  const total = Math.round((t(end) - t(start)) / DAY) + 1;
  const out: RevenueLine[] = [];
  let cursor = start;
  let given = 0;
  while (cursor <= end) {
    const [y, m] = cursor.split('-').map(Number);
    const monthEnd = iso(Date.UTC(y, m, 0));
    const until = monthEnd < end ? monthEnd : end;
    const days = Math.round((t(until) - t(cursor)) / DAY) + 1;
    const last = until === end;
    const amount = last ? amountCents - given : Math.round((amountCents * days) / total);
    given += amount;
    out.push({ period: cursor.slice(0, 7), recognizeOn: until, days, amountCents: amount });
    cursor = iso(t(until) + DAY);
  }
  return out;
}
