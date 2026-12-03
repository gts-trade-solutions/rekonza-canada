// ─────────────────────────────────────────────────────────────────────────────
// Canadian payroll deductions for one employee's pay, by the CRA's Payroll
// Deductions Formulas (T4127, the general formula of "Option 1"), with the
// year's figures from canada-rates.ts. Pure arithmetic: the server uses it to
// prepare a pay run and the screens to preview one.
//
//   CPP (QPP in Quebec)
//     C  = rate × (pensionable pay − the basic exemption for the period),
//          never more than the year's maximum less what has been contributed
//     C2 = 4% of the pay that lies between the year's maximum pensionable
//          earnings and the additional maximum, to its own maximum
//   EI    = rate × insurable pay, to the year's maximum premium
//          (a lower rate in Quebec, which has QPIP for parental benefits)
//   QPIP  = rate × insurable pay, in Quebec only
//
//   Income tax, on the pay made annual:
//     A  = P × (pay − registered plan contributions − F5)
//          F5 = the additional CPP contributions, which are deducted from
//          income rather than credited: C × (1% ÷ rate) + C2
//     federal     T3 = R×A − K − K1 − K2 − K4,  T1 = T3 (less 16.5% in Quebec)
//     provincial  T4 = V×A − KP − K1P − K2P, then the province's own steps:
//                 Ontario's surtax, health premium and tax reduction; British
//                 Columbia's tax reduction; Alberta's supplemental credit;
//                 Yukon's employment credit
//     Quebec      Revenu Québec's formula: Y = T×I − K − 14% × E, where I takes
//                 off the deduction for workers and the additional QPP
//     tax for the period = (T1 + T2) ÷ P, plus any extra the employee asked for
//
// The employer pays CPP equal to the employee's, EI at 1.4 times, and its own
// QPIP rate.
//
// Kept simple, and said where: a bonus is taxed as pay of its period (the
// CRA's separate bonus method takes a little less); the commission and
// TD1X forms, and credits beyond the TD1 total, are not worked out.
//
// Amounts in and out are cents; the formulas work in dollars, as printed.
// ─────────────────────────────────────────────────────────────────────────────

import type { Province } from '../tax/canada';
import { caTableNotes, caYear, ONTARIO_HEALTH_PREMIUM, type Brackets, type CaYear, type PensionPlan } from './canada-rates';

export type PayFrequency = 'weekly' | 'biweekly' | 'semimonthly' | 'monthly';

export const PAY_FREQUENCIES: { value: PayFrequency; label: string; periods: number }[] = [
  { value: 'weekly', label: 'Weekly', periods: 52 },
  { value: 'biweekly', label: 'Every two weeks', periods: 26 },
  { value: 'semimonthly', label: 'Twice a month', periods: 24 },
  { value: 'monthly', label: 'Monthly', periods: 12 },
];

export function periodsPerYear(f: PayFrequency): number {
  return PAY_FREQUENCIES.find((x) => x.value === f)!.periods;
}

type Cents = number;
const dollars = (c: Cents) => c / 100;
/** To the cent, halves up, without the float dust of 110.995 becoming 110.99. */
const cents = (d: number) => Math.round(Math.round(d * 1e6) / 1e4);

export interface CaPayInput {
  /** The year of the pay day. */
  year: number;
  province: Province;
  /** Pay periods in the year (52, 26, 24 or 12). */
  periods: number;
  /** Everything earned this period that is taxable. */
  grossCents: Cents;
  /** Of it, what CPP is taken on and what EI is taken on (the gross, unless exempt). */
  pensionableCents: Cents;
  insurableCents: Cents;
  /** RRSP or registered pension contributions taken from this pay (T4127's F). */
  preTaxCents?: Cents;
  /** This year so far, before this pay. */
  ytd: { cppCents: Cents; cpp2Cents: Cents; eiCents: Cents; qpipCents: Cents; pensionableCents: Cents };
  /** Form TD1's total claim amounts; null for the basic personal amount. */
  td1FederalCents?: Cents | null;
  td1ProvincialCents?: Cents | null;
  /** Extra tax the employee asked to have taken from each pay. */
  extraTaxCents?: Cents;
  /**
   * Of the gross, a bonus or other non-periodic payment (T4127's B), and the
   * year's earlier ones (B1): taxed by the bonus method, as the tax on the
   * year's income with it less the tax without it, not as if paid every period.
   */
  bonusCents?: Cents;
  bonusYtdCents?: Cents;
  /**
   * A commission employee who filed Form TD1X: the year's estimated
   * remuneration (I1) and commission expenses (E). The tax is worked out on the
   * year and spread over each payment: (T1 + T2) ÷ (I1 ÷ G).
   */
  commission?: { annualCents: Cents; expensesCents: Cents } | null;
}

