// ─────────────────────────────────────────────────────────────────────────────
// A Canadian company's year-end returns (migration 142): the rules the T5018,
// NR4, Schedule 8 (CCA) and GIFI need, as the CRA states them. Pure data and
// arithmetic, used by the server and the screens.
//
// Sources, read 2026-12-02 on canada.ca:
//   NR4 slip and T4061 (Part XIII: 25%, codes, remit by the 15th of the next
//     month, file by 31 March)
//   T5018 slip and summary (more than $500 in the period excluding GST/HST;
//     box 22 includes GST/HST and PST; file within 6 months of the period's end)
//   Accelerated investment incentive, classes of depreciable property
//   RC4088, General Index of Financial Information (GIFI)
// ─────────────────────────────────────────────────────────────────────────────

// ── NR4 / Part XIII ──────────────────────────────────────────────────────────

/** The general rate of Part XIII tax; a treaty can lower it for a recipient's country. */
export const PART_XIII_RATE = 25;

/** The NR4 income codes a business pays most often (T4061 Appendix B). */
export const NR4_CODES: { code: string; label: string }[] = [
  { code: '13', label: 'Gross rents from real property' },
  { code: '21', label: 'Management or administrative fee or charge' },
  { code: '38', label: 'Royalties for use of other properties' },
  { code: '05', label: 'Copyright royalties' },
  { code: '12', label: 'Franchise and similar rights' },
  { code: '35', label: 'Research and development royalties' },
  { code: '22', label: 'Motion picture films and films or videotape for TV' },
  { code: '62', label: "Non-arm's length interest" },
  { code: '61', label: "Arm's length interest" },
  { code: '09', label: 'Dividends – other' },
  { code: '08', label: 'Dividends paid by a Canadian subsidiary to a foreign parent' },
];

export const NR4_RECIPIENT_TYPES: { code: number; label: string }[] = [
  { code: 1, label: 'Individual' },
  { code: 2, label: 'Joint account' },
  { code: 3, label: 'Corporation' },
  { code: 4, label: 'Other (partnership, trust, association …)' },
  { code: 5, label: 'Government or government enterprise' },
];

export function nr4CodeLabel(code: string | null | undefined): string {
  return NR4_CODES.find((c) => c.code === code)?.label ?? (code ? `Code ${code}` : '');
}

/** Part XIII tax on a payment: the rate given (a treaty rate) or 25%. */
export function partXiiiTax(grossCents: number, ratePct: number | null | undefined): number {
  const r = ratePct ?? PART_XIII_RATE;
  return Math.round((grossCents * r) / 100);
}

/** ISO alpha-3 country codes for the NR4's box 12 (CRA Appendix A uses them), for the usual countries. */
const ALPHA3: Record<string, string> = {
  US: 'USA', GB: 'GBR', IN: 'IND', JP: 'JPN', DE: 'DEU', FR: 'FRA', CN: 'CHN', MX: 'MEX', IT: 'ITA', KR: 'KOR', AU: 'AUS',
  NL: 'NLD', CH: 'CHE', IE: 'IRL', SE: 'SWE', ES: 'ESP', BR: 'BRA', SG: 'SGP', HK: 'HKG', AE: 'ARE', BE: 'BEL', DK: 'DNK',
  NO: 'NOR', FI: 'FIN', AT: 'AUT', NZ: 'NZL', IL: 'ISR', PH: 'PHL', TW: 'TWN', ZA: 'ZAF', PL: 'POL', PT: 'PRT', LU: 'LUX',
};
export function countryAlpha3(alpha2: string | null | undefined): string {
  return (alpha2 && ALPHA3[alpha2.toUpperCase()]) || (alpha2 ?? '').toUpperCase();
}

// ── T5018 ────────────────────────────────────────────────────────────────────

/** A subcontractor is reported when paid more than this in the period, GST/HST left out of the test. */
export const T5018_THRESHOLD_CENTS = 500_00;

