import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Which country's taxes a company keeps (migration 140), and for a Canadian
// company what it is registered to collect: the GST/HST (its Business Number,
// on its branch where an Indian branch keeps a GSTIN) and any province's PST,
// RST or QST. An Indian company's answer is always { country: 'IN' } and
// changes nothing it does.
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor } from '../db';
import { isProvince } from '../../tax/canada';
import { roundToRupee } from '../../money';

export type Country = 'IN' | 'CA';

export interface TaxProfile {
  country: Country;
  /** Registered for the GST/HST (Canada) or GST (India): regular, not unregistered. */
  gstRegistered: boolean;
  /** Canada: the provinces whose PST/RST/QST it collects, with its number there. */
  provincialRegistrations: Record<string, string>;
  filingFrequency: 'monthly' | 'quarterly' | 'annual';
  baseCurrency: string;
}

export function readProvincialRegistrations(raw: unknown): Record<string, string> {
  const v = typeof raw === 'string' ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : raw;
  if (!v || typeof v !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, n] of Object.entries(v as Record<string, unknown>)) {
    if (isProvince(k) && typeof n === 'string' && n.trim()) out[k] = n.trim();
  }
  return out;
}

export async function taxProfile(ex: Executor, orgId: number): Promise<TaxProfile> {
  const o = await ex
    .selectFrom('organizations')
    .select(['country', 'gst_registration_type', 'provincial_registrations', 'gst_filing_frequency', 'base_currency'])
    .where('id', '=', orgId)
    .executeTakeFirst();
  return {
    country: o?.country === 'CA' ? 'CA' : 'IN',
    gstRegistered: (o?.gst_registration_type ?? 'regular') !== 'unregistered',
    provincialRegistrations: readProvincialRegistrations(o?.provincial_registrations),
    filingFrequency: (o?.gst_filing_frequency ?? 'monthly') as TaxProfile['filingFrequency'],
    baseCurrency: o?.base_currency ?? 'INR',
  };
}

export async function isCanadian(ex: Executor, orgId: number): Promise<boolean> {
  const o = await ex.selectFrom('organizations').select(['country']).where('id', '=', orgId).executeTakeFirst();
  return o?.country === 'CA';
}

/**
 * The company's own currency: INR for an Indian company, CAD for a Canadian
 * one. A document in it is a home-currency document; one in any other is
 * foreign and carries its rate.
 */
export async function homeCurrency(ex: Executor, orgId: number): Promise<string> {
  const o = await ex.selectFrom('organizations').select(['base_currency']).where('id', '=', orgId).executeTakeFirst();
  return (o?.base_currency || 'INR').toUpperCase();
}

/**
 * A document's total as the company's documents carry it: India's rounded to
 * the rupee (the round-off shown and posted), Canada's to the cent, as its
 * invoices are (services/sales.ts) and as the forms show them.
 */
export async function roundedTotal(ex: Executor, orgId: number, paise: number): Promise<{ rounded: number; roundOff: number }> {
  if (await isCanadian(ex, orgId)) return { rounded: paise, roundOff: 0 };
  return roundToRupee(paise);
}