export interface CaPayResult {
  cppCents: Cents;
  cpp2Cents: Cents;
  eiCents: Cents;
  qpipCents: Cents;
  federalTaxCents: Cents;
  provincialTaxCents: Cents;
  employerCppCents: Cents;
  employerCpp2Cents: Cents;
  employerEiCents: Cents;
  employerQpipCents: Cents;
  /** The pay made annual, as the tax was worked out on it. */
  annualIncome: number;
  notes: string[];
}

/** The row of a rate table an income falls in. */
function row(b: Brackets, income: number): { rate: number; constant: number } {
  // A threshold is the top of the row before it: an income exactly on one is still in the lower row.
  let i = 0;
  for (let k = 1; k < b.thresholds.length; k++) if (income > b.thresholds[k]) i = k;
  return { rate: b.rates[i], constant: b.constants[i] };
}

/** The federal basic personal amount for a net income: less for high incomes. */
export function federalBasicAmount(y: CaYear, netIncome: number): number {
  const f = y.federal;
  if (netIncome <= f.bpaFrom) return f.bpaMax;
  if (netIncome >= f.bpaTo) return f.bpaMin;
  return f.bpaMax - (netIncome - f.bpaFrom) * ((f.bpaMax - f.bpaMin) / (f.bpaTo - f.bpaFrom));
}

/** A province's basic personal amount for a net income (Manitoba's falls away above $200,000; Yukon's is the federal one). */
export function provincialBasicAmount(y: CaYear, province: Exclude<Province, 'QC'>, netIncome: number): number {
  const p = y.provinces[province];
  if (p.basic === 'federal') return federalBasicAmount(y, netIncome);
  if (province === 'MB') {
    const m = y.manitoba;
    if (netIncome <= m.bpaFrom) return p.basic;
    if (netIncome >= m.bpaTo) return 0;
    return p.basic - (netIncome - m.bpaFrom) * (p.basic / (m.bpaTo - m.bpaFrom));
  }
  return p.basic;
}

/** CPP or QPP on a pay: the contribution and the second additional contribution. */
export function pensionContributions(plan: PensionPlan, periods: number, pensionable: number, ytd: { contributed: number; contributed2: number; pensionable: number }) {
  // The CRA drops, rather than rounds, the third decimal of the period's exemption (3,500 ÷ 26 = 134.61).
  const exemption = Math.floor((plan.exemption / periods) * 100) / 100;
  const c = Math.max(0, Math.min(plan.max - ytd.contributed, plan.rate * (pensionable - exemption)));
  // Only the pay above the year's maximum pensionable earnings, and below the additional maximum, takes the second contribution.
  const w = Math.max(ytd.pensionable, plan.ympe);
  const c2 = Math.max(0, Math.min(plan.max2 - ytd.contributed2, (ytd.pensionable + pensionable - w) * plan.rate2));
  return { c: cents(c) / 100, c2: cents(c2) / 100 };
}

function ontarioHealthPremium(income: number): number {
  let v2 = 0;
  for (const s of ONTARIO_HEALTH_PREMIUM) if (income > s.over) v2 = Math.min(s.cap, s.base + s.rate * (income - s.over));
  return v2;
}

/** Quebec's own income tax for the year, by Revenu Québec's formula for regular pay. */
function quebecTax(y: CaYear, periods: number, gross: number, preTax: number, additionalPension: number, claim: number | null): number {
  const q = y.quebec;
  const worker = Math.min(q.workerRate * gross, q.workerMax / periods);
  const income = Math.max(0, periods * (gross - preTax - worker - additionalPension));
  let rate = q.rates[0], k = 0, running = 0;
  for (let i = 1; i < q.thresholds.length; i++) {
    running += (q.rates[i] - q.rates[i - 1]) * q.thresholds[i];
    if (income > q.thresholds[i]) { rate = q.rates[i]; k = running; }
  }
  return Math.max(0, rate * income - k - q.rates[0] * (claim ?? q.basic));
}

