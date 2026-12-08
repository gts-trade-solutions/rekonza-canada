import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// A Canadian company's payroll (migration 141, lib/payroll/canada.ts).
//
// A pay run is one pay period of one frequency (every employee paid weekly,
// every two weeks, twice a month or monthly). Preparing it works out each
// employee's pay: salary or hours, vacation pay, any overtime or bonus, then
// CPP (QPP in Quebec), EI, QPIP and income tax, with what the year has already
// taken so the maximums stop where they should. It stays a draft, worked out
// again as hours and extras change, until it is posted on its pay day:
//
//   Dr Salaries & Wages             gross pay, by employee (and cost centre)
//   Dr Employer CPP, EI and QPIP    the employer's share
//     Cr CPP/QPP Payable            both shares of CPP and CPP2 (QPP, QPP2)
//     Cr EI Payable                 the employee's premium and 1.4 times it
//     Cr QPIP Payable               both shares, Quebec only
//     Cr Payroll Income Tax Payable federal and provincial tax
//     Cr Payroll Deductions Payable pension plan and other deductions
//     Cr Salaries Payable           net pay
//
// Paying it clears Salaries Payable from a bank account. What was withheld is
// sent to the CRA (and to Revenu Québec for QPP, QPIP and Quebec tax) by the
// 15th of the next month: remittances clear the payables. At the year's end
// the posted lines are the T4 slips, and an employee who leaves gets a Record
// of Employment from the same lines.
// ─────────────────────────────────────────────────────────────────────────────

import { sql } from 'kysely';
import type { Executor, Trx } from '../db';
import type { Paise } from '../../types';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { seal, unseal } from '../crypto/fields';
import { badRequest, conflict, notFound } from '../http';
import { postEntry, reverseEntry, type DraftLine } from '../ledger/posting';
import { CODE, accountIds, requireAccount } from '../ledger/chart-of-accounts';
import { isProvince, provinceName, type Province } from '../../tax/canada';
import {
  computeCaPay, maskSin, nextPeriod, periodContaining, periodsPerYear, remittanceDueDate, ROE_LOOKBACK, ROE_REASONS, sinProblem,
  type PayFrequency,
} from '../../payroll/canada';
import { caTableNotes, caYear } from '../../payroll/canada-rates';
import { taxProfile } from '../services/tax-profile';
import { caRunClaimsSplit, claimsForCaRun } from './claims';
import { employerTaxYear } from './canada-employer-taxes';
import { employerTaxTable } from '../../payroll/canada-employer-taxes';

const p = toPaiseFromSql;
const s = toSqlFromPaise;
const ymd = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d ?? '').slice(0, 10));

/** Pension plan and other deductions held from pay for someone else (a pension plan, a union). */
export const DEDUCTIONS_PAYABLE = '2420';

async function canadianOnly(ex: Executor, orgId: number) {
  if ((await taxProfile(ex, orgId)).country !== 'CA') {
    throw badRequest('Canadian payroll is for a company in Canada. An Indian company runs its payroll under Payroll.');
  }
}

async function deductionsAccount(trx: Trx, orgId: number): Promise<number> {
  const acc = await accountIds(trx, orgId);
  if (acc[DEDUCTIONS_PAYABLE]) return acc[DEDUCTIONS_PAYABLE];
  const r = await trx.insertInto('accounts').values({
    org_id: orgId, code: DEDUCTIONS_PAYABLE, name: 'Payroll Deductions Payable', type: 'liability', subtype: 'current', is_system: 1, is_active: 1,
    description: 'Registered pension plan contributions and other amounts held from pay for someone else, until paid over.',
  }).executeTakeFirstOrThrow();
  return Number(r.insertId);
}

// ── Employees ────────────────────────────────────────────────────────────────

export interface CaEmployeeInput {
  branchId: number;
  code: string;
  name: string;
  email?: string | null;
  dateOfBirth?: string | null;
  dateOfJoining: string;
  dateOfLeaving?: string | null;
  designation?: string | null;
  department?: string | null;
  costCentreId?: number | null;
  /** The province of employment; left out, the branch's. */
  province?: string | null;
  /** Nine digits; sealed at rest, shown masked. Left out on an edit, kept. */
  sin?: string | null;
  payFrequency: PayFrequency;
  payType: 'salary' | 'hourly';
  annualSalaryPaise?: Paise | null;
  hourlyRatePaise?: Paise | null;
  hoursPerPeriod?: number | null;
  vacationPct?: number;
  td1FederalPaise?: Paise | null;
  td1ProvincialPaise?: Paise | null;
  extraTaxPaise?: Paise;
  cppExempt?: boolean;
  eiExempt?: boolean;
  roeReason?: string | null;
  /** Form TD1X, for one paid by commission: the year's estimated remuneration and commission expenses. */
  td1xIncomePaise?: Paise | null;
  td1xExpensesPaise?: Paise | null;
  /** Where they live: the T4 and ROE files carry it. */
  home?: { line1?: string | null; line2?: string | null; city?: string | null; province?: string | null; postalCode?: string | null; country?: string | null } | null;
}

