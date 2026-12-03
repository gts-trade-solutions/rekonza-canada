// ─────────────────────────────────────────────────────────────────────────────
// A lessee's lease schedule (migration 145), worked out once when the lease is
// entered and then kept, as documents are.
//
//   * The lease liability is the present value of the payments at the
//     lessee's incremental borrowing rate (or the rate implicit in the lease):
//     an annual rate, taken as rate ÷ payments a year for each period. Paid in
//     advance, the first payment is at commencement and is not discounted.
//   * Each period the liability accrues interest on what is still owed, and
//     each payment reduces it; the last period's interest absorbs the cents
//     the rounding left, so the liability ends at exactly nil.
//   * The right-of-use asset starts at the liability (no initial direct costs,
//     incentives or prepayments are added here). How it is used up depends on
//     the treatment:
//       finance      IFRS 16, an ASC 842 finance lease and an ASPE capital
//                    lease: straight-line depreciation over the lease term, and
//                    the interest, are the two charges;
//       single_cost  an ASC 842 operating lease: one straight-line lease cost,
//                    of which the interest accretes the liability and the rest
//                    amortizes the asset;
//       off          short-term or low-value leases under IFRS 16, short-term
//                    under ASC 842, and ASPE operating leases: the payments are
//                    rent, and nothing is on the balance sheet.
//
// The rest (migration 152):
//   * initial direct costs and payments made before commencement go into the
//     right-of-use asset, and incentives received come off it (IFRS 16.24,
//     ASC 842-20-30-5); an ASC 842 operating lease spreads them over the term
//     in its single straight-line cost;
//   * a lessor's lease: an operating lease is income as each payment falls
//     due; a finance (or sales-type, or direct financing) lease is a net
//     investment, the present value of the payments and of any unguaranteed
//     residual value, earning interest, the last period ending at the residual;
//   * a modification from a period's start: the periods left are planned again
//     (remainingSchedule) from the liability measured afresh and the asset
//     adjusted by the same amount.
// ─────────────────────────────────────────────────────────────────────────────

export type LeaseStandard = 'ifrs16' | 'asc842' | 'aspe';
export type LeaseClass = 'finance' | 'operating' | 'short_term' | 'low_value';
export type LeaseFrequency = 'monthly' | 'quarterly' | 'annual';
export type LeaseTiming = 'advance' | 'arrears';
export type LeaseTreatment = 'finance' | 'single_cost' | 'off';
export type LeaseRole = 'lessee' | 'lessor';

/** A lessor's classes: the asset stays and earns rent, or it is sold into a net investment. */
export const LESSOR_STANDARDS: { value: LeaseStandard; label: string; classes: { value: LeaseClass; label: string }[] }[] = [
  { value: 'ifrs16', label: 'IFRS 16 (and Ind AS 116)', classes: [{ value: 'operating', label: 'Operating lease: lease income' }, { value: 'finance', label: 'Finance lease: net investment in the lease' }] },
  { value: 'asc842', label: 'US GAAP (ASC 842)', classes: [{ value: 'operating', label: 'Operating lease: lease income' }, { value: 'finance', label: 'Sales-type or direct financing lease: net investment' }] },
  { value: 'aspe', label: 'ASPE (Section 3065)', classes: [{ value: 'operating', label: 'Operating lease: lease income' }, { value: 'finance', label: 'Sales-type or direct financing lease: net investment' }] },
];

export const LEASE_STANDARDS: { value: LeaseStandard; label: string; classes: { value: LeaseClass; label: string }[] }[] = [
  {
    value: 'ifrs16', label: 'IFRS 16 (and Ind AS 116)',
    classes: [
      { value: 'finance', label: 'On the balance sheet (right-of-use asset and lease liability)' },
      { value: 'short_term', label: 'Short-term (12 months or less): rent' },
      { value: 'low_value', label: 'Low-value asset: rent' },
    ],
  },
  {
    value: 'asc842', label: 'US GAAP (ASC 842)',
    classes: [
      { value: 'finance', label: 'Finance lease' },
      { value: 'operating', label: 'Operating lease (straight-line lease cost)' },
      { value: 'short_term', label: 'Short-term (12 months or less): rent' },
    ],
  },
  {
    value: 'aspe', label: 'ASPE (Section 3065)',
    classes: [
      { value: 'finance', label: 'Capital lease' },
      { value: 'operating', label: 'Operating lease: rent' },
    ],
  },
];

export const PERIOD_MONTHS: Record<LeaseFrequency, number> = { monthly: 1, quarterly: 3, annual: 12 };