export function computeCaPay(i: CaPayInput): CaPayResult {
  const y = caYear(i.year);
  const P = i.periods;
  const quebec = i.province === 'QC';
  const plan = quebec ? y.qpp : y.cpp;
  const gross = dollars(i.grossCents);
  const preTax = dollars(i.preTaxCents ?? 0);

  // ── CPP or QPP, EI, QPIP ──
  const { c, c2 } = pensionContributions(plan, P, dollars(i.pensionableCents), {
    contributed: dollars(i.ytd.cppCents), contributed2: dollars(i.ytd.cpp2Cents), pensionable: dollars(i.ytd.pensionableCents),
  });
  const insurable = dollars(i.insurableCents);
  const eiRate = quebec ? y.ei.quebecRate : y.ei.rate;
  const eiMax = quebec ? y.ei.quebecMax : y.ei.max;
  const ei = cents(Math.max(0, Math.min(eiMax - dollars(i.ytd.eiCents), eiRate * insurable))) / 100;
  const qpip = quebec ? cents(Math.max(0, Math.min(y.qpip.max - dollars(i.ytd.qpipCents), y.qpip.rate * insurable))) / 100 : 0;

  // ── Income tax ──
  // The additional contributions are a deduction from income; the base ones earn a credit.
  const f5 = c * ((plan.rate - plan.baseRate) / plan.rate) + c2;
  // A bonus's share of the period's contributions (T4127's F5B), and the regular pay's (F5A).
  const bonus = dollars(i.bonusCents ?? 0);
  const pens = dollars(i.pensionableCents);
  const f5B = bonus > 0 && pens > 0 ? f5 * Math.min(1, bonus / pens) : 0;
  const f5A = f5 - f5B;
  const regGross = gross - bonus;
  const regShare = gross > 0 ? regGross / gross : 1;
  const lowest = y.federal.rates[0];
  const td1F = i.td1FederalCents != null ? dollars(i.td1FederalCents) : null;
  const td1P = i.td1ProvincialCents != null ? dollars(i.td1ProvincialCents) : null;

  /** The year's federal (T1) and provincial (T2) tax on an annual taxable income, with the year's credits. */
  const annual = (A: number, cr: { base: number; ei: number; qpip: number }, quebecT2?: () => number): { T1: number; T2: number } => {
    const fed = row(y.federal, A);
    const TC = td1F ?? federalBasicAmount(y, A);
    const K1 = lowest * TC;
    const K2 = lowest * cr.base + lowest * cr.ei + lowest * cr.qpip;
    const K4 = Math.min(lowest * A, lowest * y.federal.cea);
    const T3 = Math.max(0, fed.rate * A - fed.constant - K1 - K2 - K4);
    const T1 = quebec ? T3 - y.federal.quebecAbatement * T3 : T3;
    if (quebec) return { T1, T2: quebecT2 ? quebecT2() : 0 };
    const prov = i.province as Exclude<Province, 'QC'>;
    const table = y.provinces[prov];
    const v0 = table.rates[0];
    const r = row(table, A);
    const TCP = td1P ?? provincialBasicAmount(y, prov, A);
    const K1P = v0 * TCP;
    const K2P = v0 * cr.base + v0 * cr.ei;
    // Yukon gives its own credit on the Canada employment amount.
    const K4P = prov === 'YT' ? Math.min(v0 * A, v0 * y.federal.cea) : 0;
    // Alberta's 8% bracket: credits above 8% of its first threshold are topped up by a quarter (K5P).
    const K5P = prov === 'AB' ? Math.max(0, (K1P + K2P - v0 * table.thresholds[1]) * 0.25) : 0;
    const T4 = Math.max(0, r.rate * A - r.constant - K1P - K2P - K4P - K5P);
    let V1 = 0, V2 = 0, S = 0;
    if (prov === 'ON') {
      const [s1, s2] = y.ontario.surtax;
      const [r1, r2] = y.ontario.surtaxRates;
      V1 = (T4 > s1 ? r1 * (T4 - s1) : 0) + (T4 > s2 ? r2 * (T4 - s2) : 0);
      V2 = ontarioHealthPremium(A);
      S = Math.max(0, Math.min(T4 + V1, 2 * y.ontario.reductionBasic - (T4 + V1)));
    } else if (prov === 'BC') {
      const b = y.bc;
      const end = b.reductionFrom + b.reductionMax / b.reductionRate;
      S = A <= b.reductionFrom ? Math.min(T4, b.reductionMax)
        : A <= end ? Math.min(T4, b.reductionMax - (A - b.reductionFrom) * b.reductionRate) : 0;
    }
    return { T1, T2: Math.max(0, T4 + V1 + V2 - S) };
  };

  let federalTax: number, provincialTax: number, A: number;
  const notes = caTableNotes(i.year, quebec);
  if (i.commission) {
    // TD1X: A = I1 – F – F2 – F5A – U1 – HD – F1 – E, on the year's estimates; credits on the year's remuneration.
    const I1 = dollars(i.commission.annualCents), E = dollars(i.commission.expensesCents);
    const G = gross;
    const perYear = G > 0 ? I1 / G : P;
    const f5Annual = (plan.rate - plan.baseRate) * Math.max(0, Math.min(I1, plan.ympe) - plan.exemption) + plan.rate2 * Math.max(0, Math.min(I1, plan.yampe) - plan.ympe);
    const preTaxAnnual = preTax * perYear;
    A = Math.max(0, I1 - preTaxAnnual - f5Annual - E);
    const cr = {
      base: Math.min(plan.baseRate * Math.max(0, I1 - plan.exemption), plan.maxBase),
      ei: Math.min(eiRate * I1, eiMax),
      qpip: quebec ? Math.min(y.qpip.rate * I1, y.qpip.max) : 0,
    };
    const t = annual(A, cr, () => quebecTax(y, 1, I1 - E, preTaxAnnual, f5Annual, td1P));
    federalTax = G > 0 ? t.T1 / perYear : 0;
    provincialTax = G > 0 ? t.T2 / perYear : 0;
    notes.push('A commission employee (TD1X): the tax is the year\'s, on the estimated remuneration less expenses, spread over each payment.');
  } else {
    A = Math.max(0, P * (regGross - preTax - f5A));
    const cr = {
      base: Math.min(P * c * regShare * (plan.baseRate / plan.rate), plan.maxBase),
      ei: Math.min(P * ei * regShare, eiMax),
      qpip: quebec ? Math.min(P * (insurable * regShare) * y.qpip.rate, y.qpip.max) : 0,
    };
    const regular = annual(A, cr, () => quebecTax(y, P, regGross, preTax, f5A, td1P));
    federalTax = regular.T1 / P;
    provincialTax = regular.T2 / P;
    if (bonus > 0) {
      // The bonus method: the tax on the year's income with this bonus, less the tax without it.
      const B1 = dollars(i.bonusYtdCents ?? 0);
      const withIt = A + Math.max(0, bonus - f5B) + Math.max(0, B1);
      const without = A + Math.max(0, B1);
      const qcWith = () => quebecTax(y, 1, P * regGross + B1 + bonus, P * preTax, P * f5A + f5B, td1P);
      const qcWithout = () => quebecTax(y, 1, P * regGross + B1, P * preTax, P * f5A, td1P);
      if (withIt <= 5_000) {
        // T4127: on a year's income of $5,000 or less, 15% of the bonus (10% in Quebec, with Quebec's own tax beside it).
        federalTax += (quebec ? 0.10 : 0.15) * bonus;
        if (quebec) provincialTax += Math.max(0, qcWith() - qcWithout());
      } else {
        const a = annual(withIt, cr, qcWith), b = annual(without, cr, qcWithout);
        federalTax += Math.max(0, a.T1 - b.T1);
        provincialTax += Math.max(0, a.T2 - b.T2);
      }
      notes.push('The bonus is taxed by the bonus method: the year\'s tax with it, less the year\'s tax without it.');
    }
  }

  const cppCents = cents(c), cpp2Cents = cents(c2), eiCents = cents(ei), qpipCents = cents(qpip);
  return {
    cppCents, cpp2Cents, eiCents, qpipCents,
    federalTaxCents: cents(federalTax) + (i.extraTaxCents ?? 0),
    provincialTaxCents: cents(provincialTax),
    employerCppCents: cppCents,
    employerCpp2Cents: cpp2Cents,
    employerEiCents: cents(ei * y.ei.employerMultiple),
    employerQpipCents: quebec ? cents(Math.max(0, Math.min(y.qpip.maxEmployer, y.qpip.employerRate * insurable))) : 0,
    annualIncome: A,
    notes,
  };
}