/** Due six months after the end of the reporting period. */
export function t5018DueDate(periodEnd: string): string {
  const d = new Date(`${periodEnd}T00:00:00Z`);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 7, 0)).toISOString().slice(0, 10);
}

// ── CCA (Schedule 8) ─────────────────────────────────────────────────────────

/**
 * How a class takes its first-year allowance:
 *   half-year   the half-year rule (50% of net additions), lifted under the
 *               accelerated investment incentive (AII) for property acquired
 *               after 20 November 2018 and available for use before 2028:
 *               1.5 × the rate on net additions before 2024, 1 × in 2024–2027
 *   none        no half-year rule (patents, franchises, limited licences);
 *               under the AII 1.5 × before 2024, 1.25 × in 2024–2027
 *   expensing   a first-year allowance on net additions by the year available
 *               for use (classes 53, 43 after 2025, 54, 55)
 */
export type FirstYear = 'half-year' | 'none' | 'expensing';

export interface CcaClass { code: string; ratePct: number; label: string; firstYear: FirstYear }

export const CCA_CLASSES: CcaClass[] = [
  { code: '1', ratePct: 4, label: 'Buildings acquired after 1987', firstYear: 'half-year' },
  { code: '3', ratePct: 5, label: 'Buildings acquired before 1988', firstYear: 'half-year' },
  { code: '6', ratePct: 10, label: 'Frame, log, metal-clad buildings; fences, greenhouses', firstYear: 'half-year' },
  { code: '8', ratePct: 20, label: 'Furniture, fixtures, machinery and equipment not in another class', firstYear: 'half-year' },
  { code: '10', ratePct: 30, label: 'Motor vehicles; some passenger vehicles', firstYear: 'half-year' },
  { code: '10.1', ratePct: 30, label: 'Passenger vehicles costing more than the prescribed limit', firstYear: 'half-year' },
  { code: '12', ratePct: 100, label: 'Small tools and instruments under $500; software (not systems software)', firstYear: 'half-year' },
  { code: '14.1', ratePct: 5, label: 'Goodwill and other intangibles (after 2016)', firstYear: 'half-year' },
  { code: '16', ratePct: 40, label: 'Taxis, rental vehicles, heavy freight trucks', firstYear: 'half-year' },
  { code: '17', ratePct: 8, label: 'Roads, parking lots, sidewalks, storage areas', firstYear: 'half-year' },
  { code: '43', ratePct: 30, label: 'Manufacturing and processing machinery and equipment', firstYear: 'half-year' },
  { code: '44', ratePct: 25, label: 'Patents and licences to use patents', firstYear: 'none' },
  { code: '46', ratePct: 30, label: 'Data network infrastructure equipment', firstYear: 'half-year' },
  { code: '50', ratePct: 55, label: 'Computer hardware and systems software', firstYear: 'half-year' },
  { code: '53', ratePct: 50, label: 'Manufacturing and processing equipment acquired 2016–2025', firstYear: 'expensing' },
  { code: '54', ratePct: 30, label: 'Zero-emission vehicles (otherwise class 10 or 10.1)', firstYear: 'expensing' },
  { code: '55', ratePct: 40, label: 'Zero-emission vehicles (otherwise class 16)', firstYear: 'expensing' },
];

export function ccaClass(code: string | null | undefined): CcaClass | undefined {
  return CCA_CLASSES.find((c) => c.code === String(code ?? '').trim());
}

/** The class 10.1 cost limit by year bought (before tax). The CRA had printed 2025's when this was written. */
export const CLASS_10_1_LIMITS: { from: number; limitCents: number }[] = [
  { from: 2022, limitCents: 34_000_00 }, { from: 2023, limitCents: 36_000_00 }, { from: 2024, limitCents: 37_000_00 }, { from: 2025, limitCents: 38_000_00 },
];
export function class101Limit(year: number): { limitCents: number; latestKnown: boolean } {
  let pick = CLASS_10_1_LIMITS[0];
  for (const r of CLASS_10_1_LIMITS) if (r.from <= year) pick = r;
  return { limitCents: pick.limitCents, latestKnown: pick.from === year };
}

