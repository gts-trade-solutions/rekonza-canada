// ─────────────────────────────────────────────────────────────────────────────
// Employer payroll taxes in Canada, beyond CPP, EI and QPIP (2026-12-02): what
// the employer alone pays on its payroll, by province.
//
//   Quebec   Health Services Fund (HSF): a rate on Quebec wages set by the
//            employer's total payroll; labour standards (CNT) on each
//            employee's pay up to the maximum insurable earnings; the
//            workforce skills development fund (WSDRF), 1% of payroll when it
//            is over $2 million, less what was spent on training; and CNESST,
//            the workplace insurance rate on insurable earnings.
//   Ontario  Employer Health Tax (EHT): a rate by total Ontario remuneration,
//            on what is over the exemption.
//   BC       Employer Health Tax: nothing to $1 million, a notch rate on what
//            is over it to $1.5 million, then a flat rate on all of it.
//   Manitoba Health and Post Secondary Education Tax Levy: the same shape.
//   NL       Health and Post-Secondary Education Tax (HAPSET): a rate on what
//            is over the exemption.
//   Workers' compensation everywhere else (WSIB, WorkSafeBC, WCB…): the rate
//   the board assigned the employer, on insurable earnings up to its maximum.
//
// Where the figures come from (read 2 December 2026):
//   * HSF: the 1.65% / 1.25% rates to $1 million, 4.26% from $7.8 million, and
//     the formulas between (W = 1.2662 + 0.3838 S; 0.8074 + 0.4426 S in the
//     primary and manufacturing sectors) from a payroll provider's 2026 year-end
//     guide (PowerPay); the $7.8 million threshold fixed from 2026 per Revenu
//     Québec's 2026 changes page. Revenu Québec refuses automated reading, so
//     its own table was not seen.
//   * CNT 0.06% to $103,000 and WSDRF 1% over $2 million: the CFIB's 2026
//     payroll tables; $103,000 is also 2026's QPIP maximum (Revenu Québec).
//   * Ontario EHT: the $1 million exemption, 0.98% to $200,000 and 1.95% over
//     $400,000 confirmed by Ontario's examples; the brackets between are the
//     long-standing published table, not re-read here.
//   * BC EHT: $1 million, 5.85% to $1.5 million, 1.95% above (2024 onward).
//   * Manitoba: $2.5 million exempt, 4.3% of the excess to $5 million, 2.15% of
//     all payroll above (Manitoba Finance's payroll tax page); 2025's were
//     $2.25 million and $4.5 million.
//   * NL HAPSET: 2% over $2 million.
// A payroll professional should confirm them before they are relied on.
// ─────────────────────────────────────────────────────────────────────────────

export interface EmployerTaxTable {
  year: number;
  hsf: { lower: number; upper: number; low: { other: number; primary: number }; high: number; formula: { other: [number, number]; primary: [number, number] } };
  cnt: { ratePct: number; maxCents: number };
  wsdrf: { thresholdCents: number; ratePct: number };
  ontario: { exemptionCents: number; eligibleUpToCents: number; brackets: [uptoCents: number, ratePct: number][]; topPct: number };
  bc: { exemptionCents: number; notchToCents: number; notchPct: number; flatPct: number };
  manitoba: { exemptionCents: number; notchToCents: number; notchPct: number; flatPct: number };
  nl: { exemptionCents: number; ratePct: number };
  /** The default maximum insurable earnings for CNESST: 2026's QPIP maximum. */
  cnesstMaxCents: number;
}

const M = 100_000_000; // a million dollars, in cents

const ONTARIO_BRACKETS: [number, number][] = [
  [200_000_00, 0.98], [230_000_00, 1.101], [260_000_00, 1.223], [290_000_00, 1.344], [320_000_00, 1.465],
  [350_000_00, 1.586], [380_000_00, 1.708], [400_000_00, 1.829],
];

