// ─────────────────────────────────────────────────────────────────────────────
// Canadian corporate income tax rates, for the T2's estimate (2026-12-03).
//
// Federal: 38% less the 10% provincial abatement and the 13% general rate
// reduction, 15% net; a Canadian-controlled private corporation's active
// business income up to the business limit ($500,000, shared by associated
// corporations) takes the small business deduction, 9% net.
//
// Provinces and territories: a lower rate on small business income up to the
// province's own limit, the general rate on the rest. A rate that changes in
// the middle of a tax year is prorated by the days on each side, as the CRA
// prorates it.
//
// Read 2 December 2026 from TaxTips.ca's 2026 corporate rate table (revised
// 22 November 2026): Ontario's small business rate falls from 3.2% to 2.2% on
// 1 July 2026; Quebec's from 3.2% to 2.2% for tax years beginning after
// 29 April 2026; Newfoundland and Labrador's is 2% in 2026, 1.5% in 2027.
// Nova Scotia's limit is $700,000 and Saskatchewan's $600,000; Prince Edward
// Island's is taken as the federal $500,000, as the table's note says (its
// row reads $600,000). An accountant should confirm them before filing.
//
// What the estimate leaves out: investment income (Part I refundable tax,
// Part IV), income earned in more than one province, the small business
// limit's grind for taxable capital over $10 million or passive income over
// $50,000, Quebec's 5,500-hour test for its lower rate, and credits.
// ─────────────────────────────────────────────────────────────────────────────

export interface RateStep { from: string; ratePct: number }
export interface ProvinceRates { lower: RateStep[]; general: RateStep[]; limitCents: number; note?: string }

export const FEDERAL = { generalPct: 15, smallBusinessPct: 9, businessLimitCents: 500_000_00 };

const flat = (lower: number, general: number, limitCents = 500_000_00, note?: string): ProvinceRates => ({
  lower: [{ from: '2000-01-01', ratePct: lower }], general: [{ from: '2000-01-01', ratePct: general }], limitCents, note,
});

export const PROVINCE_RATES: Record<string, ProvinceRates> = {
  AB: flat(2, 8, 500_000_00, 'Alberta corporate tax is filed on its own return (AT1), not the T2.'),
  BC: flat(2, 12),
  MB: flat(0, 12),
  NB: flat(2.5, 14),
  NL: { lower: [{ from: '2000-01-01', ratePct: 2.5 }, { from: '2026-01-01', ratePct: 2 }, { from: '2027-01-01', ratePct: 1.5 }, { from: '2028-01-01', ratePct: 1 }], general: [{ from: '2000-01-01', ratePct: 15 }], limitCents: 500_000_00 },
  NS: flat(1.5, 14, 700_000_00),
  NT: flat(2, 11.5),
  NU: flat(3, 12),
  ON: { lower: [{ from: '2000-01-01', ratePct: 3.2 }, { from: '2026-07-01', ratePct: 2.2 }], general: [{ from: '2000-01-01', ratePct: 11.5 }], limitCents: 500_000_00 },
  PE: flat(1, 15),
  // Quebec's cut applies to tax years beginning after 29 April 2026 (see rateForYear), and is filed on the CO-17.
  QC: { lower: [{ from: '2000-01-01', ratePct: 3.2 }, { from: '2026-04-30', ratePct: 2.2 }], general: [{ from: '2000-01-01', ratePct: 11.5 }], limitCents: 500_000_00, note: 'Quebec corporate tax is filed with Revenu Québec on the CO-17; its lower rate needs 5,500 paid hours in the year.' },
  SK: flat(1, 12, 600_000_00),
  YT: flat(0, 12),
};

const DAY = 86_400_000;
const days = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY) + 1;

/**
 * A province's rate over a tax year, as a percentage weighted by the days at
 * each rate. Quebec's change applies to whole tax years beginning on or after
 * its date, so the rate in force when the year begins holds for all of it.
 */