/**
 * A first-year allowance on net additions, by the year the property became
 * available for use (the AII's full-expensing tables): class 53 and the class
 * 43 property acquired after 2025 that would have been class 53; zero-emission
 * vehicles (classes 54 and 55). Outside these years the class's own rule applies.
 */
export function expensingRate(code: string, availableYear: number): number | null {
  const table: Record<string, Record<number, number>> = {
    '53': { 2018: 100, 2019: 100, 2020: 100, 2021: 100, 2022: 100, 2023: 100, 2024: 75, 2025: 75, 2026: 55, 2027: 55 },
    '43': { 2026: 55, 2027: 55 },
    '54': { 2019: 100, 2020: 100, 2021: 100, 2022: 100, 2023: 100, 2024: 75, 2025: 75, 2026: 55, 2027: 55 },
    '55': { 2019: 100, 2020: 100, 2021: 100, 2022: 100, 2023: 100, 2024: 75, 2025: 75, 2026: 55, 2027: 55 },
  };
  return table[code]?.[availableYear] ?? null;
}

/**
 * The share of the rate a year's net additions take in their first year,
 * besides any expensing: 0.5 under the half-year rule; under the AII 1.5
 * (available before 2024) or 1.0 (2024–2027) for half-year classes, 1.5 or
 * 1.25 for classes without the half-year rule.
 */
export function firstYearFactor(cls: CcaClass, acquiredOn: string, availableOn: string): number {
  const aii = acquiredOn > '2018-11-20' && availableOn < '2028-01-01';
  const year = Number(availableOn.slice(0, 4));
  if (cls.firstYear === 'none') return aii ? (year < 2024 ? 1.5 : 1.25) : 1;
  return aii ? (year < 2024 ? 1.5 : 1.0) : 0.5;
}

// ── GIFI ─────────────────────────────────────────────────────────────────────

/** The GIFI items the T2's Schedules 100 and 125 are built from, by code. */
export const GIFI_NAMES: Record<string, string> = {
  '1001': 'Cash', '1060': 'Accounts receivable', '1061': 'Allowance for doubtful accounts', '1120': 'Inventories',
  '1180': 'Short-term investments', '1240': 'Loans and notes receivable', '1300': 'Due from shareholder(s)/director(s)',
  '1480': 'Other current assets', '1483': 'Taxes recoverable/refundable', '1484': 'Prepaid expenses', '1599': 'Total current assets',
  '1600': 'Land', '1680': 'Buildings', '1681': 'Accumulated amortization of buildings',
  '1740': 'Machinery, equipment, furniture and fixtures', '1741': 'Accumulated amortization of machinery, equipment, furniture and fixtures',
  '1742': 'Motor vehicles', '1743': 'Accumulated amortization of motor vehicles', '1774': 'Computer equipment/software',
  '1775': 'Accumulated amortization of computer equipment/software', '1900': 'Other tangible capital assets', '1901': 'Accumulated amortization of other tangible capital assets',
  '2008': 'Total tangible capital assets', '2009': 'Total accumulated amortization of tangible capital assets',
  '2010': 'Intangible assets', '2012': 'Goodwill', '2180': 'Long-term investments', '2420': 'Other long-term assets', '2599': 'Total assets',
  '2600': 'Bank overdraft', '2620': 'Amounts payable and accrued liabilities', '2680': 'Taxes payable', '2700': 'Short-term debt',
  '2770': 'Deferred income', '2780': 'Due to shareholder(s)/director(s)', '2920': 'Current portion of long-term liability',
  '3139': 'Total current liabilities', '3140': 'Long-term debt', '3450': 'Other long-term liabilities', '3499': 'Total liabilities',
  '3500': 'Common shares', '3540': 'Contributed and other surplus', '3600': 'Retained earnings/deficit', '3620': 'Total shareholder equity',
  '3640': 'Total liabilities and shareholder equity',
  '8000': 'Trade sales of goods and services', '8089': 'Total sales of goods and services', '8090': 'Investment revenue',
  '8210': 'Realized gains/losses on disposal of assets', '8230': 'Other revenue', '8231': 'Foreign exchange gain/loss', '8299': 'Total revenue',
  '8300': 'Opening inventory', '8320': 'Purchases/cost of materials', '8450': 'Other direct costs', '8500': 'Closing inventory',
  '8518': 'Cost of sales', '8519': 'Gross profit/loss',
  '8520': 'Advertising and promotion', '8523': 'Meals and entertainment', '8590': 'Bad debt expense', '8622': "Employer's portion of employee benefits",
  '8670': 'Amortization of tangible assets', '8690': 'Insurance', '8710': 'Interest and bank charges', '8760': 'Business taxes, licences and memberships',
  '8810': 'Office expenses', '8860': 'Professional fees', '8910': 'Rental', '8960': 'Repairs and maintenance', '9060': 'Salaries and wages',
  '9200': 'Travel expenses', '9220': 'Utilities', '9225': 'Telephone and telecommunications', '9270': 'Other expenses',
  '9275': 'Delivery, freight and express', '9281': 'Vehicle expenses', '9367': 'Total operating expenses', '9368': 'Total expenses',
  '9970': 'Net income/loss before taxes and extraordinary items', '9990': 'Current income taxes', '9999': 'Net income/loss after taxes and extraordinary items',
};

