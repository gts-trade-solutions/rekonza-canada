// ─────────────────────────────────────────────────────────────────────────────
// Canadian payroll: the figures of each year (migration 141).
//
// Everything a pay run needs that changes from year to year, as the CRA's
// Payroll Deductions Formulas (T4127) print it: the federal and provincial
// rates, income thresholds and constants, the basic personal amounts, and the
// CPP, QPP, EI and QPIP rates and maximums. The year a pay day falls in
// decides which table is used.
//
// Where the figures come from:
//   2026 and 2027, federal and every province but Quebec: T4127, 124th edition
//     (effective 1 January 2027), whose Chapter 8 also prints the 2026 values.
//     Each constant K is checked against its thresholds and rates in
//     scripts/tests/canada-payroll.test.ts, so a mistyped figure fails a test.
//   Quebec income tax 2026: Revenu Québec's TP-1015.F-V figures as published
//     (basic amount $18,952, indexation 2.05%, deduction for workers $1,450).
//     Revenu Québec had not published 2027 when this was written: a 2027 pay
//     uses the 2026 Quebec table and says so on the run (quebecNote).
//
// A year not in this file uses the latest one before it, and says so.
// These are a payroll program's tables: have them checked against the CRA's
// Payroll Deductions Online Calculator before the first real pay run.
// ─────────────────────────────────────────────────────────────────────────────

import type { Province } from '../tax/canada';

/** Rates by income: thresholds[i] is where rates[i] starts; constants[i] is T4127's K (or KP) for that row. */
export interface Brackets { thresholds: number[]; rates: number[]; constants: number[] }

export interface PensionPlan {
  /** The employee's rate on pensionable earnings above the exemption (the employer pays the same). */
  rate: number;
  /** The base part of that rate: its contributions earn the tax credit; the rest is deducted from income. */
  baseRate: number;
  ympe: number;
  exemption: number;
  max: number;
  maxBase: number;
  /** The second additional contribution, on earnings between the YMPE and the YAMPE. */
  rate2: number;
  yampe: number;
  max2: number;
}

export interface CaYear {
  year: number;
  federal: Brackets & {
    /** The basic personal amount: bpaMax up to bpaFrom of net income, falling to bpaMin at bpaTo. */
    bpaMax: number; bpaMin: number; bpaFrom: number; bpaTo: number;
    /** The Canada employment amount. */
    cea: number;
    quebecAbatement: number;
  };
  /** Every province and territory but Quebec, whose income tax is Revenu Québec's (quebec, below). */
  provinces: Record<Exclude<Province, 'QC'>, Brackets & {
    /** The basic personal amount; 'federal' where it is the federal one (Yukon). */
    basic: number | 'federal';
  }>;
  cpp: PensionPlan;
  qpp: PensionPlan;
  ei: { rate: number; mie: number; max: number; employerMultiple: number; quebecRate: number; quebecMax: number };
  qpip: { rate: number; employerRate: number; mie: number; max: number; maxEmployer: number };
  ontario: { surtax: [number, number]; surtaxRates: [number, number]; reductionBasic: number };
  bc: { reductionMax: number; reductionFrom: number; reductionRate: number };
  /** Manitoba's basic personal amount falls to nothing between these incomes. */
  manitoba: { bpaFrom: number; bpaTo: number };
  quebec: {
    /** The year these figures are for: an earlier one when Revenu Québec has not published this year's. */
    tablesOf: number;
    thresholds: number[]; rates: number[];
    basic: number;
    /** The deduction for workers: a rate of employment income, to a yearly maximum. */
    workerRate: number; workerMax: number;
  };
}

const QUEBEC_2026: CaYear['quebec'] = {
  tablesOf: 2026,
  thresholds: [0, 54_345, 108_680, 132_245],
  rates: [0.14, 0.19, 0.24, 0.2575],
  basic: 18_952,
  workerRate: 0.06, workerMax: 1_450,
};

/** Ontario Health Premium: the same in every year since 2004 (T4127's V2). */
export const ONTARIO_HEALTH_PREMIUM: { over: number; base: number; rate: number; cap: number }[] = [
  { over: 20_000, base: 0, rate: 0.06, cap: 300 },
  { over: 36_000, base: 300, rate: 0.06, cap: 450 },
  { over: 48_000, base: 450, rate: 0.25, cap: 600 },
  { over: 72_000, base: 600, rate: 0.25, cap: 750 },
  { over: 200_000, base: 750, rate: 0.25, cap: 900 },
];