export const EMPLOYER_TAX_TABLES: Record<number, EmployerTaxTable> = {
  2025: {
    year: 2025,
    hsf: { lower: 1 * M, upper: 7.8 * M, low: { other: 1.65, primary: 1.25 }, high: 4.26, formula: { other: [1.2662, 0.3838], primary: [0.8074, 0.4426] } },
    cnt: { ratePct: 0.06, maxCents: 98_000_00 },
    wsdrf: { thresholdCents: 2 * M, ratePct: 1 },
    ontario: { exemptionCents: 1 * M, eligibleUpToCents: 5 * M, brackets: ONTARIO_BRACKETS, topPct: 1.95 },
    bc: { exemptionCents: 1 * M, notchToCents: 1.5 * M, notchPct: 5.85, flatPct: 1.95 },
    manitoba: { exemptionCents: 2.25 * M, notchToCents: 4.5 * M, notchPct: 4.3, flatPct: 2.15 },
    nl: { exemptionCents: 2 * M, ratePct: 2 },
    cnesstMaxCents: 98_000_00,
  },
  2026: {
    year: 2026,
    hsf: { lower: 1 * M, upper: 7.8 * M, low: { other: 1.65, primary: 1.25 }, high: 4.26, formula: { other: [1.2662, 0.3838], primary: [0.8074, 0.4426] } },
    cnt: { ratePct: 0.06, maxCents: 103_000_00 },
    wsdrf: { thresholdCents: 2 * M, ratePct: 1 },
    ontario: { exemptionCents: 1 * M, eligibleUpToCents: 5 * M, brackets: ONTARIO_BRACKETS, topPct: 1.95 },
    bc: { exemptionCents: 1 * M, notchToCents: 1.5 * M, notchPct: 5.85, flatPct: 1.95 },
    manitoba: { exemptionCents: 2.5 * M, notchToCents: 5 * M, notchPct: 4.3, flatPct: 2.15 },
    nl: { exemptionCents: 2 * M, ratePct: 2 },
    cnesstMaxCents: 103_000_00,
  },
};

/** The table for a year; a later year takes the last one published, and says so. */
export function employerTaxTable(year: number): { table: EmployerTaxTable; note: string | null } {
  if (EMPLOYER_TAX_TABLES[year]) return { table: EMPLOYER_TAX_TABLES[year], note: null };
  const known = Object.keys(EMPLOYER_TAX_TABLES).map(Number).sort((a, b) => a - b);
  const use = year > known.at(-1)! ? known.at(-1)! : known[0];
  return { table: EMPLOYER_TAX_TABLES[use], note: `Employer tax figures for ${year} are not in yet: ${use}'s are used.` };
}

const pct = (cents: number, p: number) => Math.round((cents * p) / 100);

/** The HSF rate for a total payroll, in %, to two decimals as Revenu Québec rounds it. */
export function hsfRate(totalPayrollCents: number, sector: 'other' | 'primary', t: EmployerTaxTable): number {
  if (totalPayrollCents <= t.hsf.lower) return t.hsf.low[sector];
  if (totalPayrollCents >= t.hsf.upper) return t.hsf.high;
  const [a, b] = t.hsf.formula[sector];
  return Math.round((a + b * (totalPayrollCents / M)) * 100 + 1e-9) / 100;
}

/** Ontario's rate for a year's total Ontario remuneration (before the exemption). */
export function ontarioRate(totalCents: number, t: EmployerTaxTable): number {
  return t.ontario.brackets.find(([upto]) => totalCents <= upto)?.[1] ?? t.ontario.topPct;
}

/** A notched levy (BC, Manitoba): nothing to the exemption, the notch rate on the excess, then the flat rate on all. */
export function notchedLevy(payrollCents: number, o: { exemptionCents: number; notchToCents: number; notchPct: number; flatPct: number }): number {
  if (payrollCents <= o.exemptionCents) return 0;
  if (payrollCents <= o.notchToCents) return pct(payrollCents - o.exemptionCents, o.notchPct);
  return pct(payrollCents, o.flatPct);
}

export type EmployerTaxKey = 'hsf' | 'cnt' | 'wsdrf' | 'cnesst' | 'eht_on' | 'eht_bc' | 'levy_mb' | 'hapset_nl' | 'wcb';
/** Which payable each tax is owed on. */
export const LIABILITY: Record<EmployerTaxKey, 'eht' | 'quebec' | 'wcb'> = {
  hsf: 'quebec', cnt: 'quebec', wsdrf: 'quebec', cnesst: 'wcb', eht_on: 'eht', eht_bc: 'eht', levy_mb: 'eht', hapset_nl: 'eht', wcb: 'wcb',
};
export const TAX_LABEL: Record<EmployerTaxKey, string> = {
  hsf: 'Quebec Health Services Fund', cnt: 'Quebec labour standards (CNT)', wsdrf: 'Quebec workforce skills fund (WSDRF)', cnesst: 'CNESST (Quebec workplace insurance)',
  eht_on: 'Ontario Employer Health Tax', eht_bc: 'BC Employer Health Tax', levy_mb: 'Manitoba health and education levy', hapset_nl: 'NL HAPSET', wcb: 'Workers\' compensation (other provinces)',
};
/** When each is paid, as the authorities set it; the screen shows these beside the figures. */
export const DUE: Record<EmployerTaxKey, string> = {
  hsf: 'With Quebec source deductions to Revenu Québec, by their due date; balanced on the RLZ-1.S by the end of February.',
  cnt: 'Once a year, with the RLZ-1.S summary, by the end of February.',
  wsdrf: 'Once a year, with the RLZ-1.S summary, by the end of February, less what was spent on training.',
  cnesst: 'With Quebec source deductions to Revenu Québec.',
  eht_on: 'Monthly instalments by the 15th of the next month when the year\'s Ontario payroll is over $600,000; the annual return by 15 March.',
  eht_bc: 'Quarterly instalments (15 June, 15 September, 15 December) when BC payroll is over $1.5 million; the annual return by 31 March.',
  levy_mb: 'Monthly, by the 15th of the next month, once payroll is over the exemption; the annual return by 31 March.',
  hapset_nl: 'Monthly, once payroll is over the exemption; an annual return.',
  wcb: 'As the board bills it: monthly, quarterly or yearly.',
};