function checkEmployee(i: CaEmployeeInput) {
  if (!i.code.trim()) throw badRequest('Give the employee a code.');
  if (i.name.trim().length < 2) throw badRequest('Give the employee their name.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(i.dateOfJoining)) throw badRequest('Give the date they started.');
  if (i.dateOfLeaving && i.dateOfLeaving < i.dateOfJoining) throw badRequest('They cannot leave before they started.');
  if (i.province && !isProvince(i.province)) throw badRequest(`${i.province} is not a Canadian province or territory.`);
  const sp = sinProblem(i.sin);
  if (sp) throw badRequest(sp);
  if (i.payType === 'salary' && !(i.annualSalaryPaise && i.annualSalaryPaise > 0)) throw badRequest('Give the yearly salary.');
  if (i.payType === 'hourly' && !(i.hourlyRatePaise && i.hourlyRatePaise > 0)) throw badRequest('Give the hourly rate.');
  if (i.vacationPct !== undefined && !(i.vacationPct >= 0 && i.vacationPct <= 20)) throw badRequest('Vacation pay is a percentage between 0 and 20.');
  if (i.roeReason && !ROE_REASONS.some((r) => r.code === i.roeReason)) throw badRequest('That is not a Record of Employment reason code.');
  if (i.td1xIncomePaise != null && !(i.td1xIncomePaise > 0)) throw badRequest('Form TD1X: give the year\'s estimated remuneration, or leave it blank.');
  if (i.td1xExpensesPaise != null && i.td1xExpensesPaise < 0) throw badRequest('Form TD1X: commission expenses cannot be negative.');
  if (i.td1xExpensesPaise && i.td1xIncomePaise == null) throw badRequest('Form TD1X: give the estimated remuneration with the expenses.');
  if (i.td1xExpensesPaise && i.td1xIncomePaise && i.td1xExpensesPaise > i.td1xIncomePaise) throw badRequest('Form TD1X: the expenses cannot be more than the remuneration.');
  const h = i.home;
  if (h?.province && (h.country ?? 'CAN') === 'CAN' && !isProvince(h.province)) throw badRequest(`${h.province} is not a Canadian province or territory.`);
  if (h?.postalCode && (h.country ?? 'CAN') === 'CAN' && !/^[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d$/.test(h.postalCode.trim())) throw badRequest('A Canadian postal code is like K1A 0B1.');
}

function employeeRow(i: CaEmployeeInput) {
  return {
    branch_id: i.branchId, code: i.code.trim(), name: i.name.trim(), email: i.email || null,
    date_of_birth: i.dateOfBirth || null, date_of_joining: i.dateOfJoining, date_of_leaving: i.dateOfLeaving || null,
    designation: i.designation || null, department: i.department || null, cost_centre_id: i.costCentreId ?? null,
    work_state_code: i.province || null,
    ...(i.sin !== undefined ? { sin: seal(i.sin ? i.sin.replace(/[\s-]/g, '') : null) } : {}),
    ca_pay_frequency: i.payFrequency, ca_pay_type: i.payType,
    ca_annual_salary: i.payType === 'salary' && i.annualSalaryPaise ? s(i.annualSalaryPaise) : null,
    ca_hourly_rate: i.payType === 'hourly' && i.hourlyRatePaise ? s(i.hourlyRatePaise) : null,
    ca_hours_per_period: i.payType === 'hourly' && i.hoursPerPeriod != null ? String(i.hoursPerPeriod) : null,
    ca_vacation_pct: String(i.vacationPct ?? 0),
    td1_federal: i.td1FederalPaise != null ? s(i.td1FederalPaise) : null,
    td1_provincial: i.td1ProvincialPaise != null ? s(i.td1ProvincialPaise) : null,
    ca_extra_tax: s(i.extraTaxPaise ?? 0),
    cpp_exempt: i.cppExempt ? 1 : 0, ei_exempt: i.eiExempt ? 1 : 0, roe_reason: i.roeReason || null,
    ca_td1x_income: i.td1xIncomePaise != null ? s(i.td1xIncomePaise) : null,
    ca_td1x_expenses: i.td1xIncomePaise != null ? s(i.td1xExpensesPaise ?? 0) : null,
    ...(i.home !== undefined ? {
      home_address_line1: i.home?.line1?.trim() || null, home_address_line2: i.home?.line2?.trim() || null,
      home_city: i.home?.city?.trim() || null, home_province: i.home?.province?.trim().toUpperCase() || null,
      home_postal_code: i.home?.postalCode ? i.home.postalCode.trim().toUpperCase().replace(/^(\w{3})\s*(\w{3})$/, '$1 $2') : null,
      home_country: i.home?.country?.trim().toUpperCase() || null,
    } : {}),
    // An Indian employee's statutory schemes do not apply.
    pf_member: 0, eps_member: 0, pt_applicable: 0, lwf_applicable: 0,
  };
}

export async function createCaEmployee(trx: Trx, orgId: number, i: CaEmployeeInput): Promise<number> {
  await canadianOnly(trx, orgId);
  checkEmployee(i);
  const branch = await trx.selectFrom('branches').select('id').where('id', '=', i.branchId).where('org_id', '=', orgId).executeTakeFirst();
  if (!branch) throw notFound('That branch is not in this book.');
  const dup = await trx.selectFrom('employees').select('id').where('org_id', '=', orgId).where('code', '=', i.code.trim()).executeTakeFirst();
  if (dup) throw conflict(`Employee code ${i.code} is already used.`);
  return Number((await trx.insertInto('employees').values({ org_id: orgId, ...employeeRow(i) }).executeTakeFirstOrThrow()).insertId);
}

export async function updateCaEmployee(trx: Trx, orgId: number, id: number, i: CaEmployeeInput): Promise<void> {
  await canadianOnly(trx, orgId);
  checkEmployee(i);
  const e = await trx.selectFrom('employees').select('id').where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!e) throw notFound('That employee is not in this book.');
  const dup = await trx.selectFrom('employees').select('id').where('org_id', '=', orgId).where('code', '=', i.code.trim()).where('id', '<>', id).executeTakeFirst();
  if (dup) throw conflict(`Employee code ${i.code} is already used.`);
  await trx.updateTable('employees').set(employeeRow(i)).where('id', '=', id).execute();
}

export interface CaEmployeeRow {
  id: string; code: string; name: string; email: string | null; branchId: string; province: string; provinceName: string;
  dateOfBirth: string | null; dateOfJoining: string; dateOfLeaving: string | null; designation: string | null; department: string | null;
  costCentreId: string | null; sinMasked: string; hasSin: boolean;
  payFrequency: PayFrequency; payType: 'salary' | 'hourly'; annualSalaryPaise: Paise | null; hourlyRatePaise: Paise | null;
  hoursPerPeriod: number | null; vacationPct: number; td1FederalPaise: Paise | null; td1ProvincialPaise: Paise | null;
  extraTaxPaise: Paise; cppExempt: boolean; eiExempt: boolean; roeReason: string | null;
  td1xIncomePaise: Paise | null; td1xExpensesPaise: Paise | null;
  home: { line1: string | null; line2: string | null; city: string | null; province: string | null; postalCode: string | null; country: string | null };
}

export async function listCaEmployees(ex: Executor, orgId: number): Promise<CaEmployeeRow[]> {
  const rows = await ex.selectFrom('employees as e').innerJoin('branches as b', 'b.id', 'e.branch_id')
    .select([
      'e.id', 'e.code', 'e.name', 'e.email', 'e.branch_id', 'e.work_state_code', 'b.state_code as branch_state', 'e.date_of_birth',
      'e.date_of_joining', 'e.date_of_leaving', 'e.designation', 'e.department', 'e.cost_centre_id', 'e.sin', 'e.ca_pay_frequency',
      'e.ca_pay_type', 'e.ca_annual_salary', 'e.ca_hourly_rate', 'e.ca_hours_per_period', 'e.ca_vacation_pct', 'e.td1_federal',
      'e.td1_provincial', 'e.ca_extra_tax', 'e.cpp_exempt', 'e.ei_exempt', 'e.roe_reason', 'e.ca_td1x_income', 'e.ca_td1x_expenses',
      'e.home_address_line1', 'e.home_address_line2', 'e.home_city', 'e.home_province', 'e.home_postal_code', 'e.home_country',
    ])
    .where('e.org_id', '=', orgId).where('e.ca_pay_frequency', 'is not', null).orderBy('e.code').execute();
  return rows.map((r) => {
    const province = (r.work_state_code || r.branch_state) as string;
    const sin = unseal(r.sin);
    return {
      id: String(r.id), code: r.code, name: r.name, email: r.email, branchId: String(r.branch_id), province, provinceName: provinceName(province),
      dateOfBirth: r.date_of_birth ? ymd(r.date_of_birth) : null, dateOfJoining: ymd(r.date_of_joining),
      dateOfLeaving: r.date_of_leaving ? ymd(r.date_of_leaving) : null, designation: r.designation, department: r.department,
      costCentreId: r.cost_centre_id ? String(r.cost_centre_id) : null, sinMasked: maskSin(sin), hasSin: !!sin,
      payFrequency: r.ca_pay_frequency as PayFrequency, payType: (r.ca_pay_type ?? 'salary') as 'salary' | 'hourly',
      annualSalaryPaise: r.ca_annual_salary != null ? p(r.ca_annual_salary) : null, hourlyRatePaise: r.ca_hourly_rate != null ? p(r.ca_hourly_rate) : null,
      hoursPerPeriod: r.ca_hours_per_period != null ? Number(r.ca_hours_per_period) : null, vacationPct: Number(r.ca_vacation_pct),
      td1FederalPaise: r.td1_federal != null ? p(r.td1_federal) : null, td1ProvincialPaise: r.td1_provincial != null ? p(r.td1_provincial) : null,
      extraTaxPaise: p(r.ca_extra_tax), cppExempt: !!r.cpp_exempt, eiExempt: !!r.ei_exempt, roeReason: r.roe_reason,
      td1xIncomePaise: r.ca_td1x_income != null ? p(r.ca_td1x_income) : null,
      td1xExpensesPaise: r.ca_td1x_expenses != null ? p(r.ca_td1x_expenses) : null,
      home: { line1: r.home_address_line1, line2: r.home_address_line2, city: r.home_city, province: r.home_province, postalCode: r.home_postal_code, country: r.home_country },
    };
  });
}

// ── Pay runs ─────────────────────────────────────────────────────────────────

/** What a person types on a run for one employee; anything left out keeps what the line had. */
export interface CaLineInput {
  hours?: number;
  overtimePaise?: Paise;
  bonusPaise?: Paise;
  otherTaxablePaise?: Paise;
  preTaxPaise?: Paise;
  otherDeductionsPaise?: Paise;
  notes?: string | null;
}

/** What the year has taken from an employee before this pay day: the maximums count from it. */
async function yearToDate(ex: Executor, orgId: number, employeeId: number, payDate: string, exceptRunId: number) {
  const year = payDate.slice(0, 4);
  const { rows } = await sql<{ cpp: string; cpp2: string; ei: string; qpip: string; pensionable: string; bonus: string }>`
    SELECT COALESCE(SUM(l.cpp), 0) AS cpp, COALESCE(SUM(l.cpp2), 0) AS cpp2, COALESCE(SUM(l.ei), 0) AS ei,
           COALESCE(SUM(l.qpip), 0) AS qpip, COALESCE(SUM(l.pensionable), 0) AS pensionable, COALESCE(SUM(l.bonus), 0) AS bonus
      FROM ca_pay_lines l JOIN ca_pay_runs r ON r.id = l.run_id
     WHERE l.org_id = ${orgId} AND l.employee_id = ${employeeId} AND r.id <> ${exceptRunId}
       AND r.status IN ('posted', 'paid') AND r.pay_date >= ${`${year}-01-01`} AND r.pay_date <= ${payDate}
  `.execute(ex);
  const r = rows[0];
  return {
    cppCents: p(r?.cpp ?? '0'), cpp2Cents: p(r?.cpp2 ?? '0'), eiCents: p(r?.ei ?? '0'), qpipCents: p(r?.qpip ?? '0'),
    pensionableCents: p(r?.pensionable ?? '0'), bonusCents: p(r?.bonus ?? '0'),
  };
}

export interface PrepareCaRun {
  frequency: PayFrequency;
  payDate: string;
  periodStart?: string;
  periodEnd?: string;
  branchId?: number;
  inputs?: Record<number, CaLineInput>;
  /** Work an existing draft out again (the same dates). */
  runId?: number;
}

export async function prepareCaRun(trx: Trx, orgId: number, userId: number | null, o: PrepareCaRun): Promise<{ runId: number; notes: string[] }> {
  await canadianOnly(trx, orgId);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.payDate)) throw badRequest('Give the pay day.');
  let run = o.runId
    ? await trx.selectFrom('ca_pay_runs').selectAll().where('id', '=', o.runId).where('org_id', '=', orgId).forUpdate().executeTakeFirst()
    : undefined;
  if (o.runId && !run) throw notFound('That pay run does not exist.');
  if (run && run.status !== 'draft') throw conflict(`This pay run is already ${run.status}. Reopen it to change it.`);
  const frequency = (run?.frequency ?? o.frequency) as PayFrequency;

  if (!run) {
    // The period follows the last one of this frequency, or holds the pay day.
    let period = o.periodStart && o.periodEnd ? { start: o.periodStart, end: o.periodEnd } : null;
    if (!period) {
      const last = await trx.selectFrom('ca_pay_runs').select('period_end').where('org_id', '=', orgId).where('frequency', '=', frequency)
        .orderBy('period_end', 'desc').executeTakeFirst();
      period = last ? nextPeriod(frequency, ymd(last.period_end)) : periodContaining(frequency, o.payDate);
    }
    if (period.start > period.end) throw badRequest('The pay period ends before it starts.');
    if (o.payDate < period.start) throw badRequest('The pay day cannot come before the period it pays.');
    const taken = await trx.selectFrom('ca_pay_runs').select('id').where('org_id', '=', orgId).where('frequency', '=', frequency)
      .where('period_end', '=', period.end).executeTakeFirst();
    if (taken) throw conflict(`There is already a ${frequency} pay run for the period ending ${period.end}.`);
    const branch = o.branchId
      ? await trx.selectFrom('branches').select('id').where('id', '=', o.branchId).where('org_id', '=', orgId).executeTakeFirst()
      : await trx.selectFrom('branches').select('id').where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirst();
    if (!branch) throw notFound('That branch is not in this book.');
    const id = Number((await trx.insertInto('ca_pay_runs').values({
      org_id: orgId, branch_id: branch.id, frequency, periods_per_year: periodsPerYear(frequency),
      period_start: period.start, period_end: period.end, pay_date: o.payDate, created_by_user_id: userId,
    }).executeTakeFirstOrThrow()).insertId);
    run = await trx.selectFrom('ca_pay_runs').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  } else if (o.payDate !== ymd(run.pay_date)) {
    await trx.updateTable('ca_pay_runs').set({ pay_date: o.payDate }).where('id', '=', run.id).execute();
  }

  const thisRun = run;
  // A draft worked out again takes the pay day given now.
  const start = ymd(thisRun.period_start), end = ymd(thisRun.period_end), payDate = o.payDate;
  const periods = thisRun.periods_per_year;
  const employees = await trx.selectFrom('employees as e').innerJoin('branches as b', 'b.id', 'e.branch_id')
    .select(['e.id', 'e.name', 'e.work_state_code', 'b.state_code as branch_state', 'e.date_of_joining', 'e.date_of_leaving', 'e.ca_pay_type',
      'e.ca_annual_salary', 'e.ca_hourly_rate', 'e.ca_hours_per_period', 'e.ca_vacation_pct', 'e.td1_federal', 'e.td1_provincial',
      'e.ca_extra_tax', 'e.cpp_exempt', 'e.ei_exempt', 'e.ca_td1x_income', 'e.ca_td1x_expenses'])
    .where('e.org_id', '=', orgId).where('e.ca_pay_frequency', '=', frequency)
    .where('e.date_of_joining', '<=', end as never)
    .where((eb) => eb.or([eb('e.date_of_leaving', 'is', null), eb('e.date_of_leaving', '>=', start as never)]))
    .orderBy('e.code').execute();

  // Approved expense claims are repaid beside net pay (migration 148).
  const claims = await claimsForCaRun(trx, orgId, thisRun.id, payDate, employees.map((e) => e.id));
  // What was typed before stays, unless something new is typed now.
  const previous = new Map((await trx.selectFrom('ca_pay_lines').selectAll().where('run_id', '=', thisRun.id).execute()).map((l) => [l.employee_id, l]));
  await trx.deleteFrom('ca_pay_lines').where('run_id', '=', thisRun.id).execute();
  const notes = new Set<string>();

  for (const e of employees) {
    const province = (e.work_state_code || e.branch_state) as Province;
    if (!isProvince(province)) throw badRequest(`${e.name} has no Canadian province of employment. Set it on the employee.`);
    const was = previous.get(e.id);
    const typed = o.inputs?.[e.id] ?? {};
    const hourly = e.ca_pay_type === 'hourly';
    const hours = typed.hours ?? (was ? Number(was.hours) : hourly ? Number(e.ca_hours_per_period ?? 0) : 0);
    // A salaried employee who started or left inside the period is paid for the share of it they worked.
    const days = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000) + 1;
    const from = ymd(e.date_of_joining) > start ? ymd(e.date_of_joining) : start;
    const to = e.date_of_leaving && ymd(e.date_of_leaving) < end ? ymd(e.date_of_leaving) : end;
    const share = Math.min(1, Math.max(0, days(from, to) / days(start, end)));
    const regular = hourly
      ? Math.round(p(e.ca_hourly_rate ?? '0') * hours)
      : Math.round((p(e.ca_annual_salary ?? '0') / periods) * share);
    const overtime = typed.overtimePaise ?? (was ? p(was.overtime) : 0);
    const bonus = typed.bonusPaise ?? (was ? p(was.bonus) : 0);
    const other = typed.otherTaxablePaise ?? (was ? p(was.other_taxable) : 0);
    const preTax = typed.preTaxPaise ?? (was ? p(was.pre_tax_deductions) : 0);
    const otherDeductions = typed.otherDeductionsPaise ?? (was ? p(was.other_deductions) : 0);
    const vacation = Math.round(((regular + overtime) * Number(e.ca_vacation_pct)) / 100);
    const gross = regular + overtime + vacation + bonus + other;
    if (preTax < 0 || otherDeductions < 0 || overtime < 0 || bonus < 0 || other < 0) throw badRequest(`${e.name}: amounts on a pay cannot be negative.`);
    const pensionable = e.cpp_exempt ? 0 : gross;
    const insurable = e.ei_exempt ? 0 : gross;
    const { bonusCents: bonusYtd, ...ytd } = await yearToDate(trx, orgId, e.id, payDate, thisRun.id);
    const r = computeCaPay({
      year: Number(payDate.slice(0, 4)), province, periods, grossCents: gross, pensionableCents: pensionable, insurableCents: insurable,
      preTaxCents: preTax, ytd,
      td1FederalCents: e.td1_federal != null ? p(e.td1_federal) : null,
      td1ProvincialCents: e.td1_provincial != null ? p(e.td1_provincial) : null,
      extraTaxCents: p(e.ca_extra_tax),
      // A bonus is taxed by the bonus method (T4127), against the year's earlier ones.
      bonusCents: bonus, bonusYtdCents: bonusYtd,
      // One who filed Form TD1X is taxed by the commission method.
      commission: e.ca_td1x_income != null ? { annualCents: p(e.ca_td1x_income), expensesCents: p(e.ca_td1x_expenses ?? '0') } : null,
    });
    r.notes.forEach((n) => notes.add(n));
    const withheld = r.cppCents + r.cpp2Cents + r.eiCents + r.qpipCents + r.federalTaxCents + r.provincialTaxCents;
    const payNet = gross - preTax - withheld - otherDeductions;
    if (payNet < 0) throw badRequest(`${e.name}'s deductions come to more than their pay this period. Check the amounts typed on their line.`);
    // A repaid expense is not pay: outside gross, untaxed, added to what is paid out.
    const reimbursement = claims.get(e.id) ?? 0;
    const net = payNet + reimbursement;
    await trx.insertInto('ca_pay_lines').values({
      org_id: orgId, run_id: thisRun.id, employee_id: e.id, province, hours: String(hours),
      regular: s(regular), overtime: s(overtime), vacation_pay: s(vacation), bonus: s(bonus), other_taxable: s(other), gross: s(gross),
      pre_tax_deductions: s(preTax), pensionable: s(pensionable), insurable: s(insurable),
      cpp: s(r.cppCents), cpp2: s(r.cpp2Cents), ei: s(r.eiCents), qpip: s(r.qpipCents),
      federal_tax: s(r.federalTaxCents), provincial_tax: s(r.provincialTaxCents), other_deductions: s(otherDeductions), reimbursement: s(reimbursement), net_pay: s(net),
      employer_cpp: s(r.employerCppCents), employer_cpp2: s(r.employerCpp2Cents), employer_ei: s(r.employerEiCents), employer_qpip: s(r.employerQpipCents),
      notes: typed.notes !== undefined ? typed.notes : was?.notes ?? null,
    }).execute();
  }
  return { runId: thisRun.id, notes: [...notes] };
}