const Y2026: CaYear = {
  year: 2026,
  federal: {
    thresholds: [0, 58_523, 117_045, 181_440, 258_482],
    rates: [0.14, 0.205, 0.26, 0.29, 0.33],
    constants: [0, 3_804, 10_241, 15_685, 26_024],
    bpaMax: 16_452, bpaMin: 14_829, bpaFrom: 181_440, bpaTo: 258_482,
    cea: 1_501,
    quebecAbatement: 0.165,
  },
  provinces: {
    AB: { thresholds: [0, 61_200, 154_259, 185_111, 246_813, 370_220], rates: [0.08, 0.10, 0.12, 0.13, 0.14, 0.15], constants: [0, 1_224, 4_309, 6_160, 8_628, 12_331], basic: 22_769 },
    BC: { thresholds: [0, 50_363, 100_728, 115_648, 140_430, 190_405, 265_545], rates: [0.056, 0.077, 0.105, 0.1229, 0.147, 0.168, 0.205], constants: [0, 1_058, 3_878, 5_948, 9_332, 13_331, 23_156], basic: 13_216 },
    MB: { thresholds: [0, 47_000, 100_000], rates: [0.108, 0.1275, 0.174], constants: [0, 917, 5_567], basic: 15_780 },
    NB: { thresholds: [0, 52_333, 104_666, 193_861], rates: [0.094, 0.14, 0.16, 0.195], constants: [0, 2_407, 4_501, 11_286], basic: 13_664 },
    NL: { thresholds: [0, 44_678, 89_354, 159_528, 223_340, 285_319, 570_638, 1_141_275], rates: [0.087, 0.145, 0.158, 0.178, 0.198, 0.208, 0.213, 0.218], constants: [0, 2_591, 3_753, 6_943, 11_410, 14_263, 17_117, 22_823], basic: 13_094 },
    NS: { thresholds: [0, 30_995, 61_991, 97_417, 157_124], rates: [0.0879, 0.1495, 0.1667, 0.175, 0.21], constants: [0, 1_909, 2_976, 3_784, 9_283], basic: 11_932 },
    NT: { thresholds: [0, 53_003, 106_009, 172_346], rates: [0.059, 0.086, 0.122, 0.1405], constants: [0, 1_431, 5_247, 8_436], basic: 18_198 },
    NU: { thresholds: [0, 55_801, 111_602, 181_439], rates: [0.04, 0.07, 0.09, 0.115], constants: [0, 1_674, 3_906, 8_442], basic: 19_659 },
    ON: { thresholds: [0, 53_891, 107_785, 150_000, 220_000], rates: [0.0505, 0.0915, 0.1116, 0.1216, 0.1316], constants: [0, 2_210, 4_376, 5_876, 8_076], basic: 12_989 },
    PE: { thresholds: [0, 33_928, 65_820, 106_890, 142_520, 200_000], rates: [0.095, 0.1347, 0.166, 0.1762, 0.19, 0.20], constants: [0, 1_347, 3_407, 4_497, 6_464, 8_464], basic: 15_000 },
    SK: { thresholds: [0, 54_532, 155_805], rates: [0.105, 0.125, 0.145], constants: [0, 1_091, 4_207], basic: 20_381 },
    YT: { thresholds: [0, 58_523, 117_045, 181_440, 500_000], rates: [0.064, 0.09, 0.109, 0.128, 0.15], constants: [0, 1_522, 3_745, 7_193, 18_193], basic: 'federal' },
  },
  cpp: { rate: 0.0595, baseRate: 0.0495, ympe: 74_600, exemption: 3_500, max: 4_230.45, maxBase: 3_519.45, rate2: 0.04, yampe: 85_000, max2: 416 },
  qpp: { rate: 0.063, baseRate: 0.053, ympe: 74_600, exemption: 3_500, max: 4_479.30, maxBase: 3_768.30, rate2: 0.04, yampe: 85_000, max2: 416 },
  ei: { rate: 0.0163, mie: 68_900, max: 1_123.07, employerMultiple: 1.4, quebecRate: 0.013, quebecMax: 895.70 },
  qpip: { rate: 0.0043, employerRate: 0.00602, mie: 103_000, max: 442.90, maxEmployer: 620.06 },
  ontario: { surtax: [5_818, 7_446], surtaxRates: [0.20, 0.36], reductionBasic: 300 },
  bc: { reductionMax: 575, reductionFrom: 25_570, reductionRate: 0.0356 },
  manitoba: { bpaFrom: 200_000, bpaTo: 400_000 },
  quebec: QUEBEC_2026,
};