/**
 * How a lease is kept in the books, from its framework and classification. A
 * lessor's finance lease is a net investment ('finance'); its operating lease
 * is income as invoiced ('off': nothing on the balance sheet from the lease).
 */
export function leaseTreatment(standard: LeaseStandard, cls: LeaseClass, role: LeaseRole = 'lessee'): LeaseTreatment {
  if (role === 'lessor') return cls === 'finance' ? 'finance' : 'off';
  if (cls === 'short_term' || cls === 'low_value') return 'off';
  if (standard === 'ifrs16') return 'finance';
  if (standard === 'asc842') return cls === 'finance' ? 'finance' : 'single_cost';
  return cls === 'finance' ? 'finance' : 'off';
}

export interface LeaseTerms {
  standard: LeaseStandard;
  classification: LeaseClass;
  commencement: string;
  termMonths: number;
  paymentCents: number;
  frequency: LeaseFrequency;
  timing: LeaseTiming;
  /** The annual discount rate, in per cent. */
  ratePct: number;
  role?: LeaseRole;
  /** A lessee's initial direct costs, payments made at or before commencement, and incentives received (migration 152). */
  idcCents?: number;
  prepaidCents?: number;
  incentiveCents?: number;
  /** A lessor's unguaranteed residual value at the end of a finance lease. */
  residualCents?: number;
}

/** What is wrong with a lease's terms, in the form's words; null when nothing is. */
export function leaseProblem(t: LeaseTerms): string | null {
  const std = (t.role === 'lessor' ? LESSOR_STANDARDS : LEASE_STANDARDS).find((s) => s.value === t.standard);
  if (!std) return 'Choose the framework the company follows: IFRS 16, US GAAP (ASC 842) or ASPE.';
  if (!std.classes.some((c) => c.value === t.classification)) {
    return `${std.label} has no "${t.classification.replace('_', '-')}" lease. Choose one of: ${std.classes.map((c) => c.label.split(' (')[0].split(':')[0]).join(', ')}.`;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t.commencement)) return 'Give the commencement date.';
  if (!Number.isInteger(t.termMonths) || t.termMonths < 1 || t.termMonths > 600) return 'Give the lease term in whole months (1 to 600).';
  const m = PERIOD_MONTHS[t.frequency];
  if (!m) return 'Choose how often the payments fall due: monthly, quarterly or yearly.';
  if (t.termMonths % m) return `A ${t.termMonths}-month term cannot be paid ${t.frequency}: make the term a whole number of payment periods.`;
  if (!(t.paymentCents > 0)) return 'Give the payment, above nil.';
  if (!(t.ratePct >= 0 && t.ratePct <= 50)) return 'Give the discount rate as a yearly per cent, 0 to 50.';
  if (t.classification === 'short_term' && t.termMonths > 12) return 'A short-term lease is 12 months or less. A longer one goes on the balance sheet.';
  for (const [v, what] of [[t.idcCents, 'initial direct costs'], [t.prepaidCents, 'payments made before commencement'], [t.incentiveCents, 'incentives'], [t.residualCents, 'residual value']] as const) {
    if (v != null && !(v >= 0)) return `The ${what} cannot be negative.`;
  }
  if (t.role === 'lessor' && (t.idcCents || t.prepaidCents || t.incentiveCents)) return 'Initial direct costs, prepayments and incentives here are the lessee\'s; a lessor enters the payments and any residual value.';
  if (t.role !== 'lessor' && t.residualCents) return 'A residual value is entered on the lessor\'s lease.';
  return null;
}

/** yyyy-mm-dd plus whole months; a day past the month's end becomes its last day. */
export function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, last))).toISOString().slice(0, 10);
}

