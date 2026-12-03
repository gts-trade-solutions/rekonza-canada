// ─────────────────────────────────────────────────────────────────────────────
// Canadian sales taxes, for a company whose country is Canada (migration 140).
//
// Every supply made in Canada carries the GST, a federal 5%, unless it is
// zero-rated or exempt. Five provinces have harmonized their tax with it into a
// single HST, collected by the CRA with the GST. Three others charge their own
// provincial sales tax on top of the GST (British Columbia's PST, Manitoba's
// RST, Saskatchewan's PST), and Quebec charges its QST on top of the GST. The
// territories and Alberta charge the GST alone.
//
// Which province's tax applies is the place of supply: for goods, where they
// are delivered; for a service, where the customer is (the GST/HST place-of-
// supply rules, Excise Tax Act Schedule IX). It is worked out exactly as the
// Indian place of supply is (lib/tax/gst.ts placeOfSupplyFor): bill-to for a
// service, ship-to for goods.
//
// The taxes sit in the columns every document already has:
//   cgst   the GST (federal 5%)
//   sgst   the PST, RST or QST (provincial)
//   igst   the HST (single, harmonized)
// and a line's rate is the combined one (13, 12, 14.975 …): the province on
// the document says how it splits (caSplit). That keeps a saved document
// self-describing: its place of supply and its line rates give back each tax.
// ─────────────────────────────────────────────────────────────────────────────

export type Province = 'AB' | 'BC' | 'MB' | 'NB' | 'NL' | 'NS' | 'NT' | 'NU' | 'ON' | 'PE' | 'QC' | 'SK' | 'YT';

/** The place of supply of a supply to someone outside Canada (an export): the code the Indian book uses for "Foreign Country". */
export const OUTSIDE_CANADA = '96';

export const PROVINCES: { code: Province; name: string }[] = [
  { code: 'AB', name: 'Alberta' },
  { code: 'BC', name: 'British Columbia' },
  { code: 'MB', name: 'Manitoba' },
  { code: 'NB', name: 'New Brunswick' },
  { code: 'NL', name: 'Newfoundland and Labrador' },
  { code: 'NS', name: 'Nova Scotia' },
  { code: 'NT', name: 'Northwest Territories' },
  { code: 'NU', name: 'Nunavut' },
  { code: 'ON', name: 'Ontario' },
  { code: 'PE', name: 'Prince Edward Island' },
  { code: 'QC', name: 'Quebec' },
  { code: 'SK', name: 'Saskatchewan' },
  { code: 'YT', name: 'Yukon' },
];

const PROVINCE_NAMES = new Map(PROVINCES.map((p) => [p.code, p.name]));

export function isProvince(code: string | null | undefined): code is Province {
  return !!code && PROVINCE_NAMES.has(code as Province);
}

export function provinceName(code: string | null | undefined): string {
  if (code === OUTSIDE_CANADA) return 'Outside Canada';
  return (code && PROVINCE_NAMES.get(code as Province)) || code || '';
}

/** The provincial tax a province charges on top of the GST, by its own name. */
export type ProvincialTax = 'PST' | 'RST' | 'QST';
const PROVINCIAL_TAX: Partial<Record<Province, ProvincialTax>> = { BC: 'PST', MB: 'RST', SK: 'PST', QC: 'QST' };

export function provincialTaxName(province: string | null | undefined): ProvincialTax | null {
  return (province && PROVINCIAL_TAX[province as Province]) || null;
}

interface DatedRates {
  from: string;
  /** The province's harmonized rate (GST included), when it has one. */
  hst?: number;
  /** Its own sales tax, charged on top of the GST. */
  pst?: number;
}

/** The federal GST: 5% since 1 January 2008 (6% from 1 July 2006, 7% before). */
const GST: { from: string; pct: number }[] = [
  { from: '1991-01-01', pct: 7 },
  { from: '2006-07-01', pct: 6 },
  { from: '2008-01-01', pct: 5 },
];