/** What one year-to-date point needs: payroll by province, and per employee for the capped contributions. */
export interface PayrollToDate {
  totalCents: number;
  byProvince: Record<string, number>;
  /** Each employee's pay so far this year, by province of employment. */
  employees: { province: string; grossCents: number }[];
}

export interface EmployerTaxSettings {
  hsfSector: 'other' | 'primary';
  /** Exemptions claimed (associated employers share one); null for the table's own. */
  exemptions: { on?: number | null; bc?: number | null; mb?: number | null; nl?: number | null };
  /** Workers' compensation rates (per $100 of insurable earnings, as %) and maximums, by province; QC is CNESST. */
  wcb: Record<string, { ratePct: number; maxCents?: number | null }>;
  /** Spent on eligible training in a year, which the WSDRF contribution is reduced by. */
  wsdrfTraining: Record<string, number>;
}

/**
 * The employer taxes owed on the payroll so far this year. `annualCents` is
 * the year's total payroll as best known (the year's own once it is over), for
 * the rates that a year's total sets (HSF, Ontario's bracket, WSDRF's threshold).
 */
export function employerTaxesToDate(t: EmployerTaxTable, s: EmployerTaxSettings, ytd: PayrollToDate, annual: { totalCents: number; ontarioCents: number }, year: number): Record<EmployerTaxKey, number> {
  const qc = ytd.byProvince.QC ?? 0;
  const capped = (province: string, max: number) => ytd.employees.filter((e) => e.province === province).reduce((sum, e) => sum + Math.min(e.grossCents, max), 0);
  const wcbFor = (province: string) => {
    const w = s.wcb[province];
    if (!w || !(w.ratePct > 0)) return 0;
    return pct(capped(province, w.maxCents ?? (province === 'QC' ? t.cnesstMaxCents : Number.MAX_SAFE_INTEGER)), w.ratePct);
  };
  const ontarioExemption = s.exemptions.on ?? (annual.totalCents <= t.ontario.eligibleUpToCents ? t.ontario.exemptionCents : 0);
  const training = s.wsdrfTraining[String(year)] ?? 0;
  return {
    hsf: pct(qc, hsfRate(annual.totalCents, s.hsfSector, t)),
    cnt: pct(capped('QC', t.cnt.maxCents), t.cnt.ratePct),
    wsdrf: qc > 0 && annual.totalCents > t.wsdrf.thresholdCents ? Math.max(0, pct(qc, t.wsdrf.ratePct) - training) : 0,
    cnesst: wcbFor('QC'),
    eht_on: pct(Math.max(0, (ytd.byProvince.ON ?? 0) - ontarioExemption), ontarioRate(annual.ontarioCents, t)),
    eht_bc: notchedLevy(ytd.byProvince.BC ?? 0, { ...t.bc, exemptionCents: s.exemptions.bc ?? t.bc.exemptionCents }),
    levy_mb: notchedLevy(ytd.byProvince.MB ?? 0, { ...t.manitoba, exemptionCents: s.exemptions.mb ?? t.manitoba.exemptionCents }),
    hapset_nl: pct(Math.max(0, (ytd.byProvince.NL ?? 0) - (s.exemptions.nl ?? t.nl.exemptionCents)), t.nl.ratePct),
    wcb: Object.keys(s.wcb).filter((p) => p !== 'QC').reduce((sum, p) => sum + wcbFor(p), 0),
  };
}