const Y2027: CaYear = {
  year: 2027,
  federal: {
    thresholds: [0, 60_044, 120_088, 186_157, 265_203],
    rates: [0.14, 0.205, 0.26, 0.29, 0.33],
    constants: [0, 3_903, 10_508, 16_092, 26_701],
    bpaMax: 16_879, bpaMin: 15_214, bpaFrom: 186_157, bpaTo: 265_203,
    cea: 1_540,
    quebecAbatement: 0.165,
  },
  provinces: {
    AB: { thresholds: [0, 62_424, 157_344, 188_813, 251_750, 377_625], rates: [0.08, 0.10, 0.12, 0.13, 0.14, 0.15], constants: [0, 1_248, 4_395, 6_283, 8_801, 12_577], basic: 23_225 },
    // British Columbia has paused indexation from 2027: its thresholds are 2026's.
    BC: { thresholds: [0, 50_363, 100_728, 115_648, 140_430, 190_405, 265_545], rates: [0.056, 0.077, 0.105, 0.1229, 0.147, 0.168, 0.205], constants: [0, 1_058, 3_878, 5_948, 9_332, 13_331, 23_156], basic: 13_216 },
    MB: { thresholds: [0, 47_000, 100_000], rates: [0.108, 0.1275, 0.174], constants: [0, 917, 5_567], basic: 15_780 },
    NB: { thresholds: [0, 53_693, 107_388, 198_902], rates: [0.094, 0.14, 0.16, 0.195], constants: [0, 2_470, 4_618, 11_579], basic: 14_019 },
    NL: { thresholds: [0, 46_152, 92_303, 164_792, 230_710, 294_734, 589_469, 1_178_938], rates: [0.087, 0.145, 0.158, 0.178, 0.198, 0.208, 0.213, 0.218], constants: [0, 2_677, 3_877, 7_173, 11_787, 14_734, 17_681, 23_576], basic: 15_495 },
    NS: { thresholds: [0, 32_080, 64_160, 100_827, 162_624], rates: [0.0879, 0.1495, 0.1667, 0.175, 0.21], constants: [0, 1_976, 3_080, 3_917, 9_608], basic: 12_350 },
    NT: { thresholds: [0, 54_381, 108_765, 176_827], rates: [0.059, 0.086, 0.122, 0.1405], constants: [0, 1_468, 5_384, 8_655], basic: 18_672 },
    NU: { thresholds: [0, 57_252, 114_503, 186_156], rates: [0.04, 0.07, 0.09, 0.115], constants: [0, 1_718, 4_008, 8_662], basic: 20_170 },
    ON: { thresholds: [0, 55_023, 110_049, 150_000, 220_000], rates: [0.0505, 0.0915, 0.1116, 0.1216, 0.1316], constants: [0, 2_256, 4_468, 5_968, 8_168], basic: 13_261 },
    PE: { thresholds: [0, 33_928, 65_820, 106_890, 142_520, 200_000], rates: [0.095, 0.1347, 0.166, 0.1762, 0.19, 0.20], constants: [0, 1_347, 3_407, 4_497, 6_464, 8_464], basic: 15_000 },
    SK: { thresholds: [0, 55_950, 159_856], rates: [0.105, 0.125, 0.145], constants: [0, 1_119, 4_316], basic: 21_411 },
    YT: { thresholds: [0, 60_044, 120_088, 186_157, 500_000], rates: [0.064, 0.09, 0.109, 0.128, 0.15], constants: [0, 1_561, 3_843, 7_380, 18_380], basic: 'federal' },
  },
  // The base CPP rate falls from 4.95% to 4.75% on 1 January 2027 (9.90% to 9.50% for employee and employer together).
  cpp: { rate: 0.0575, baseRate: 0.0475, ympe: 76_700, exemption: 3_500, max: 4_209, maxBase: 3_477, rate2: 0.04, yampe: 87_400, max2: 428 },
  qpp: { rate: 0.063, baseRate: 0.053, ympe: 76_700, exemption: 3_500, max: 4_611.60, maxBase: 3_879.60, rate2: 0.04, yampe: 87_400, max2: 428 },
  ei: { rate: 0.0164, mie: 70_800, max: 1_161.12, employerMultiple: 1.4, quebecRate: 0.0129, quebecMax: 913.32 },
  qpip: { rate: 0.0043, employerRate: 0.00602, mie: 106_000, max: 455.80, maxEmployer: 638.12 },
  ontario: { surtax: [5_940, 7_603], surtaxRates: [0.20, 0.36], reductionBasic: 306 },
  bc: { reductionMax: 690, reductionFrom: 25_570, reductionRate: 0.0356 },
  manitoba: { bpaFrom: 200_000, bpaTo: 400_000 },
  // Not published by Revenu Québec when this was written: 2026's, until it is.
  quebec: QUEBEC_2026,
};

export const CA_YEARS: CaYear[] = [Y2026, Y2027];

/** The tables for a pay day's year: that year's, or the latest before it (the earliest, for a date before them all). */
export function caYear(year: number): CaYear {
  let pick = CA_YEARS[0];
  for (const y of CA_YEARS) if (y.year <= year) pick = y;
  return pick;
}

/** What a run should say about its tables, when they are not the pay day's own year's. */
export function caTableNotes(year: number, quebec: boolean): string[] {
  const t = caYear(year);
  const out: string[] = [];
  if (t.year !== year) out.push(`The ${year} payroll tables are not in this version: ${t.year}'s rates and maximums were used.`);
  if (quebec && t.quebec.tablesOf !== year) out.push(`Quebec income tax uses Revenu Québec's ${t.quebec.tablesOf} table: its ${year} formulas were not published when this version was made.`);
  return out;
}