/** Balance-sheet items under each Schedule 100 total. */
export const GIFI_CURRENT_ASSETS = ['1001', '1060', '1061', '1120', '1180', '1240', '1300', '1480', '1483', '1484'];
export const GIFI_TANGIBLE = ['1600', '1680', '1740', '1742', '1774', '1900'];
export const GIFI_ACCUMULATED = ['1681', '1741', '1743', '1775', '1901'];
export const GIFI_OTHER_ASSETS = ['2010', '2012', '2180', '2420'];
export const GIFI_CURRENT_LIABILITIES = ['2600', '2620', '2680', '2700', '2770', '2780', '2920'];
export const GIFI_LONG_TERM_LIABILITIES = ['3140', '3450'];
export const GIFI_EQUITY = ['3500', '3540', '3600'];
export const GIFI_REVENUE = ['8000', '8090', '8210', '8230', '8231'];
export const GIFI_COST_OF_SALES = ['8300', '8320', '8450', '8500'];

export interface GifiAccount { code: string; name: string; type: 'asset' | 'liability' | 'equity' | 'income' | 'expense'; subtype: string | null }

/**
 * The GIFI code an account is reported under when none was chosen for it,
 * from its type, subtype and name (the server first looks the chart's own
 * system accounts up by code: lib/server/reports/canada-t2.ts). An account a
 * person added falls to the catch-all of its type. A code chosen on the
 * account (accounts.gifi_code) always wins.
 */