// Each province's rates since the 2010 harmonizations, newest last. A date
// before the first entry takes the first entry.
const PROVINCE_RATES: Record<Province, DatedRates[]> = {
  AB: [{ from: '2008-01-01' }],
  NT: [{ from: '2008-01-01' }],
  NU: [{ from: '2008-01-01' }],
  YT: [{ from: '2008-01-01' }],
  ON: [{ from: '2010-07-01', hst: 13 }],
  NS: [{ from: '2010-07-01', hst: 15 }, { from: '2025-04-01', hst: 14 }],
  NB: [{ from: '2010-07-01', hst: 13 }, { from: '2016-07-01', hst: 15 }],
  NL: [{ from: '2010-07-01', hst: 13 }, { from: '2016-07-01', hst: 15 }],
  PE: [{ from: '2010-07-01', pst: 10 }, { from: '2013-04-01', hst: 14 }, { from: '2016-10-01', hst: 15 }],
  // British Columbia had the HST for under three years, then went back to the PST.
  BC: [{ from: '2010-07-01', hst: 12 }, { from: '2013-04-01', pst: 7 }],
  MB: [{ from: '2013-07-01', pst: 8 }, { from: '2019-07-01', pst: 7 }],
  SK: [{ from: '2013-01-01', pst: 5 }, { from: '2017-03-23', pst: 6 }],
  QC: [{ from: '2013-01-01', pst: 9.975 }],
};

function onDate<T extends { from: string }>(rows: T[], date: string): T {
  let pick = rows[0];
  for (const r of rows) if (r.from <= date) pick = r;
  return pick;
}

export function gstRateOn(date: string): number {
  return onDate(GST, date).pct;
}

/** How a province taxes a supply on a date. */
export type CaTaxKind = 'gst' | 'hst' | 'gst_pst' | 'gst_qst';

export interface CaRates {
  kind: CaTaxKind;
  /** The GST, or 0 in an HST province (the HST includes it). */
  gst: number;
  hst: number;
  /** The provincial tax on top of the GST (PST, RST or QST), before any registration is asked about. */
  pst: number;
  pstName: ProvincialTax | null;
}

export function caRatesOn(province: string, date: string): CaRates {
  const rows = PROVINCE_RATES[province as Province];
  if (!rows) return { kind: 'gst', gst: gstRateOn(date), hst: 0, pst: 0, pstName: null };
  const r = onDate(rows, date);
  if (r.hst) return { kind: 'hst', gst: 0, hst: r.hst, pst: 0, pstName: null };
  const pstName = provincialTaxName(province);
  if (r.pst) return { kind: province === 'QC' ? 'gst_qst' : 'gst_pst', gst: gstRateOn(date), hst: 0, pst: r.pst, pstName: pstName ?? 'PST' };
  return { kind: 'gst', gst: gstRateOn(date), hst: 0, pst: 0, pstName: null };
}

/** Round a percentage to the three places a line's rate is kept in (decimal(6,3)). */
const pct3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * What a line is charged, as one combined rate:
 *
 *   * nothing when the company is not registered for the GST/HST (a small
 *     supplier, under $30,000 in four quarters), or the item is zero-rated,
 *     exempt or outside the tax (tax_pref nil, exempt, non_gst);
 *   * the HST in an HST province;
 *   * the GST, and the province's PST, RST or QST on top when the company is
 *     registered to collect it there (a provincial tax is charged only by a
 *     registered vendor). The QST taxes what the GST taxes; a PST has its own,
 *     mostly goods, list, so an item can be PST-exempt (items.pst_exempt).
 */
/**
 * The provinces whose law makes a marketplace facilitator collect the PST on
 * sales made through it, and from when: Saskatchewan (1 January 2020),
 * Manitoba (1 December 2021) and British Columbia (1 July 2022). A registered
 * seller collects the GST/HST, and Quebec's QST, itself: the federal and
 * Quebec platform rules reach only sellers who are not registered.
 */
export const MARKETPLACE_PST_FROM: Record<string, string> = { SK: '2020-01-01', MB: '2021-12-01', BC: '2022-07-01' };