interface Totals {
  count: number; gross: Paise; preTax: Paise; cpp: Paise; cpp2: Paise; ei: Paise; qpip: Paise; fed: Paise; prov: Paise; other: Paise; net: Paise;
  eCpp: Paise; eCpp2: Paise; eEi: Paise; eQpip: Paise; reimbursement: Paise;
}

/**
 * A draft run's repaid expenses worked out again from the claims still on it,
 * after one was changed or deleted: each line's reimbursement and net pay.
 */
export async function refreshCaReimbursements(trx: Trx, runId: number): Promise<void> {
  const run = await trx.selectFrom('ca_pay_runs').select(['status']).where('id', '=', runId).executeTakeFirst();
  if (!run || run.status !== 'draft') return;
  const lines = await trx.selectFrom('ca_pay_lines').select(['id', 'employee_id', 'reimbursement', 'net_pay']).where('run_id', '=', runId).execute();
  for (const l of lines) {
    const r = await trx.selectFrom('reimbursement_claims').select((eb) => eb.fn.coalesce(eb.fn.sum<string>('amount'), sql<string>`0`).as('amt'))
      .where('ca_pay_run_id', '=', runId).where('employee_id', '=', l.employee_id).where('status', '=', 'approved').executeTakeFirst();
    const now = p(String(r?.amt ?? '0'));
    const was = p(l.reimbursement);
    if (now !== was) await trx.updateTable('ca_pay_lines').set({ reimbursement: s(now), net_pay: s(p(l.net_pay) - was + now) }).where('id', '=', l.id).execute();
  }
}

