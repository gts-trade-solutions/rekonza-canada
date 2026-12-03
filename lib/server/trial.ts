import 'server-only';
// ─────────────────────────────────────────────────────────────────────────────
// A company on trial (migration 160): the last day it may post or change
// anything. Past it, the company is read-only: every request that writes
// is refused with code 'trial_ended', and the screens say so. Reads, exports
// and signing in carry on, so nobody loses sight of their own books.
//
// The date is kept for a minute per company, as the currency is
// (money-context.ts), so the gate costs nothing on most requests.
// ─────────────────────────────────────────────────────────────────────────────
import { db, type Executor } from './db';
import { ApiError } from './http';

const TTL_MS = 60_000;
const cache = new Map<number, { at: number; until: string | null }>();

/** The last day of the company's trial (yyyy-mm-dd), or null when it is not on trial. */
export async function trialUntil(orgId: number, ex: Executor = db): Promise<string | null> {
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.until;
  const row = await ex.selectFrom('organizations').select('trial_until').where('id', '=', orgId).executeTakeFirst();
  const until = row?.trial_until ? String(row.trial_until).slice(0, 10) : null;
  cache.set(orgId, { at: Date.now(), until });
  return until;
}

export function forgetTrial(orgId: number): void {
  cache.delete(orgId);
}

/** Today in the company's own day: UTC is close enough for a date that ends a trial. */
const today = () => new Date().toISOString().slice(0, 10);

/** What the session tells the screens: the end date, the days left (negative once over), and whether it is over. */
export function trialState(until: string | null): { until: string; daysLeft: number; ended: boolean } | null {
  if (!until) return null;
  const daysLeft = Math.round((Date.parse(until) - Date.parse(today())) / 86_400_000);
  return { until, daysLeft, ended: daysLeft < 0 };
}

/** Writes allowed once a trial is over: signing out, one's own password and two-step, reading notifications. */
const STILL_ALLOWED = /^\/api\/(auth|notifications)(\/|$)/;

/** Refuse a write to a company whose trial is over. */
export async function assertTrialOpen(orgId: number, method: string, path: string): Promise<void> {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
  if (STILL_ALLOWED.test(path)) return;
  const state = trialState(await trialUntil(orgId));
  if (!state?.ended) return;
  throw new ApiError(
    402,
    `The trial ended on ${state.until}. The books are open to read and export, but nothing can be posted or changed until the subscription is set up.`,
    'trial_ended',
  );
}