/** A marketplace customer's setting (migrations 147, 158). */
export type MarketplaceSetting = 'provincial' | 'all' | 'by_law';

/** What the marketplace collects on a sale in a province on a day: 'by_law' follows MARKETPLACE_PST_FROM. */
export function resolveMarketplace(setting: MarketplaceSetting | null | undefined, province: string, date: string): 'provincial' | 'all' | null {
  if (setting !== 'by_law') return setting ?? null;
  const from = MARKETPLACE_PST_FROM[province];
  return from && date >= from ? 'provincial' : null;
}

export function caDefaultRate(o: {
  province: string;
  date: string;
  taxPref?: string | null;
  pstExempt?: boolean;
  gstRegistered: boolean;
  /** Provinces whose PST/RST/QST the company is registered to collect. */
  provincialRegistrations?: Record<string, string> | null;
  /**
   * A sale through a marketplace that collects the tax itself (migration 147):
   * the provincial tax (PST/QST) only, or all of it. The HST is a federal tax,
   * so a marketplace collecting only the provincial tax leaves it to the seller.
   */
  marketplaceCollects?: 'provincial' | 'all' | null;
}): number {
  if (!o.gstRegistered) return 0;
  if (o.taxPref && o.taxPref !== 'taxable') return 0;
  if (o.marketplaceCollects === 'all') return 0;
  const r = caRatesOn(o.province, o.date);
  if (r.kind === 'hst') return r.hst;
  const registered = !!o.provincialRegistrations?.[o.province] && o.marketplaceCollects !== 'provincial';
  const provincial = r.pst > 0 && registered && (r.kind === 'gst_qst' || !o.pstExempt) ? r.pst : 0;
  return pct3(r.gst + provincial);
}

export interface CaSplit {
  gstPct: number;
  hstPct: number;
  pstPct: number;
}

/**
 * How a combined rate on a line splits into its taxes, from the province it is
 * supplied in. In an HST province it is all HST; in a GST-only one all GST;
 * in a PST or QST province the GST first and the rest provincial (12% in
 * British Columbia is 5% GST and 7% PST; 5% there is the GST alone).
 */
export function caSplit(province: string, date: string, ratePct: number): CaSplit {
  const r = caRatesOn(province, date);
  if (ratePct <= 0) return { gstPct: 0, hstPct: 0, pstPct: 0 };
  if (r.kind === 'hst') return { gstPct: 0, hstPct: ratePct, pstPct: 0 };
  if (r.kind === 'gst') return { gstPct: ratePct, hstPct: 0, pstPct: 0 };
  const gst = Math.min(ratePct, r.gst);
  return { gstPct: gst, hstPct: 0, pstPct: pct3(ratePct - gst) };
}

/** The rates a line may be given in a province, for the line's tax picker: the full rate, the GST alone where a provincial tax is on top, and none. */
export function caRateOptions(province: string, date: string): { ratePct: number; label: string }[] {
  const r = caRatesOn(province, date);
  const out: { ratePct: number; label: string }[] = [];
  if (r.kind === 'hst') out.push({ ratePct: r.hst, label: `HST ${r.hst}%` });
  else if (r.kind === 'gst') out.push({ ratePct: r.gst, label: `GST ${r.gst}%` });
  else {
    out.push({ ratePct: pct3(r.gst + r.pst), label: `GST ${r.gst}% + ${r.pstName} ${r.pst}%` });
    out.push({ ratePct: r.gst, label: `GST ${r.gst}% only` });
  }
  out.push({ ratePct: 0, label: 'Zero-rated or exempt (0%)' });
  return out;
}

/** The labels of a Canadian document's three tax columns. */
export function caTaxLabels(province?: string | null): { cgst: string; sgst: string; igst: string } {
  return { cgst: 'GST', sgst: provincialTaxName(province) ?? 'PST/QST', igst: 'HST' };
}