async function totalsOf(ex: Executor, runId: number): Promise<Totals> {
  const { rows } = await sql<Record<string, string>>`
    SELECT COUNT(*) AS count, COALESCE(SUM(gross), 0) AS gross, COALESCE(SUM(pre_tax_deductions), 0) AS preTax, COALESCE(SUM(cpp), 0) AS cpp,
           COALESCE(SUM(cpp2), 0) AS cpp2, COALESCE(SUM(ei), 0) AS ei, COALESCE(SUM(qpip), 0) AS qpip, COALESCE(SUM(federal_tax), 0) AS fed,
           COALESCE(SUM(provincial_tax), 0) AS prov, COALESCE(SUM(other_deductions), 0) AS other, COALESCE(SUM(net_pay), 0) AS net,
           COALESCE(SUM(employer_cpp), 0) AS eCpp, COALESCE(SUM(employer_cpp2), 0) AS eCpp2, COALESCE(SUM(employer_ei), 0) AS eEi,
           COALESCE(SUM(employer_qpip), 0) AS eQpip, COALESCE(SUM(reimbursement), 0) AS reimb
      FROM ca_pay_lines WHERE run_id = ${runId}
  `.execute(ex);
  const r = rows[0];
  const n = (k: string) => p(r?.[k] ?? '0');
  return {
    count: Number(r?.count ?? 0), gross: n('gross'), preTax: n('preTax'), cpp: n('cpp'), cpp2: n('cpp2'), ei: n('ei'), qpip: n('qpip'),
    fed: n('fed'), prov: n('prov'), other: n('other'), net: n('net'), eCpp: n('eCpp'), eCpp2: n('eCpp2'), eEi: n('eEi'), eQpip: n('eQpip'),
    reimbursement: n('reimb'),
  };
}

const periodLabel = (start: string, end: string) => `${start} to ${end}`;

export async function postCaRun(trx: Trx, orgId: number, userId: number | null, runId: number): Promise<number> {
  await canadianOnly(trx, orgId);
  const run = await trx.selectFrom('ca_pay_runs').selectAll().where('id', '=', runId).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
  if (!run) throw notFound('That pay run does not exist.');
  if (run.status !== 'draft') throw conflict(`This pay run is already ${run.status}.`);
  const t = await totalsOf(trx, runId);
  if (!t.count) throw badRequest('There is nobody on this pay run. Add employees with this pay frequency first.');
  const acc = await accountIds(trx, orgId);
  const a = (code: string) => requireAccount(acc, code);
  const deductions = t.preTax + t.other ? await deductionsAccount(trx, orgId) : null;
  // Gross pay by employee, on their cost centre.
  const byEmployee = await trx.selectFrom('ca_pay_lines as l').innerJoin('employees as e', 'e.id', 'l.employee_id')
    .select(['e.name', 'e.cost_centre_id', 'l.gross']).where('l.run_id', '=', runId).orderBy('e.code').execute();
  const label = periodLabel(ymd(run.period_start), ymd(run.period_end));
  // Expense claims repaid with the run: the expense, and the GST/HST and QST claimed back (migration 148).
  const profile = await taxProfile(trx, orgId);
  const claims = t.reimbursement
    ? await caRunClaimsSplit(trx, orgId, runId, { gstRegistered: profile.gstRegistered, qstRegistered: !!profile.provincialRegistrations.QC, payDate: ymd(run.pay_date) })
    : null;
  if (claims && claims.total !== t.reimbursement) throw conflict('The expense claims on this run have changed since it was worked out. Work it out again, then post it.');
  const lines: DraftLine[] = [
    ...byEmployee.map((e) => ({ accountId: a(CODE.SALARIES), debit: p(e.gross), description: `${e.name}: pay for ${label}`, costCentreId: e.cost_centre_id ?? null })),
    ...(claims ? [
      { accountId: a(CODE.STAFF_REIMBURSEMENTS), debit: claims.expense, description: 'Expense claims repaid' },
      { accountId: a(CODE.ITC_CGST), debit: claims.gst, description: 'GST on expense claims, claimed back' },
      { accountId: a(CODE.ITC_IGST), debit: claims.hst, description: 'HST on expense claims, claimed back' },
      { accountId: a(CODE.ITC_SGST), debit: claims.qst, description: 'QST on expense claims, claimed back' },
    ] : []),
    { accountId: a(CODE.EMPLOYER_CONTRIBUTIONS), debit: t.eCpp + t.eCpp2 + t.eEi + t.eQpip, description: 'Employer CPP/QPP, EI and QPIP' },
    { accountId: a(CODE.PF_PAYABLE), credit: t.cpp + t.cpp2 + t.eCpp + t.eCpp2, description: 'CPP/QPP and CPP2/QPP2: employee and employer' },
    { accountId: a(CODE.ESI_PAYABLE), credit: t.ei + t.eEi, description: 'EI: employee and employer' },
    { accountId: a(CODE.PT_PAYABLE), credit: t.qpip + t.eQpip, description: 'QPIP: employee and employer' },
    { accountId: a(CODE.TDS_PAYABLE), credit: t.fed + t.prov, description: 'Federal and provincial income tax deducted' },
    ...(deductions ? [{ accountId: deductions, credit: t.preTax + t.other, description: 'Pension plan and other deductions' }] : []),
    { accountId: a(CODE.SALARIES_PAYABLE), credit: t.net, description: `Net pay for ${label}` },
  ].filter((l) => ((l as { debit?: number }).debit ?? 0) !== 0 || ((l as { credit?: number }).credit ?? 0) !== 0) as DraftLine[];
  const entry = await postEntry(trx, {
    orgId, branchId: run.branch_id, date: ymd(run.pay_date), memo: `Payroll ${label}, paid ${ymd(run.pay_date)} (${t.count} employee${t.count === 1 ? '' : 's'})`,
    sourceType: 'payroll', sourceId: runId, userId, module: 'accountant', lines,
  });
  await trx.updateTable('ca_pay_runs').set({ status: 'posted', journal_entry_id: entry.id }).where('id', '=', runId).execute();
  return entry.id;
}

