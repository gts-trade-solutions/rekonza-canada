// ─────────────────────────────────────────────────────────────────────────────
// Money utilities. ALL money in the app is integer paise (₹1 = 100 paise).
// No component or service may do raw float arithmetic on money — it goes
// through these helpers. This module is production code (reused post-MVP).
// ─────────────────────────────────────────────────────────────────────────────

import type { Paise } from './types';

/** ₹ rupees (possibly fractional user input) → integer paise, round half-up. */
export function toPaise(rupees: number | string): Paise {
  const n = typeof rupees === 'string' ? parseFloat(rupees || '0') : rupees;
  if (!isFinite(n)) return 0;
  return Math.round(n * 100);
}

/** Integer paise → rupee number (for form fields; display should use formatINR). */
export function toRupees(paise: Paise): number {
  return paise / 100;
}

/** Multiply paise by a percentage, round half-up. e.g. gst = pctOf(taxable, 18) */
export function pctOf(paise: Paise, pct: number): Paise {
  return Math.round((paise * pct) / 100);
}

/** Multiply unit price by quantity (qty may be fractional, e.g. 2.5 KGS). */
export function mulQty(ratePaise: Paise, qty: number): Paise {
  return Math.round(ratePaise * qty);
}

/**
 * Round a total to the nearest whole rupee (Indian invoice convention).
 * Returns the rounded total and the signed round-off delta.
 */
export function roundToRupee(paise: Paise): { rounded: Paise; roundOff: Paise } {
  const rounded = Math.round(paise / 100) * 100;
  return { rounded, roundOff: rounded - paise };
}

// ── The company's currency ───────────────────────────────────────────────────
//
// Amounts are shown in the company's own currency: rupees, with Indian digit
// grouping (₹12,34,567.89), for an Indian company; Canadian dollars
// ($1,234,567.89) for a Canadian one (migration 140). The functions below kept
// their INR names, because some four hundred call sites use them; what they
// print follows the company.
//
//   in the browser   setMoneyLocale(), from the company's settings when they load
//   on the server    a per-request source (lib/server/money-context.ts), set by
//                    route() from the company the request is for, since one
//                    server answers many companies at once
//
// Integer minor units (paise, cents) are the same arithmetic in both.

export interface MoneyLocale { currency: string; locale: string }

export const INDIA_MONEY: MoneyLocale = { currency: 'INR', locale: 'en-IN' };

/** How a company's base currency is written. */
export function moneyLocaleFor(currency: string | null | undefined): MoneyLocale {
  const c = (currency || 'INR').toUpperCase();
  if (c === 'INR') return INDIA_MONEY;
  if (c === 'CAD') return { currency: 'CAD', locale: 'en-CA' };
  if (c === 'USD') return { currency: 'USD', locale: 'en-US' };
  return { currency: c, locale: 'en-CA' };
}

let browserLocale: MoneyLocale = INDIA_MONEY;
let requestLocale: () => MoneyLocale | undefined = () => undefined;

/** The browser's company, once its settings have loaded. */
export function setMoneyLocale(l: MoneyLocale): void {
  browserLocale = l;
}

/** On the server: where the current request's currency comes from (money-context.ts). */
export function setMoneySource(fn: () => MoneyLocale | undefined): void {
  requestLocale = fn;
}

export function moneyLocale(): MoneyLocale {
  return requestLocale() ?? browserLocale;
}

/** The company's currency code: INR, CAD … */
export function baseCurrency(): string {
  return moneyLocale().currency;
}

const formats = new Map<string, Intl.NumberFormat>();
function numberFormat(l: MoneyLocale, digits: 0 | 2): Intl.NumberFormat {
  const key = `${l.locale}|${l.currency}|${digits}`;
  let f = formats.get(key);
  if (!f) {
    f = new Intl.NumberFormat(l.locale, { style: 'currency', currency: l.currency, minimumFractionDigits: digits, maximumFractionDigits: digits });
    formats.set(key, f);
  }
  return f;
}

/** The company's currency sign: ₹, $ … */
export function currencySymbol(): string {
  const l = moneyLocale();
  return numberFormat(l, 0).formatToParts(0).find((p) => p.type === 'currency')?.value ?? l.currency;
}

/** The company's currency by name, as Zoho shows it: "Indian Rupee", "Canadian Dollar". */
export function currencyName(code: string = baseCurrency()): string {
  const names = typeof Intl !== 'undefined' && 'DisplayNames' in Intl ? new Intl.DisplayNames(['en'], { type: 'currency' }) : null;
  const name = names?.of(code);
  return name ? name.replace(/\b\w/g, (m) => m.toUpperCase()) : code;
}

/** ₹12,34,567.89 for an Indian company, $1,234,567.89 for a Canadian one. */
export function formatINR(paise: Paise): string {
  return numberFormat(moneyLocale(), 2).format(paise / 100);
}

/** The same, under the name that says what it does. */
export const formatMoney = formatINR;

/** ₹12,34,568 — for dashboards/tiles where paise are noise. */
export function formatINRWhole(paise: Paise): string {
  return numberFormat(moneyLocale(), 0).format(paise / 100);
}

/** Compact: ₹12.3L / ₹1.2Cr in India; $12.3K / $1.2M elsewhere — for tiles and charts. */
export function formatINRCompact(paise: Paise): string {
  const r = Math.abs(paise) / 100;
  const sign = paise < 0 ? '-' : '';
  const sym = currencySymbol();
  if (moneyLocale().currency === 'INR') {
    if (r >= 1_00_00_000) return `${sign}${sym}${(r / 1_00_00_000).toFixed(2)}Cr`;
    if (r >= 1_00_000) return `${sign}${sym}${(r / 1_00_000).toFixed(2)}L`;
    if (r >= 1_000) return `${sign}${sym}${(r / 1_000).toFixed(1)}K`;
    return `${sign}${sym}${r.toFixed(0)}`;
  }
  if (r >= 1_000_000_000) return `${sign}${sym}${(r / 1_000_000_000).toFixed(2)}B`;
  if (r >= 1_000_000) return `${sign}${sym}${(r / 1_000_000).toFixed(2)}M`;
  if (r >= 1_000) return `${sign}${sym}${(r / 1_000).toFixed(1)}K`;
  return `${sign}${sym}${r.toFixed(0)}`;
}

// ── Always rupees ───────────────────────────────────────────────────────────
// The app's own subscription and AI credits are priced and charged in rupees
// (Razorpay), whatever the company's country: these never follow the company.
export const RUPEE = '₹';
/** ₹12,34,567.89, always. */
export function formatRupees(paise: Paise): string {
  return numberFormat(INDIA_MONEY, 2).format(paise / 100);
}
/** ₹12,34,568, always. */
export function formatRupeesWhole(paise: Paise): string {
  return numberFormat(INDIA_MONEY, 0).format(paise / 100);
}

/** Sum an array of paise values safely. */
export function sumPaise(values: Paise[]): Paise {
  return values.reduce((a, b) => a + b, 0);
}