/** A line of a Canadian tax summary, e.g. "HST 13% (ON)". */
export function caTaxSummary(province: string, date: string, ratePct: number): string {
  const s = caSplit(province, date, ratePct);
  if (s.hstPct) return `HST ${s.hstPct}%`;
  const parts = [];
  if (s.gstPct) parts.push(`GST ${s.gstPct}%`);
  if (s.pstPct) parts.push(`${provincialTaxName(province) ?? 'PST'} ${s.pstPct}%`);
  return parts.join(' + ') || 'No tax';
}

// ── Numbers the tax authorities issue ───────────────────────────────────────

/**
 * A GST/HST account: the nine-digit Business Number, RT, and a four-digit
 * reference (123456789RT0001). Kept without spaces; the form only, since the
 * CRA's own registry lookup is what confirms one.
 */
export function businessNumberProblem(bn: string | null | undefined): string | null {
  const v = (bn ?? '').replace(/\s+/g, '').toUpperCase();
  if (!v) return null;
  if (!/^\d{9}RT\d{4}$/.test(v)) return 'A GST/HST number is the nine-digit Business Number, RT and four digits: 123456789RT0001.';
  return null;
}

export function normaliseBusinessNumber(bn: string | null | undefined): string | null {
  const v = (bn ?? '').replace(/\s+/g, '').toUpperCase();
  return v || null;
}

/** Quebec's QST registration number: ten digits, TQ and four digits. */
export function qstNumberProblem(n: string | null | undefined): string | null {
  const v = (n ?? '').replace(/\s+/g, '').toUpperCase();
  if (!v) return null;
  return /^\d{10}TQ\d{4}$/.test(v) ? null : 'A QST number is ten digits, TQ and four digits: 1234567890TQ0001.';
}

/** A provincial registration number, as each province writes it. */
export function provincialRegistrationProblem(province: string, n: string | null | undefined): string | null {
  const v = (n ?? '').trim().toUpperCase();
  if (!v) return null;
  if (province === 'QC') return qstNumberProblem(v);
  if (province === 'BC') return /^PST-?\d{4}-?\d{4}$/.test(v) ? null : 'A British Columbia PST number reads PST-1234-5678.';
  if (province === 'MB' || province === 'SK') return /^[A-Z0-9-]{5,20}$/.test(v) ? null : `Give the ${provinceName(province)} ${provincialTaxName(province)} number as the province issued it.`;
  return `${provinceName(province)} has no provincial sales tax of its own to register for.`;
}

/** A Canadian postal code: letter, digit, letter, space, digit, letter, digit (K1A 0B1). */
export function postalCodeProblem(code: string | null | undefined): string | null {
  const v = (code ?? '').replace(/\s+/g, '').toUpperCase();
  if (!v) return null;
  return /^[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z]\d[ABCEGHJ-NPRSTV-Z]\d$/.test(v) ? null : 'A postal code reads like K1A 0B1.';
}

/** Kept as six characters (the column's width); shown with its space. */
export function normalisePostalCode(code: string | null | undefined): string | null {
  const v = (code ?? '').replace(/\s+/g, '').toUpperCase();
  return v || null;
}

export function formatPostalCode(code: string | null | undefined): string {
  const v = normalisePostalCode(code) ?? '';
  return v.length === 6 ? `${v.slice(0, 3)} ${v.slice(3)}` : v;
}

// ── Reporting periods ────────────────────────────────────────────────────────

/**
 * GST/HST reporting periods: monthly, quarterly or annual, assigned by the
 * CRA from taxable supplies (annual up to $1.5 million, quarterly to $6
 * million, monthly above) and changeable by election. The return is due one
 * month after a monthly or quarterly period ends, and three months after an
 * annual one (RC4022).
 */
export function caReturnDueDate(periodEnd: string, frequency: 'monthly' | 'quarterly' | 'annual'): string {
  const d = new Date(`${periodEnd}T00:00:00Z`);
  const months = frequency === 'annual' ? 3 : 1;
  // The last day of the month that many months after the period's last month.
  const due = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months + 1, 0));
  return due.toISOString().slice(0, 10);
}