export async function payCaRun(trx: Trx, orgId: number, userId: number | null, runId: number, o: { bankAccountId: number; date: string }): Promise<number> {
  await canadianOnly(trx, orgId);
  const run = await trx.selectFrom('ca_pay_runs').selectAll().where('id', '=', runId).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
  if (!run) throw notFound('That pay run does not exist.');
  if (run.status === 'draft') throw conflict('Post the pay run before paying it.');
  if (run.status === 'paid') throw conflict('This pay run is already paid.');
  const bank = await trx.selectFrom('bank_accounts').select(['id', 'name', 'ledger_account_id']).where('id', '=', o.bankAccountId).where('org_id', '=', orgId).executeTakeFirst();
  if (!bank) throw notFound('That bank account does not exist.');
  const t = await totalsOf(trx, runId);
  const acc = await accountIds(trx, orgId);
  const label = periodLabel(ymd(run.period_start), ymd(run.period_end));
  const entry = await postEntry(trx, {
    orgId, branchId: run.branch_id, date: o.date, memo: `Net pay for ${label}, from ${bank.name}`, sourceType: 'payroll_payment', sourceId: runId, userId, module: 'banking',
    lines: [
      { accountId: requireAccount(acc, CODE.SALARIES_PAYABLE), debit: t.net, description: `Net pay for ${label}` },
      { accountId: bank.ledger_account_id, credit: t.net, description: `Pay run ${label}` },
    ],
  });
  await trx.updateTable('ca_pay_runs').set({ status: 'paid', payment_entry_id: entry.id, paid_from_bank_id: bank.id, paid_on: o.date }).where('id', '=', runId).execute();
  return entry.id;
}

/** Back to draft: the payment and the posting are reversed, never deleted. */
export async function reopenCaRun(trx: Trx, orgId: number, userId: number | null, runId: number, reason: string): Promise<void> {
  await canadianOnly(trx, orgId);
  if (!reason?.trim()) throw badRequest('Say why the pay run is reopened.');
  const run = await trx.selectFrom('ca_pay_runs').selectAll().where('id', '=', runId).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
  if (!run) throw notFound('That pay run does not exist.');
  if (run.status === 'draft') throw conflict('This pay run is a draft already.');
  const later = await trx.selectFrom('ca_pay_runs').select('id').where('org_id', '=', orgId).where('status', '<>', 'draft')
    .where('pay_date', '>', run.pay_date).where(sql<boolean>`YEAR(pay_date) = ${ymd(run.pay_date).slice(0, 4)}`).executeTakeFirst();
  if (later) throw conflict('A later pay run this year is posted: its year-to-date amounts count this one. Reopen the later runs first.');
  if (run.payment_entry_id) await reverseEntry(trx, orgId, run.payment_entry_id, { userId, reason, module: 'banking' });
  if (run.journal_entry_id) await reverseEntry(trx, orgId, run.journal_entry_id, { userId, reason, module: 'accountant' });
  await trx.updateTable('ca_pay_runs').set({ status: 'draft', journal_entry_id: null, payment_entry_id: null, paid_from_bank_id: null, paid_on: null })
    .where('id', '=', runId).execute();
}

export async function deleteCaRun(trx: Trx, orgId: number, runId: number): Promise<void> {
  const run = await trx.selectFrom('ca_pay_runs').select(['id', 'status']).where('id', '=', runId).where('org_id', '=', orgId).executeTakeFirst();
  if (!run) throw notFound('That pay run does not exist.');
  if (run.status !== 'draft') throw conflict('Only a draft pay run can be deleted; reopen a posted one first.');
  // Its expense claims wait for the next run.
  await trx.updateTable('reimbursement_claims').set({ ca_pay_run_id: null }).where('org_id', '=', orgId).where('ca_pay_run_id', '=', runId).execute();
  await trx.deleteFrom('ca_pay_runs').where('id', '=', runId).execute();
}

export interface CaRunSummary {
  id: string; frequency: PayFrequency; periodStart: string; periodEnd: string; payDate: string; status: string;
  employees: number; grossPaise: Paise; netPaise: Paise; withheldPaise: Paise; employerPaise: Paise; journalEntryId: string | null;
}

export async function listCaRuns(ex: Executor, orgId: number): Promise<CaRunSummary[]> {
  const { rows } = await sql<Record<string, unknown>>`
    SELECT r.id, r.frequency, r.period_start, r.period_end, r.pay_date, r.status, r.journal_entry_id,
           COUNT(l.id) AS n, COALESCE(SUM(l.gross), 0) AS gross, COALESCE(SUM(l.net_pay), 0) AS net,
           COALESCE(SUM(l.cpp + l.cpp2 + l.ei + l.qpip + l.federal_tax + l.provincial_tax), 0) AS withheld,
           COALESCE(SUM(l.employer_cpp + l.employer_cpp2 + l.employer_ei + l.employer_qpip), 0) AS employer
      FROM ca_pay_runs r LEFT JOIN ca_pay_lines l ON l.run_id = r.id
     WHERE r.org_id = ${orgId}
     GROUP BY r.id ORDER BY r.pay_date DESC, r.id DESC
  `.execute(ex);
  return rows.map((r) => ({
    id: String(r.id), frequency: r.frequency as PayFrequency, periodStart: ymd(r.period_start), periodEnd: ymd(r.period_end), payDate: ymd(r.pay_date),
    status: String(r.status), employees: Number(r.n), grossPaise: p(String(r.gross)), netPaise: p(String(r.net)),
    withheldPaise: p(String(r.withheld)), employerPaise: p(String(r.employer)), journalEntryId: r.journal_entry_id ? String(r.journal_entry_id) : null,
  }));
}