export function defaultGifi(a: GifiAccount): string {
  const n = a.name.toLowerCase();
  if (a.type === 'asset') {
    if (a.subtype === 'bank' || a.subtype === 'cash') return '1001';
    // Right-of-use assets under a lease (services/leases.ts), and their amortization.
    if (a.subtype === 'right_of_use') return /accumulated/.test(n) ? '1901' : '1900';
    if (/receivable/.test(n) && /doubtful|allowance|provision/.test(n)) return '1061';
    if (/receivable|debtors/.test(n)) return '1060';
    if (/input tax|itc|itr|gst|hst|qst|tax.*(paid|recoverable)/.test(n)) return '1483';
    if (/inventor|stock/.test(n)) return '1120';
    if (/prepaid|advance/.test(n)) return '1484';
    if (/accumulated (depreciation|amortization)/.test(n)) return /building/.test(n) ? '1681' : /vehicle/.test(n) ? '1743' : /computer/.test(n) ? '1775' : '1741';
    if (/land/.test(n)) return '1600';
    if (/building/.test(n)) return '1680';
    if (/vehicle|truck|van/.test(n)) return '1742';
    if (/computer|software|it equipment/.test(n)) return '1774';
    if (/goodwill/.test(n)) return '2012';
    if (a.subtype === 'intangible' || /intangible|patent|trademark|licen/.test(n)) return '2010';
    if (a.subtype === 'fixed_asset' || /furniture|equipment|machinery|plant|fixture/.test(n)) return '1740';
    if (/work.in.progress/.test(n)) return '1900';
    if (/investment/.test(n)) return a.subtype === 'current' ? '1180' : '2180';
    if (/loan|deposit/.test(n)) return '1240';
    if (/shareholder|director/.test(n)) return '1300';
    return '1480';
  }
  if (a.type === 'liability') {
    if (/overdraft|cash credit/.test(n) || a.subtype === 'credit_card') return '2600';
    if (a.subtype === 'lease') return '3450';
    if (/gst|hst|pst|qst|tax|tds|tcs|part xiii/.test(n)) return '2680';
    if (/unearned|deferred|retainer|advance received|deposits received/.test(n)) return '2770';
    if (/shareholder|director/.test(n)) return '2780';
    if (/secured|unsecured|long.term|term loan|mortgage/.test(n)) return '3140';
    if (/loan/.test(n)) return '2700';
    return '2620';
  }
  if (a.type === 'equity') {
    if (/share capital|common share|owner.s capital|capital/.test(n) && !/surplus/.test(n)) return '3500';
    if (/surplus|contributed/.test(n)) return '3540';
    return '3600';
  }
  if (a.type === 'income') {
    if (/interest|dividend|investment/.test(n)) return '8090';
    if (/exchange/.test(n)) return '8231';
    if (/sale of fixed|disposal|profit on sale/.test(n)) return '8210';
    if (/sales|service|revenue|shipping|packing/.test(n) && !/other/.test(n)) return '8000';
    if (/discount received/.test(n)) return '8230';
    return '8230';
  }
  // Expenses.
  if (/cost of goods|cogs|purchases/.test(n)) return '8320';
  if (/freight|cartage|carriage|delivery|courier/.test(n)) return '9275';
  if (/salar|wages|payroll|reimburse|gratuity/.test(n)) return '9060';
  if (/employer|benefit|cpp|ei\b|pf|esi|qpip/.test(n)) return '8622';
  // Before rent: interest on lease liabilities is interest, and depreciation of right-of-use assets is amortization.
  if (/interest/.test(n)) return '8710';
  if (/depreciation|amortization/.test(n)) return '8670';
  if (/rent|lease/.test(n)) return '8910';
  if (/professional|legal|audit|accounting|consult/.test(n)) return '8860';
  if (/electric|water|utilit|hydro|power/.test(n)) return '9220';
  if (/telephone|internet|mobile/.test(n)) return '9225';
  if (/fuel|vehicle|motor/.test(n)) return '9281';
  if (/office|stationer|supplies|printing/.test(n)) return '8810';
  if (/advertis|marketing|promotion/.test(n)) return '8520';
  if (/meal|entertainment/.test(n)) return '8523';
  if (/bank|interest/.test(n)) return '8710';
  if (/bad debt|doubtful|written off/.test(n)) return '8590';
  if (/depreciation|amortization/.test(n)) return '8670';
  if (/insurance/.test(n)) return '8690';
  if (/repair|maintenance/.test(n)) return '8960';
  if (/travel|conveyance/.test(n)) return '9200';
  if (/licen|membership|business tax/.test(n)) return '8760';
  if (/exchange/.test(n)) return '8231';
  if (/income tax|tax provision/.test(n)) return '9990';
  if (/loss on sale|discard/.test(n)) return '8210';
  return '9270';
}

/** Whether a GIFI code is one the schedules know, for the account form's picker. */
export function isGifiCode(code: string | null | undefined): boolean {
  return !!code && /^\d{4}$/.test(code) && code in GIFI_NAMES;
}
