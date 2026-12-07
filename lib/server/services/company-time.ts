import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// The company's own clock (migration 161). Every timestamp is kept in UTC; what
// "night", "the weekend" and "today" mean is a matter of where the company
// works. A company names its zone in Settings → Organization Profile; one that
// has not is taken to be in its country, and for Canada in the province of its
// primary branch (Toronto for Ontario and Quebec, Vancouver for BC, and so on).
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor } from '../db';

export { TIMEZONES } from '../../timezones';

const BY_PROVINCE: Record<string, string> = {
  BC: 'America/Vancouver', AB: 'America/Edmonton', SK: 'America/Regina', MB: 'America/Winnipeg', ON: 'America/Toronto', QC: 'America/Toronto',
  NB: 'America/Moncton', NS: 'America/Halifax', PE: 'America/Halifax', NL: 'America/St_Johns', YT: 'America/Whitehorse', NT: 'America/Yellowknife', NU: 'America/Iqaluit',
};

/** Whether the runtime knows the zone: a name Intl refuses is no zone. */
export function isValidTimezone(tz: string | null | undefined): tz is string {
  if (!tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-CA', { timeZone: tz }); return true; } catch { return false; }
}

/** The zone a company gets when it has named none: its country's, by its province for Canada. */
export function defaultTimezone(country: string | null | undefined, province: string | null | undefined): string {
  if (country === 'CA') return BY_PROVINCE[(province ?? '').toUpperCase()] ?? 'America/Toronto';
  return 'Asia/Kolkata';
}

/** The company's zone: the one it named, else the default for where it is. */
export async function orgTimezone(ex: Executor, orgId: number): Promise<string> {
  const org = await ex.selectFrom('organizations as o')
    .leftJoin('branches as b', (j) => j.onRef('b.org_id', '=', 'o.id').on('b.is_primary', '=', 1))
    .select(['o.timezone', 'o.country', 'b.state_code']).where('o.id', '=', orgId).executeTakeFirst();
  if (org?.timezone && isValidTimezone(org.timezone)) return org.timezone;
  return defaultTimezone(org?.country, org?.state_code);
}

export interface LocalParts {
  /** yyyy-mm-dd in the zone. */
  date: string;
  hour: number;
  minute: number;
  /** 0 Sunday … 6 Saturday. */
  weekday: number;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** An instant as the clock on the wall in the zone reads it. */
export function localParts(at: Date | string | number, tz: string): LocalParts {
  const d = at instanceof Date ? at : new Date(at);
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' });
  const parts = Object.fromEntries(fmt.formatToParts(d).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    weekday: Math.max(0, WEEKDAYS.indexOf(parts.weekday)),
  };
}

/** The weekday of a plain date (yyyy-mm-dd), zone-free: 0 Sunday … 6 Saturday. */
export function weekdayOf(ymd: string): number {
  return new Date(`${ymd}T00:00:00Z`).getUTCDay();
}

export const isWeekend = (weekday: number) => weekday === 0 || weekday === 6;