export function rateForYear(steps: RateStep[], period: { from: string; to: string }, wholeYearFromStart = false): number {
  if (wholeYearFromStart) return [...steps].reverse().find((s) => s.from <= period.from)?.ratePct ?? steps[0].ratePct;
  const total = days(period.from, period.to);
  let weighted = 0;
  steps.forEach((s, i) => {
    const start = s.from > period.from ? s.from : period.from;
    const nextFrom = steps[i + 1]?.from;
    const end = nextFrom && nextFrom <= period.to ? new Date(Date.parse(`${nextFrom}T00:00:00Z`) - DAY).toISOString().slice(0, 10) : period.to;
    if (start > period.to || end < period.from || start > end) return;
    weighted += s.ratePct * days(start, end);
  });
  return Math.round((weighted / total) * 10000) / 10000;
}

export interface TaxEstimateInput {
  taxableIncomeCents: number;
  province: string;
  period: { from: string; to: string };
  ccpc: boolean;
  /** The share of the business limit this corporation claims, 0–100 (associated corporations share one). */
  businessLimitSharePct: number;
}

export interface TaxEstimate {
  smallBusinessCents: number; generalCents: number;
  federal: { smallBusinessCents: number; generalCents: number; totalCents: number };
  provincial: { lowerPct: number; generalPct: number; smallBusinessCents: number; generalCents: number; totalCents: number; limitCents: number };
  totalCents: number;
  /** Instalments are owed when the year's tax is over $3,000; the balance is due two months after the year end, three for a CCPC with the small business deduction. */
  instalmentsNeeded: boolean;
  balanceDue: string;
  notes: string[];
}

const pct = (cents: number, p: number) => Math.round((cents * p) / 100);

/** The federal and provincial tax on a year's taxable income, as one province's active business income. */
export function estimateTax(i: TaxEstimateInput): TaxEstimate {
  const income = Math.max(0, i.taxableIncomeCents);
  const share = Math.min(100, Math.max(0, i.businessLimitSharePct)) / 100;
  const prov = PROVINCE_RATES[i.province];
  const notes: string[] = [];
  if (!prov) throw new Error(`${i.province} is not a Canadian province or territory.`);
  // The year's share of the limit: a short year gets the days' share of it.
  const yearShare = Math.min(1, days(i.period.from, i.period.to) / 365);
  const fedLimit = i.ccpc ? Math.round(FEDERAL.businessLimitCents * share * yearShare) : 0;
  const provLimit = i.ccpc ? Math.round(prov.limitCents * share * yearShare) : 0;
  const fedSmall = Math.min(income, fedLimit);
  const federal = { smallBusinessCents: pct(fedSmall, FEDERAL.smallBusinessPct), generalCents: pct(income - fedSmall, FEDERAL.generalPct), totalCents: 0 };
  federal.totalCents = federal.smallBusinessCents + federal.generalCents;
  const lowerPct = rateForYear(prov.lower, i.period, i.province === 'QC');
  const generalPct = rateForYear(prov.general, i.period);
  const provSmall = Math.min(income, provLimit);
  const provincial = { lowerPct, generalPct, smallBusinessCents: pct(provSmall, lowerPct), generalCents: pct(income - provSmall, generalPct), totalCents: 0, limitCents: provLimit };
  provincial.totalCents = provincial.smallBusinessCents + provincial.generalCents;
  if (!i.ccpc) notes.push('Not a Canadian-controlled private corporation: all of it at the general rates.');
  if (prov.note) notes.push(prov.note);
  if (prov.lower.length > 1 || prov.general.length > 1) notes.push(`${i.province}'s rate changes during some years; the rate here is weighted by the days of this tax year at each rate.`);
  const total = federal.totalCents + provincial.totalCents;
  const end = new Date(`${i.period.to}T00:00:00Z`);
  // Three months for a CCPC whose taxable income is within its business limit; two for every other corporation.
  const months = i.ccpc && fedLimit > 0 && income <= fedLimit ? 3 : 2;
  const due = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + months + 1, 0)).toISOString().slice(0, 10);
  return {
    smallBusinessCents: fedSmall, generalCents: income - fedSmall, federal, provincial, totalCents: total,
    instalmentsNeeded: total > 3_000_00, balanceDue: due, notes,
  };
}