export async function caRunDetail(ex: Executor, orgId: number, runId: number) {
  const run = await ex.selectFrom('ca_pay_runs').selectAll().where('id', '=', runId).where('org_id', '=', orgId).executeTakeFirst();
  if (!run) throw notFound('That pay run does not exist.');
  const lines = await ex.selectFrom('ca_pay_lines as l').innerJoin('employees as e', 'e.id', 'l.employee_id')
    .select(['l.employee_id', 'e.code', 'e.name', 'e.ca_pay_type', 'l.province', 'l.hours', 'l.regular', 'l.overtime', 'l.vacation_pay', 'l.bonus',
      'l.other_taxable', 'l.gross', 'l.pre_tax_deductions', 'l.cpp', 'l.cpp2', 'l.ei', 'l.qpip', 'l.federal_tax', 'l.provincial_tax',
      'l.other_deductions', 'l.reimbursement', 'l.net_pay', 'l.employer_cpp', 'l.employer_cpp2', 'l.employer_ei', 'l.employer_qpip', 'l.notes'])
    .where('l.run_id', '=', runId).orderBy('e.code').execute();
  const t = await totalsOf(ex, runId);
  const year = Number(ymd(run.pay_date).slice(0, 4));
  return {
    id: String(run.id), frequency: run.frequency as PayFrequency, periodStart: ymd(run.period_start), periodEnd: ymd(run.period_end),
    payDate: ymd(run.pay_date), status: run.status, paidOn: run.paid_on ? ymd(run.paid_on) : null,
    journalEntryId: run.journal_entry_id ? String(run.journal_entry_id) : null,
    notes: caTableNotes(year, lines.some((l) => l.province === 'QC')),
    lines: lines.map((l) => ({
      employeeId: String(l.employee_id), code: l.code, name: l.name, payType: l.ca_pay_type, province: l.province, hours: Number(l.hours),
      regularPaise: p(l.regular), overtimePaise: p(l.overtime), vacationPaise: p(l.vacation_pay), bonusPaise: p(l.bonus), otherTaxablePaise: p(l.other_taxable),
      grossPaise: p(l.gross), preTaxPaise: p(l.pre_tax_deductions), cppPaise: p(l.cpp), cpp2Paise: p(l.cpp2), eiPaise: p(l.ei), qpipPaise: p(l.qpip),
      federalTaxPaise: p(l.federal_tax), provincialTaxPaise: p(l.provincial_tax), otherDeductionsPaise: p(l.other_deductions), reimbursementPaise: p(l.reimbursement), netPaise: p(l.net_pay),
      employerCppPaise: p(l.employer_cpp) + p(l.employer_cpp2), employerEiPaise: p(l.employer_ei), employerQpipPaise: p(l.employer_qpip), notes: l.notes,
    })),
    totals: {
      employees: t.count, grossPaise: t.gross, preTaxPaise: t.preTax, cppPaise: t.cpp + t.cpp2, eiPaise: t.ei, qpipPaise: t.qpip,
      federalTaxPaise: t.fed, provincialTaxPaise: t.prov, otherDeductionsPaise: t.other, reimbursementPaise: t.reimbursement, netPaise: t.net,
      employerPaise: t.eCpp + t.eCpp2 + t.eEi + t.eQpip, costPaise: t.gross + t.eCpp + t.eCpp2 + t.eEi + t.eQpip,
    },
  };
}

// ── Remittances ──────────────────────────────────────────────────────────────

/**
 * What is owed to each authority for the pay days of a month: the CRA takes
 * CPP, EI and income tax (federal and, outside Quebec, provincial); Revenu
 * Québec takes QPP, QPIP and Quebec income tax. Both shares of the pension
 * and insurance contributions are remitted. A regular remitter's are due by
 * the 15th of the next month.
 */
export interface RemittanceDue {
  authority: 'CRA' | 'RQ'; period: string; dueDate: string;
  pensionPaise: Paise; insurancePaise: Paise; incomeTaxPaise: Paise; totalPaise: Paise;
  paid: { amountPaise: Paise; paidOn: string; reference: string | null } | null;
}

export async function remittancesDue(ex: Executor, orgId: number, year: number): Promise<RemittanceDue[]> {
  const { rows } = await sql<Record<string, string>>`
    SELECT DATE_FORMAT(r.pay_date, '%Y-%m') AS period, l.province = 'QC' AS quebec,
           SUM(l.cpp + l.cpp2 + l.employer_cpp + l.employer_cpp2) AS pension, SUM(l.ei + l.employer_ei) AS ei,
           SUM(l.qpip + l.employer_qpip) AS qpip, SUM(l.federal_tax) AS fed, SUM(l.provincial_tax) AS prov
      FROM ca_pay_lines l JOIN ca_pay_runs r ON r.id = l.run_id
     WHERE l.org_id = ${orgId} AND r.status IN ('posted', 'paid') AND YEAR(r.pay_date) = ${year}
     GROUP BY period, quebec
  `.execute(ex);
  const due = new Map<string, RemittanceDue>();
  const get = (authority: 'CRA' | 'RQ', period: string) => {
    const k = `${authority}|${period}`;
    if (!due.has(k)) due.set(k, { authority, period, dueDate: remittanceDueDate(period), pensionPaise: 0, insurancePaise: 0, incomeTaxPaise: 0, totalPaise: 0, paid: null });
    return due.get(k)!;
  };
  for (const r of rows) {
    const quebec = Number(r.quebec) === 1;
    const cra = get('CRA', r.period);
    cra.insurancePaise += p(r.ei);
    cra.incomeTaxPaise += p(r.fed);
    if (quebec) {
      const rq = get('RQ', r.period);
      rq.pensionPaise += p(r.pension);
      rq.insurancePaise += p(r.qpip);
      rq.incomeTaxPaise += p(r.prov);
    } else {
      cra.pensionPaise += p(r.pension);
      cra.incomeTaxPaise += p(r.prov);
    }
  }
  const paid = await ex.selectFrom('ca_remittances').selectAll().where('org_id', '=', orgId).where('period', 'like', `${year}-%`).execute();
  for (const d of due.values()) {
    d.totalPaise = d.pensionPaise + d.insurancePaise + d.incomeTaxPaise;
    const r = paid.find((x) => x.authority === d.authority && x.period === d.period);
    if (r) d.paid = { amountPaise: p(r.amount), paidOn: ymd(r.paid_on), reference: r.reference };
  }
  return [...due.values()].sort((a, b) => a.period.localeCompare(b.period) || a.authority.localeCompare(b.authority));
}

export async function recordRemittance(trx: Trx, orgId: number, userId: number | null, o: {
  authority: 'CRA' | 'RQ'; period: string; bankAccountId: number; paidOn: string; reference?: string | null;
}): Promise<number> {
  await canadianOnly(trx, orgId);
  if (!/^\d{4}-\d{2}$/.test(o.period)) throw badRequest('Give the month the pay days fell in.');
  const d = (await remittancesDue(trx, orgId, Number(o.period.slice(0, 4)))).find((x) => x.authority === o.authority && x.period === o.period);
  if (!d || d.totalPaise <= 0) throw badRequest(`Nothing is owed to ${o.authority === 'CRA' ? 'the CRA' : 'Revenu Québec'} for ${o.period}.`);
  if (d.paid) throw conflict(`The ${o.period} remittance to ${o.authority === 'CRA' ? 'the CRA' : 'Revenu Québec'} is already recorded.`);
  const bank = await trx.selectFrom('bank_accounts').select(['id', 'name', 'ledger_account_id']).where('id', '=', o.bankAccountId).where('org_id', '=', orgId).executeTakeFirst();
  if (!bank) throw notFound('That bank account does not exist.');
  const acc = await accountIds(trx, orgId);
  const branch = await trx.selectFrom('branches').select('id').where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirstOrThrow();
  const who = o.authority === 'CRA' ? 'the CRA' : 'Revenu Québec';
  const lines: DraftLine[] = [
    { accountId: requireAccount(acc, CODE.PF_PAYABLE), debit: d.pensionPaise, description: o.authority === 'CRA' ? 'CPP' : 'QPP' },
    { accountId: requireAccount(acc, o.authority === 'CRA' ? CODE.ESI_PAYABLE : CODE.PT_PAYABLE), debit: d.insurancePaise, description: o.authority === 'CRA' ? 'EI' : 'QPIP' },
    { accountId: requireAccount(acc, CODE.TDS_PAYABLE), debit: d.incomeTaxPaise, description: 'Income tax deducted' },
    { accountId: bank.ledger_account_id, credit: d.totalPaise, description: `Source deductions for ${o.period} to ${who}` },
  ].filter((l) => (l.debit ?? 0) !== 0 || (l.credit ?? 0) !== 0);
  const entry = await postEntry(trx, {
    orgId, branchId: branch.id, date: o.paidOn, memo: `Payroll remittance to ${who} for ${o.period}`, sourceType: 'statutory_payment', userId, module: 'banking', lines,
  });
  const id = Number((await trx.insertInto('ca_remittances').values({
    org_id: orgId, authority: o.authority, period: o.period, pension: s(d.pensionPaise), insurance: s(d.insurancePaise), income_tax: s(d.incomeTaxPaise),
    amount: s(d.totalPaise), paid_on: o.paidOn, bank_account_id: bank.id, reference: o.reference || null, journal_entry_id: entry.id, created_by_user_id: userId,
  }).executeTakeFirstOrThrow()).insertId);
  await trx.updateTable('journal_entries').set({ source_id: id }).where('id', '=', entry.id).execute();
  return id;
}