// ── Numbers and dates ────────────────────────────────────────────────────────

/** A Social Insurance Number: nine digits that pass the Luhn check. */
export function sinProblem(sin: string | null | undefined): string | null {
  const v = (sin ?? '').replace(/[\s-]/g, '');
  if (!v) return null;
  if (!/^\d{9}$/.test(v)) return 'A SIN is nine digits.';
  let sum = 0;
  for (let k = 0; k < 9; k++) {
    let d = Number(v[k]);
    if (k % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0 ? null : 'That SIN fails its check digit: a digit is wrong.';
}

/** A SIN as shown: only its last three digits. */
export function maskSin(sin: string | null | undefined): string {
  const v = (sin ?? '').replace(/\D/g, '');
  return v.length === 9 ? `*** *** ${v.slice(6)}` : '';
}

/** The reasons a Record of Employment is issued, by Service Canada's code. */
export const ROE_REASONS: { code: string; label: string }[] = [
  { code: 'A', label: 'Shortage of work / end of contract or season' },
  { code: 'B', label: 'Strike or lockout' },
  { code: 'C', label: 'Return to school' },
  { code: 'D', label: 'Illness or injury' },
  { code: 'E', label: 'Quit' },
  { code: 'F', label: 'Maternity' },
  { code: 'G', label: 'Retirement' },
  { code: 'H', label: 'Work-sharing' },
  { code: 'J', label: 'Apprentice training' },
  { code: 'K', label: 'Other' },
  { code: 'M', label: 'Dismissal or suspension' },
  { code: 'N', label: 'Leave of absence' },
  { code: 'P', label: 'Parental' },
  { code: 'Z', label: 'Compassionate care / family caregiver' },
];

/**
 * How far back a Record of Employment looks, in pay periods: the insurable
 * hours of the last 53 weeks (Block 15A) and each period's earnings (15C),
 * and the insurable earnings of the last 27 weeks (15B).
 */
export const ROE_LOOKBACK: Record<PayFrequency, { hours: number; earnings: number; code: string }> = {
  weekly: { hours: 53, earnings: 27, code: 'W' },
  biweekly: { hours: 27, earnings: 14, code: 'B' },
  semimonthly: { hours: 25, earnings: 13, code: 'S' },
  monthly: { hours: 13, earnings: 7, code: 'M' },
};

const iso = (d: Date) => d.toISOString().slice(0, 10);
const utc = (s: string) => new Date(`${s}T00:00:00Z`);

/** The pay period that follows one ending on `lastEnd`, for a frequency. */
export function nextPeriod(frequency: PayFrequency, lastEnd: string): { start: string; end: string } {
  const start = new Date(utc(lastEnd).getTime() + 86_400_000);
  if (frequency === 'weekly' || frequency === 'biweekly') {
    const days = frequency === 'weekly' ? 7 : 14;
    return { start: iso(start), end: iso(new Date(start.getTime() + (days - 1) * 86_400_000)) };
  }
  const y = start.getUTCFullYear(), m = start.getUTCMonth();
  if (frequency === 'monthly') return { start: iso(start), end: iso(new Date(Date.UTC(y, m + 1, 0))) };
  // Twice a month: the 1st to the 15th, and the 16th to the month's end.
  return start.getUTCDate() <= 15
    ? { start: iso(start), end: iso(new Date(Date.UTC(y, m, 15))) }
    : { start: iso(start), end: iso(new Date(Date.UTC(y, m + 1, 0))) };
}

/** The period a date falls in, when there is no earlier run to follow on from. */
export function periodContaining(frequency: PayFrequency, date: string): { start: string; end: string } {
  const d = utc(date);
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  if (frequency === 'monthly') return { start: iso(new Date(Date.UTC(y, m, 1))), end: iso(new Date(Date.UTC(y, m + 1, 0))) };
  if (frequency === 'semimonthly') {
    return d.getUTCDate() <= 15
      ? { start: iso(new Date(Date.UTC(y, m, 1))), end: iso(new Date(Date.UTC(y, m, 15))) }
      : { start: iso(new Date(Date.UTC(y, m, 16))), end: iso(new Date(Date.UTC(y, m + 1, 0))) };
  }
  // Weeks run Sunday to Saturday; two-week periods end on the Saturday of this week.
  const sunday = new Date(d.getTime() - d.getUTCDay() * 86_400_000);
  const days = frequency === 'weekly' ? 7 : 14;
  const start = frequency === 'weekly' ? sunday : new Date(sunday.getTime() - 7 * 86_400_000);
  return { start: iso(start), end: iso(new Date(start.getTime() + (days - 1) * 86_400_000)) };
}

/** Source deductions for a month's pay days are due on the 15th of the next month (a regular remitter). */
export function remittanceDueDate(period: string): string {
  const [y, m] = period.split('-').map(Number);
  return iso(new Date(Date.UTC(y, m, 15)));
}
