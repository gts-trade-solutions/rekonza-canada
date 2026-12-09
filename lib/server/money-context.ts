import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Each request's currency (lib/money.ts). One server answers many companies at
// once, Indian and Canadian, so the currency an amount is written in cannot be
// a module-wide setting: route() runs every request inside withMoney() with
// its company's, and formatINR() and friends read it from here.
//
// Outside a request (the scheduler, scripts) nothing is set and amounts are
// written in rupees, as before, unless the caller wraps its work in
// withOrgMoney().
// ─────────────────────────────────────────────────────────────────────────────

import { AsyncLocalStorage } from 'node:async_hooks';
import { moneyLocaleFor, setMoneySource, type MoneyLocale } from '../money';
import { setFyStartSource } from '../date-range';
import { db } from './db';

/** The company's currency, and the month its fiscal year starts (document numbers carry the year: services/sales.ts fyLabelFor). */
type OrgLocale = MoneyLocale & { fyStartMonth?: number };
const store = new AsyncLocalStorage<OrgLocale>();
setMoneySource(() => store.getStore());
// The date filters' "this financial year" is the request's company's year too (lib/date-range.ts).
setFyStartSource(() => store.getStore()?.fyStartMonth);

export function withMoney<T>(locale: OrgLocale, fn: () => T): T {
  return store.run(locale, fn);
}

// A company's currency changes almost never; read it once a minute at most.
const cache = new Map<number, { at: number; locale: OrgLocale }>();
const TTL_MS = 60_000;

export async function orgMoneyLocale(orgId: number): Promise<OrgLocale> {
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.locale;
  const row = await db.selectFrom('organizations').select(['base_currency', 'fiscal_year_start_month']).where('id', '=', orgId).executeTakeFirst();
  const locale: OrgLocale = { ...moneyLocaleFor(row?.base_currency), fyStartMonth: Number(row?.fiscal_year_start_month ?? 4) || 4 };
  cache.set(orgId, { at: Date.now(), locale });
  return locale;
}

/**
 * The month the request's company starts its fiscal year: April for an
 * Indian company, January for a Canadian one (migration 140). Outside a
 * request (tests, scripts), India's April.
 */
export function currentFyStartMonth(): number {
  return store.getStore()?.fyStartMonth ?? 4;
}

/** Forget a company's cached currency (after its settings change). */
export function forgetOrgMoney(orgId: number): void {
  cache.delete(orgId);
}

/** Run work for a company outside a request (jobs, scripts) in its currency. */
export async function withOrgMoney<T>(orgId: number, fn: () => Promise<T>): Promise<T> {
  return withMoney(await orgMoneyLocale(orgId), fn);
}