// ── T4 slips ─────────────────────────────────────────────────────────────────

/**
 * Each employee's T4 for a year, from the posted pay runs whose pay day fell
 * in it. A Quebec employee's T4 shows QPP (box 17) instead of CPP (box 16)
 * and QPIP (box 55, 56); their Quebec slip, the RL-1, is Revenu Québec's.
 */
export interface T4Slip {
  employeeId: string; code: string; name: string; sinMasked: string; province: string;
  box14: Paise; box16: Paise; box16A: Paise; box17: Paise; box17A: Paise; box18: Paise; box20: Paise; box22: Paise;
  box24: Paise; box26: Paise; box55: Paise; box56: Paise;
  employerCppPaise: Paise; employerEiPaise: Paise;
  /** Of the employer's CPP/QPP, the second additional contribution (CPP2/QPP2): the T4 Summary shows it apart. */
  employerCpp2Paise: Paise;
  /** The CPP or EI exemption boxes (28): ticked when nothing was pensionable or insurable. */
  cppExempt: boolean; eiExempt: boolean;
}

export async function t4Slips(ex: Executor, orgId: number, year: number) {
  await canadianOnly(ex, orgId);
  const { rows } = await sql<Record<string, string>>`
    SELECT e.id, e.code, e.name, e.sin, e.cpp_exempt, e.ei_exempt,
           SUBSTRING_INDEX(GROUP_CONCAT(l.province ORDER BY r.pay_date DESC), ',', 1) AS province,
           SUM(l.gross) AS gross, SUM(l.pre_tax_deductions) AS rpp,
           SUM(CASE WHEN l.province = 'QC' THEN 0 ELSE l.cpp END) AS cpp, SUM(CASE WHEN l.province = 'QC' THEN 0 ELSE l.cpp2 END) AS cpp2,
           SUM(CASE WHEN l.province = 'QC' THEN l.cpp ELSE 0 END) AS qpp, SUM(CASE WHEN l.province = 'QC' THEN l.cpp2 ELSE 0 END) AS qpp2,
           SUM(l.ei) AS ei, SUM(l.federal_tax + CASE WHEN l.province = 'QC' THEN 0 ELSE l.provincial_tax END) AS tax,
           SUM(l.insurable) AS insurable, SUM(l.pensionable) AS pensionable, SUM(l.qpip) AS qpip,
           SUM(CASE WHEN l.province = 'QC' THEN l.insurable ELSE 0 END) AS qpip_insurable,
           SUM(l.employer_cpp + l.employer_cpp2) AS e_cpp, SUM(l.employer_cpp2) AS e_cpp2, SUM(l.employer_ei) AS e_ei
      FROM ca_pay_lines l JOIN ca_pay_runs r ON r.id = l.run_id JOIN employees e ON e.id = l.employee_id
     WHERE l.org_id = ${orgId} AND r.status IN ('posted', 'paid') AND YEAR(r.pay_date) = ${year}
     GROUP BY e.id ORDER BY e.code
  `.execute(ex);
  // The year's maximums (lib/payroll/canada-rates.ts). Since 2024, box 26 holds
  // the earnings both CPP/QPP and CPP2/QPP2 were worked out on, so it stops at
  // the additional maximum (YAMPE), not the first (YMPE); box 24 stops at the
  // EI maximum, box 56 at the QPIP maximum (the CRA's T4 instructions).
  const t = caYear(year);
  const yampe = Math.round(t.cpp.yampe * 100);
  const mie = Math.round(t.ei.mie * 100);
  const qpipMie = Math.round(t.qpip.mie * 100);
  const slips: T4Slip[] = rows.map((r) => ({
    employeeId: String(r.id), code: r.code, name: r.name, sinMasked: maskSin(unseal(r.sin)), province: r.province,
    box14: p(r.gross), box16: p(r.cpp), box16A: p(r.cpp2), box17: p(r.qpp), box17A: p(r.qpp2), box18: p(r.ei), box20: p(r.rpp), box22: p(r.tax),
    box24: Math.min(p(r.insurable), mie), box26: Math.min(p(r.pensionable), yampe),
    box55: p(r.qpip), box56: Math.min(p(r.qpip_insurable), qpipMie), employerCppPaise: p(r.e_cpp), employerCpp2Paise: p(r.e_cpp2), employerEiPaise: p(r.e_ei),
    cppExempt: Number(r.cpp_exempt) === 1, eiExempt: Number(r.ei_exempt) === 1,
  }));
  const sum = (k: keyof T4Slip) => slips.reduce((t, x) => t + (x[k] as number), 0);
  const remitted = await ex.selectFrom('ca_remittances').select((eb) => eb.fn.sum<string>('amount').as('a'))
    .where('org_id', '=', orgId).where('authority', '=', 'CRA').where('period', 'like', `${year}-%`).executeTakeFirst();
  // The T4 Summary: the year's slips and the employer's share, against what was remitted to the CRA.
  const totalDeductions = sum('box16') + sum('box16A') + sum('employerCppPaise') - slips.filter((x) => x.province === 'QC').reduce((t, x) => t + x.employerCppPaise, 0)
    + sum('box18') + sum('employerEiPaise') + sum('box22');
  const remittedPaise = p(remitted?.a ?? '0');
  return {
    year,
    slips,
    summary: {
      slips: slips.length,
      box14: sum('box14'), box16: sum('box16') + sum('box16A'), box18: sum('box18'), box22: sum('box22'), box20: sum('box20'),
      employerCpp: sum('employerCppPaise') - slips.filter((x) => x.province === 'QC').reduce((t, x) => t + x.employerCppPaise, 0),
      employerEi: sum('employerEiPaise'),
      totalDeductions, remitted: remittedPaise, difference: totalDeductions - remittedPaise,
    },
  };
}

// ── RL-1 slips (Revenu Québec) ───────────────────────────────────────────────

/**
 * An employee's RL-1 for the year: what was paid while employed in Quebec and
 * held back from it. Box A is the employment income before source deductions
 * (vacation pay, bonuses and taxable amounts included); B.A the QPP
 * contribution (base and first additional), B.B the second additional
 * contribution (QPP2); C the EI premiums at Quebec's lower rate; D the
 * registered pension plan contributions; E the Quebec income tax; G the QPP
 * pensionable salary both contributions were worked out on, up to the year's
 * additional maximum; H the QPIP premiums; I the QPIP eligible salary, up to
 * its maximum. Slips go to the employees and to Revenu Québec by the last day
 * of February, with the RLZ-1.S summary.
 */
export interface Rl1Slip {
  employeeId: string; code: string; name: string; sinMasked: string;
  boxA: Paise; boxBA: Paise; boxBB: Paise; boxC: Paise; boxD: Paise; boxE: Paise; boxG: Paise; boxH: Paise; boxI: Paise;
  employerQppPaise: Paise; employerQpipPaise: Paise;
}