export function addDays(iso: string, n: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

export interface LeasePeriodRow {
  period: number;
  start: string;
  end: string;
  paymentDate: string;
  paymentCents: number;
  interestCents: number;
  rouChargeCents: number;
  leaseCostCents: number;
  closingLiabilityCents: number;
  closingRouCents: number;
}

export interface LeaseSchedule {
  treatment: LeaseTreatment;
  periods: number;
  ratePerPeriod: number;
  initialLiabilityCents: number;
  initialRouCents: number;
  rows: LeasePeriodRow[];
  totalPaymentsCents: number;
  totalInterestCents: number;
}

/** The present value of n level payments at r a period, paid in advance or in arrears. */
export function presentValue(paymentCents: number, n: number, r: number, timing: LeaseTiming): number {
  if (r === 0) return paymentCents * n;
  const arrears = paymentCents * (1 - (1 + r) ** -n) / r;
  return timing === 'advance' ? arrears * (1 + r) : arrears;
}

interface BuildInput {
  treatment: LeaseTreatment; n: number; m: number; r: number; P: number; timing: LeaseTiming;
  start: string; firstPeriod: number; L0: number; rou0: number;
  /** The single lease cost's total over the periods (ASC 842 operating). */
  costTotal: number;
  /** What the liability (a lessor's net investment) ends at: nil, or the residual value. */
  endAt: number;
}

/** The periods of a schedule, from a liability and an asset that are known at its start. */
function buildRows(b: BuildInput): LeasePeriodRow[] {
  const rows: LeasePeriodRow[] = [];
  const onBalance = b.treatment !== 'off';
  let L = b.L0;
  let rou = b.rou0;
  const dep = b.n ? Math.round(b.rou0 / b.n) : 0;
  const level = b.n ? Math.round(b.costTotal / b.n) : 0;
  for (let k = 1; k <= b.n; k++) {
    const start = addMonths(b.start, (k - 1) * b.m);
    const end = addDays(addMonths(b.start, k * b.m), -1);
    const paymentDate = b.timing === 'advance' ? start : end;
    const last = k === b.n;
    let interest = 0, charge = 0, cost = 0;
    if (onBalance) {
      // In advance the payment comes first and interest runs on what is left; in arrears the other way.
      const base = b.timing === 'advance' ? L - b.P : L;
      // The last period's interest takes what the rounding left, so the balance ends where it should.
      interest = last ? b.endAt + b.P - L : Math.round(base * b.r);
      L = L + interest - b.P;
      if (last) L = b.endAt;
      if (b.treatment === 'finance') {
        charge = last ? rou : dep;
      } else {
        // ASC 842 operating: one straight-line cost, of which the interest accretes the liability and the rest amortizes the asset.
        cost = level;
        charge = last ? rou : cost - interest;
        // The last period takes what the rounding left, and its cost is what it charges, so its entry balances.
        if (last) cost = charge + interest;
      }
      rou -= charge;
    } else {
      cost = b.P;
    }
    rows.push({
      period: b.firstPeriod + k - 1, start, end, paymentDate, paymentCents: b.P, interestCents: interest, rouChargeCents: charge, leaseCostCents: cost,
      closingLiabilityCents: L, closingRouCents: onBalance ? rou : 0,
    });
  }
  return rows;
}

export function leaseSchedule(t: LeaseTerms): LeaseSchedule {
  const problem = leaseProblem(t);
  if (problem) throw new Error(problem);
  const role = t.role ?? 'lessee';
  const treatment = leaseTreatment(t.standard, t.classification, role);
  const m = PERIOD_MONTHS[t.frequency];
  const n = t.termMonths / m;
  const r = t.ratePct / 100 / (12 / m);
  const P = t.paymentCents;
  const onBalance = treatment !== 'off';
  const residual = role === 'lessor' && onBalance ? t.residualCents ?? 0 : 0;
  // The liability (a lessor's net investment): the payments' present value, and the residual's.
  const L0 = onBalance ? Math.round(presentValue(P, n, r, t.timing) + residual / (1 + r) ** n) : 0;
  const extras = role === 'lessee' ? (t.idcCents ?? 0) + (t.prepaidCents ?? 0) - (t.incentiveCents ?? 0) : 0;
  const rou0 = role === 'lessee' && onBalance ? L0 + extras : 0;
  if (rou0 < 0) throw new Error('The incentives come to more than the right-of-use asset: check them.');
  const rows = buildRows({
    treatment: role === 'lessor' && onBalance ? 'finance' : treatment, n, m, r, P, timing: t.timing, start: t.commencement, firstPeriod: 1,
    L0, rou0, costTotal: P * n + extras, endAt: residual,
  });
  // A lessor's net investment has no asset of its own to depreciate here: the asset left the books at commencement.
  if (role === 'lessor') for (const x of rows) { x.rouChargeCents = 0; x.closingRouCents = 0; }
  return {
    treatment, periods: n, ratePerPeriod: r, initialLiabilityCents: L0, initialRouCents: rou0, rows,
    totalPaymentsCents: P * n, totalInterestCents: rows.reduce((s, x) => s + x.interestCents, 0),
  };
}

export interface Remeasure {
  treatment: LeaseTreatment;
  /** The first period planned again, and its start: the modification's effective date. */
  fromPeriod: number; start: string;
  /** Months left from the effective date under the revised terms. */
  monthsLeft: number;
  paymentCents: number; ratePct: number; frequency: LeaseFrequency; timing: LeaseTiming;
  /** The liability and the asset as carried just before the effective date (the asset not yet adjusted). */
  liabilityCents: number; rouCents: number;
}

/**
 * A modification or remeasurement (IFRS 16.39–46, ASC 842-10-35-4 and
 * 842-20-35-5): the liability measured again at the present value of the
 * payments left at the revised rate; the asset adjusted by the same amount,
 * to nil at most, any excess a gain; and the periods left planned again from
 * the new figures. Off the balance sheet, only the payments change.
 */
export function remainingSchedule(x: Remeasure) {
  const m = PERIOD_MONTHS[x.frequency];
  if (!Number.isInteger(x.monthsLeft / m) || x.monthsLeft < m) throw new Error(`The months left must be a whole number of ${x.frequency} periods, at least one.`);
  if (!(x.paymentCents > 0)) throw new Error('Give the revised payment, above nil.');
  if (!(x.ratePct >= 0 && x.ratePct <= 50)) throw new Error('Give the revised rate as a yearly per cent, 0 to 50.');
  const n = x.monthsLeft / m;
  const r = x.ratePct / 100 / (12 / m);
  const onBalance = x.treatment !== 'off';
  const L1 = onBalance ? Math.round(presentValue(x.paymentCents, n, r, x.timing)) : 0;
  const delta = L1 - x.liabilityCents;
  const rouAfter = x.rouCents + delta;
  const gain = onBalance && rouAfter < 0 ? -rouAfter : 0;
  const rou1 = onBalance ? Math.max(0, rouAfter) : 0;
  // ASC 842 operating: what is left of the single cost is the payments left and the asset's excess over the liability.
  const costTotal = x.paymentCents * n + (rou1 - L1);
  const rows = buildRows({ treatment: x.treatment, n, m, r, P: x.paymentCents, timing: x.timing, start: x.start, firstPeriod: x.fromPeriod, L0: L1, rou0: rou1, costTotal, endAt: 0 });
  return { liabilityAfterCents: L1, liabilityDeltaCents: onBalance ? delta : 0, rouAdjustmentCents: onBalance ? rou1 - x.rouCents : 0, gainCents: gain, rouAfterCents: rou1, rows, periods: n };
}

/**
 * The lease liability on a date, as the books carry it once every payment due
 * by then has been billed and every period ended by then posted: what was
 * recognized at commencement, less the payments made, plus the interest of
 * the periods ended.
 */
export function liabilityOn(initialCents: number, rows: Pick<LeasePeriodRow, 'paymentDate' | 'end' | 'paymentCents' | 'interestCents'>[], date: string): number {
  let L = initialCents;
  for (const x of rows) {
    if (x.paymentDate <= date) L -= x.paymentCents;
    if (x.end <= date) L += x.interestCents;
  }
  return L;
}

/** The right-of-use asset, net, on a date: what was recognized, less the charges of the periods ended. */
export function rouOn(initialCents: number, rows: Pick<LeasePeriodRow, 'end' | 'rouChargeCents'>[], date: string): number {
  return rows.reduce((v, x) => (x.end <= date ? v - x.rouChargeCents : v), initialCents);
}

/**
 * The maturity analysis a lessee discloses (IFRS 16.58, ASC 842-20-50-6):
 * the undiscounted payments still to come after a date, year by year for five
 * years and then the rest, their total, the interest still in them, and the
 * liability they come to.
 */
export function maturity(initialCents: number, rows: LeasePeriodRow[], date: string) {
  const years = [0, 0, 0, 0, 0];
  let later = 0;
  for (const x of rows) {
    if (x.paymentDate <= date) continue;
    let y = 0;
    while (y < 5 && x.paymentDate > addMonths(date, 12 * (y + 1))) y++;
    if (y < 5) years[y] += x.paymentCents; else later += x.paymentCents;
  }
  const total = years.reduce((s, v) => s + v, 0) + later;
  const liability = liabilityOn(initialCents, rows, date);
  return { years, later, total, interest: total - liability, liability };
}

/** The part of the liability on a date that is paid off within twelve months: the current portion. */
export function currentPortion(initialCents: number, rows: LeasePeriodRow[], date: string): number {
  return liabilityOn(initialCents, rows, date) - liabilityOn(initialCents, rows, addMonths(date, 12));
}