export async function rl1Slips(ex: Executor, orgId: number, year: number) {
  await canadianOnly(ex, orgId);
  const { rows } = await sql<Record<string, string>>`
    SELECT e.id, e.code, e.name, e.sin,
           SUM(l.gross) AS a, SUM(l.cpp) AS ba, SUM(l.cpp2) AS bb, SUM(l.ei) AS c, SUM(l.pre_tax_deductions) AS d,
           SUM(l.provincial_tax) AS e, SUM(l.pensionable) AS g, SUM(l.qpip) AS h, SUM(l.insurable) AS i,
           SUM(l.employer_cpp + l.employer_cpp2) AS e_qpp, SUM(l.employer_qpip) AS e_qpip
      FROM ca_pay_lines l JOIN ca_pay_runs r ON r.id = l.run_id JOIN employees e ON e.id = l.employee_id
     WHERE l.org_id = ${orgId} AND l.province = 'QC' AND r.status IN ('posted', 'paid') AND YEAR(r.pay_date) = ${year}
     GROUP BY e.id ORDER BY e.code
  `.execute(ex);
  const t = caYear(year);
  const yampe = Math.round(t.qpp.yampe * 100);
  const qpipMie = Math.round(t.qpip.mie * 100);
  const slips: Rl1Slip[] = rows.map((r) => ({
    employeeId: String(r.id), code: r.code, name: r.name, sinMasked: maskSin(unseal(r.sin)),
    boxA: p(r.a), boxBA: p(r.ba), boxBB: p(r.bb), boxC: p(r.c), boxD: p(r.d), boxE: p(r.e),
    boxG: Math.min(p(r.g), yampe), boxH: p(r.h), boxI: Math.min(p(r.i), qpipMie),
    employerQppPaise: p(r.e_qpp), employerQpipPaise: p(r.e_qpip),
  }));
  const sum = (k: keyof Rl1Slip) => slips.reduce((tot, x) => tot + (x[k] as number), 0);
  const remitted = await ex.selectFrom('ca_remittances').select((eb) => eb.fn.sum<string>('amount').as('a'))
    .where('org_id', '=', orgId).where('authority', '=', 'RQ').where('period', 'like', `${year}-%`).executeTakeFirst();
  // The RLZ-1.S summary's source deductions: Quebec tax, QPP and QPIP, both
  // shares, against what was remitted to Revenu Québec for the year's months.
  const qpp = sum('boxBA') + sum('boxBB') + sum('employerQppPaise');
  const qpip = sum('boxH') + sum('employerQpipPaise');
  const deductions = sum('boxE') + qpp + qpip;
  const remittedPaise = p(remitted?.a ?? '0');
  // And the employer's own contributions on it: the Health Services Fund,
  // labour standards (CNT) and the workforce skills fund (WSDRF), as the
  // employer-taxes tab works them out from the same pay runs. CNESST is not on
  // the RLZ-1.S: it is squared with the CNESST's own annual statement of wages.
  const et = await employerTaxYear(ex, orgId, year);
  const owed = (k: 'hsf' | 'cnt' | 'wsdrf') => et.taxes.find((t) => t.key === k)?.owedPaise ?? 0;
  const employerOwed = owed('hsf') + owed('cnt') + owed('wsdrf');
  // Their payments carry a date, not a year: a January payment is December's
  // HSF, February's may be last year's CNT and WSDRF. So they clear what is
  // owed oldest first: what the earlier years' posted months owed, then this
  // year's, which takes at most what it owes (the rest goes to the next year).
  const [paidAll, before] = await Promise.all([
    ex.selectFrom('ca_employer_tax_payments').select((eb) => eb.fn.sum<string>('amount').as('a'))
      .where('org_id', '=', orgId).where('liability', '=', 'quebec').executeTakeFirst(),
    ex.selectFrom('ca_employer_tax_accruals').select('amounts').where('org_id', '=', orgId).where('period', '<', `${year}-01`).execute(),
  ]);
  const owedBefore = before.reduce((t, r) => {
    const a = (typeof r.amounts === 'string' ? JSON.parse(r.amounts) : r.amounts) as Record<string, number | undefined>;
    return t + (a.hsf ?? 0) + (a.cnt ?? 0) + (a.wsdrf ?? 0);
  }, 0);
  const employerPaid = Math.min(employerOwed, Math.max(0, p(paidAll?.a ?? '0') - owedBefore));
  const quebecPayroll = et.payroll.byProvince.QC ?? 0;
  const { table } = employerTaxTable(year);
  const cntBase = slips.reduce((t, x) => t + Math.min(x.boxA, Math.round(table.cnt.maxCents)), 0);
  const total = deductions + employerOwed;
  const profile = await taxProfile(ex, orgId);
  const feb = new Date(Date.UTC(year + 1, 2, 0)).toISOString().slice(0, 10);
  return {
    year,
    dueDate: feb,
    /** The company's Revenu Québec file, from its QST registration (Settings → Canada); its source-deduction account ends in RS. */
    quebecId: profile.provincialRegistrations.QC ?? null,
    slips,
    summary: {
      slips: slips.length, boxA: sum('boxA'), quebecTax: sum('boxE'),
      qppEmployees: sum('boxBA') + sum('boxBB'), qppEmployer: sum('employerQppPaise'),
      qpipEmployees: sum('boxH'), qpipEmployer: sum('employerQpipPaise'),
      /** Source deductions, against what was remitted for the year's months. */
      deductions, deductionsRemitted: remittedPaise,
      /** The employer's contributions: HSF on the Quebec payroll at the year's rate, CNT on each employee's pay to its maximum, WSDRF less training. */
      employer: {
        quebecPayroll, hsfRatePct: et.rates.hsfPct, hsf: owed('hsf'),
        cntBase, cntRatePct: table.cnt.ratePct, cnt: owed('cnt'),
        wsdrf: owed('wsdrf'), wsdrfTraining: et.settings.wsdrfTraining[String(year)] ?? 0,
        total: employerOwed, paid: employerPaid,
      },
      total, remitted: remittedPaise + employerPaid, difference: total - remittedPaise - employerPaid,
    },
  };
}

// ── Record of Employment ─────────────────────────────────────────────────────

/**
 * What a Record of Employment needs, from an employee's posted pay: the first
 * day worked, the last day paid, the final pay period, the insurable hours and
 * earnings over the periods Service Canada asks for, each period's earnings,
 * vacation pay in the final pay, and why the employment ended. It is filed on
 * ROE Web within five days of the end of the pay period in which the
 * interruption of earnings happened.
 */
export async function recordOfEmployment(ex: Executor, orgId: number, employeeId: number) {
  await canadianOnly(ex, orgId);
  const e = await ex.selectFrom('employees').selectAll().where('id', '=', employeeId).where('org_id', '=', orgId).executeTakeFirst();
  if (!e) throw notFound('That employee is not in this book.');
  if (!e.ca_pay_frequency) throw badRequest('That employee is not on the Canadian payroll.');
  const frequency = e.ca_pay_frequency as PayFrequency;
  const look = ROE_LOOKBACK[frequency];
  const periods = await ex.selectFrom('ca_pay_lines as l').innerJoin('ca_pay_runs as r', 'r.id', 'l.run_id')
    .select(['r.period_start', 'r.period_end', 'r.pay_date', 'l.hours', 'l.insurable', 'l.vacation_pay', 'l.regular', 'l.gross'])
    .where('l.employee_id', '=', employeeId).where('l.org_id', '=', orgId).where('r.status', 'in', ['posted', 'paid'])
    .orderBy('r.period_end', 'desc').execute();
  if (!periods.length) throw badRequest(`${e.name} has no posted pay yet: a Record of Employment is made from it.`);
  const hoursOf = (l: (typeof periods)[number]) => Number(l.hours) || 0;
  const forHours = periods.slice(0, look.hours);
  const forEarnings = periods.slice(0, look.earnings);
  const sin = unseal(e.sin);
  const missing: string[] = [];
  if (!e.date_of_leaving) missing.push('the last day worked (Date of leaving on the employee)');
  if (!e.roe_reason) missing.push('the reason for issuing the ROE (on the employee)');
  if (!sin) missing.push('the Social Insurance Number');
  if (e.ca_pay_type === 'salary' && forHours.every((l) => !hoursOf(l))) missing.push('insurable hours: a salaried employee\'s hours a period (on the run lines)');
  return {
    employee: { id: String(e.id), code: e.code, name: e.name, sinMasked: maskSin(sin) },
    block6PayPeriodType: look.code,
    block10FirstDayWorked: ymd(e.date_of_joining),
    block11LastDayPaid: e.date_of_leaving ? ymd(e.date_of_leaving) : ymd(periods[0].period_end),
    block12FinalPayPeriodEnding: ymd(periods[0].period_end),
    block15ATotalInsurableHours: forHours.reduce((t, l) => t + hoursOf(l), 0),
    block15BTotalInsurableEarnings: forEarnings.reduce((t, l) => t + p(l.insurable), 0),
    // Block 15C lists as many pay periods as 15A (ROE Web, Appendix D: tables 15A.1 and 15C.1), the most recent first.
    block15CEarningsByPeriod: forHours.map((l, i) => ({ period: i + 1, periodEnd: ymd(l.period_end), insurablePaise: p(l.insurable) })),
    block16Reason: e.roe_reason ? { code: e.roe_reason, label: ROE_REASONS.find((r) => r.code === e.roe_reason)?.label ?? '' } : null,
    block17AVacationPay: p(periods[0].vacation_pay),
    lookback: { hoursPeriods: look.hours, earningsPeriods: look.earnings, periodsOnFile: periods.length },
    missing,
  };
}
