import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Employer payroll taxes of a Canadian company (migration 150): worked out
// month by month from the posted pay runs (lib/payroll/canada-employer-taxes.ts),
// posted to the ledger a month at a time, and paid to each authority.
//
// A month's figure is what the year owes to the end of that month less what
// the earlier months posted: an exemption or a notch then falls in the month
// payroll crosses it, and a rate set by the year's total payroll (the HSF, the
// Ontario bracket) is corrected as the total becomes known, December taking
// the year's own. The year's total is estimated, until it is over, from last
// year's if the books have it, else from this year's months so far.
//
//   Dr Employer Payroll Taxes (6240)
//      Cr Employer Health Tax Payable (2360)           ON, BC, MB, NL
//      Cr Quebec Employer Contributions Payable (2365)  HSF, CNT, WSDRF
//      Cr Workers' Compensation Payable (2370)          CNESST and the boards
// ─────────────────────────────────────────────────────────────────────────────

import { sql } from 'kysely';
import type { Executor, Trx } from '../db';
import type { Paise } from '../../types';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { badRequest, conflict, notFound } from '../http';
import { postEntry, reverseEntry } from '../ledger/posting';
import { accountIds } from '../ledger/chart-of-accounts';
import {
  DUE, LIABILITY, TAX_LABEL, employerTaxTable, employerTaxesToDate, hsfRate, ontarioRate,
  type EmployerTaxKey, type EmployerTaxSettings, type PayrollToDate,
} from '../../payroll/canada-employer-taxes';

const KEYS: EmployerTaxKey[] = ['hsf', 'cnt', 'wsdrf', 'cnesst', 'eht_on', 'eht_bc', 'levy_mb', 'hapset_nl', 'wcb'];
const p = (v: unknown) => toPaiseFromSql(String(v ?? '0'));
const ymd = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10);

const ACCOUNTS = {
  expense: { code: '6240', name: 'Employer Payroll Taxes', type: 'expense', description: 'Employer health taxes and levies, Quebec employer contributions and workers\' compensation premiums.' },
  eht: { code: '2360', name: 'Employer Health Tax Payable', type: 'liability', description: 'Ontario and BC Employer Health Tax, the Manitoba levy and NL HAPSET owed.' },
  quebec: { code: '2365', name: 'Quebec Employer Contributions Payable', type: 'liability', description: 'Health Services Fund, labour standards (CNT) and WSDRF contributions owed to Revenu Québec.' },
  wcb: { code: '2370', name: 'Workers\' Compensation Payable', type: 'liability', description: 'CNESST and workers\' compensation board premiums owed.' },
} as const;

async function account(trx: Trx, orgId: number, key: keyof typeof ACCOUNTS): Promise<number> {
  const a = ACCOUNTS[key];
  const acc = await accountIds(trx, orgId);
  if (acc[a.code]) return acc[a.code];
  return Number((await trx.insertInto('accounts').values({
    org_id: orgId, code: a.code, name: a.name, type: a.type, subtype: null, is_system: 1, is_active: 1, description: a.description,
  }).executeTakeFirstOrThrow()).insertId);
}

export const DEFAULT_SETTINGS: EmployerTaxSettings = { hsfSector: 'other', exemptions: {}, wcb: {}, wsdrfTraining: {} };

export async function getEmployerTaxSettings(ex: Executor, orgId: number): Promise<EmployerTaxSettings> {
  const row = await ex.selectFrom('settings').select('value').where('org_id', '=', orgId).where('scope', '=', 'ca_employer_taxes').where('setting_key', '=', 'settings').executeTakeFirst();
  const v = row ? (typeof row.value === 'string' ? JSON.parse(row.value) : row.value) as Partial<EmployerTaxSettings> : {};
  return { ...DEFAULT_SETTINGS, ...v, exemptions: { ...v.exemptions }, wcb: { ...v.wcb }, wsdrfTraining: { ...v.wsdrfTraining } };
}

export async function setEmployerTaxSettings(trx: Trx, orgId: number, userId: number | null, s: EmployerTaxSettings) {
  if (s.hsfSector !== 'other' && s.hsfSector !== 'primary') throw badRequest('The HSF sector is "other" or "primary" (primary and manufacturing).');
  for (const [prov, w] of Object.entries(s.wcb)) {
    if (!/^[A-Z]{2}$/.test(prov) || !(w.ratePct >= 0 && w.ratePct <= 20)) throw badRequest(`A workers' compensation rate is a percentage of insurable earnings (0 to 20): check ${prov}.`);
  }
  for (const v of Object.values(s.exemptions)) if (v != null && !(v >= 0)) throw badRequest('An exemption cannot be negative.');
  const value = JSON.stringify(s);
  await trx.insertInto('settings').values({ org_id: orgId, scope: 'ca_employer_taxes', setting_key: 'settings', value, updated_by_user_id: userId })
    .onDuplicateKeyUpdate({ value, updated_by_user_id: userId }).execute();
  return getEmployerTaxSettings(trx, orgId);
}

/** The year's posted pay lines, by month of pay day: each employee's gross and province. */
async function payLines(ex: Executor, orgId: number, year: number) {
  const { rows } = await sql<{ month: number; employee_id: number; province: string; gross: string }>`
    SELECT MONTH(r.pay_date) AS month, l.employee_id, l.province, l.gross
      FROM ca_pay_lines l JOIN ca_pay_runs r ON r.id = l.run_id
     WHERE r.org_id = ${orgId} AND r.status IN ('posted', 'paid') AND YEAR(r.pay_date) = ${year}
  `.execute(ex);
  return rows.map((r) => ({ month: Number(r.month), employee: Number(r.employee_id), province: r.province, gross: p(r.gross) }));
}

function toDate(lines: Awaited<ReturnType<typeof payLines>>, month: number): PayrollToDate {
  const byProvince: Record<string, number> = {};
  const byEmployee = new Map<string, { province: string; grossCents: number }>();
  let totalCents = 0;
  for (const l of lines) {
    if (l.month > month) continue;
    totalCents += l.gross;
    byProvince[l.province] = (byProvince[l.province] ?? 0) + l.gross;
    const k = `${l.employee}|${l.province}`;
    const e = byEmployee.get(k) ?? { province: l.province, grossCents: 0 };
    e.grossCents += l.gross;
    byEmployee.set(k, e);
  }
  return { totalCents, byProvince, employees: [...byEmployee.values()] };
}

/** A year's employer taxes: each month's figure, what was posted and paid, and what is owed. */
export async function employerTaxYear(ex: Executor, orgId: number, year: number, today = new Date().toISOString().slice(0, 10)) {
  const org = await ex.selectFrom('organizations').select('country').where('id', '=', orgId).executeTakeFirst();
  if (org?.country !== 'CA') throw badRequest('Employer payroll taxes here are a Canadian company\'s.');
  const { table, note } = employerTaxTable(year);
  const settings = await getEmployerTaxSettings(ex, orgId);
  const [lines, lastYear, accruals, payments] = await Promise.all([
    payLines(ex, orgId, year), payLines(ex, orgId, year - 1),
    ex.selectFrom('ca_employer_tax_accruals').selectAll().where('org_id', '=', orgId).where('period', 'like', `${year}-%`).orderBy('period').execute(),
    ex.selectFrom('ca_employer_tax_payments').selectAll().where('org_id', '=', orgId).where('paid_on', '>=', `${year}-01-01` as never).where('paid_on', '<=', `${year + 1}-12-31` as never).orderBy('paid_on').execute(),
  ]);
  const lastTotal = lastYear.reduce((t, l) => t + l.gross, 0);
  const lastOntario = lastYear.filter((l) => l.province === 'ON').reduce((t, l) => t + l.gross, 0);
  const monthsWithPay = [...new Set(lines.map((l) => l.month))].sort((a, b) => a - b);
  const yearOver = today > `${year}-12-31`;
  const posted = new Map(accruals.map((a) => [a.period, a]));
  const months = [];
  let postedBefore: Record<EmployerTaxKey, number> = Object.fromEntries(KEYS.map((k) => [k, 0])) as Record<EmployerTaxKey, number>;
  let lastWorked: Record<EmployerTaxKey, number> = { ...postedBefore };
  for (let m = 1; m <= 12; m++) {
    const period = `${year}-${String(m).padStart(2, '0')}`;
    const ytd = toDate(lines, m);
    const seen = monthsWithPay.filter((x) => x <= m).length;
    // The year's total as best known at this month: the year's own when it is over (or in December), else last year's, else this year's months so far.
    const complete = m === 12 || (yearOver && m >= (monthsWithPay.at(-1) ?? 12));
    const total = toDate(lines, 12).totalCents;
    const annual = complete ? { totalCents: total, ontarioCents: toDate(lines, 12).byProvince.ON ?? 0 }
      : lastTotal > 0 ? { totalCents: lastTotal, ontarioCents: lastOntario }
      : { totalCents: seen ? Math.round((ytd.totalCents * 12) / Math.max(seen, 1)) : 0, ontarioCents: seen ? Math.round(((ytd.byProvince.ON ?? 0) * 12) / Math.max(seen, 1)) : 0 };
    const owed = employerTaxesToDate(table, settings, ytd, annual, year);
    const hasPay = monthsWithPay.includes(m);
    const row = posted.get(period);
    const postedAmounts = row ? (typeof row.amounts === 'string' ? JSON.parse(row.amounts) : row.amounts) as Record<EmployerTaxKey, number> : null;
    // What this month adds: owed to its end, less what the months before posted.
    // A month with no pay run adds nothing (its catch-up goes to the next month posted), but December
    // carries the year's last correction even without one.
    const postable = !!postedAmounts || hasPay || m === 12;
    const amounts = Object.fromEntries(KEYS.map((k) => [k, postedAmounts ? postedAmounts[k] ?? 0 : postable ? owed[k] - postedBefore[k] : 0])) as Record<EmployerTaxKey, number>;
    const total_ = KEYS.reduce((t, k) => t + amounts[k], 0);
    if (postedAmounts) postedBefore = Object.fromEntries(KEYS.map((k) => [k, postedBefore[k] + (postedAmounts[k] ?? 0)])) as Record<EmployerTaxKey, number>;
    else if (postable) postedBefore = { ...owed };
    lastWorked = owed;
    months.push({
      period, hasPay, payrollPaise: ytd.totalCents - toDate(lines, m - 1).totalCents, amounts, totalPaise: total_,
      posted: row ? { entryId: row.journal_entry_id ? String(row.journal_entry_id) : null, at: new Date(row.created_at).toISOString() } : null,
      hsfRatePct: hsfRate(annual.totalCents, settings.hsfSector, table),
    });
  }
  const accrued = Object.fromEntries(KEYS.map((k) => [k, accruals.reduce((t, a) => t + (((typeof a.amounts === 'string' ? JSON.parse(a.amounts) : a.amounts) as Record<string, number | undefined>)[k] ?? 0), 0)])) as Record<EmployerTaxKey, number>;
  const paidBy = { eht: 0, quebec: 0, wcb: 0 };
  for (const pay of payments) paidBy[pay.liability] += p(pay.amount);
  const accruedBy = { eht: 0, quebec: 0, wcb: 0 };
  for (const k of KEYS) accruedBy[LIABILITY[k]] += accrued[k];
  const full = toDate(lines, 12);
  return {
    year, note, settings,
    payroll: { totalPaise: full.totalCents, byProvince: full.byProvince, lastYearPaise: lastTotal },
    rates: { hsfPct: hsfRate(full.totalCents || lastTotal, settings.hsfSector, table), ontarioPct: ontarioRate(full.byProvince.ON ?? 0, table) },
    months,
    taxes: KEYS.map((k) => ({ key: k, label: TAX_LABEL[k], liability: LIABILITY[k], due: DUE[k], owedPaise: lastWorked[k], accruedPaise: accrued[k] })).filter((t) => t.owedPaise || t.accruedPaise),
    liabilities: (['eht', 'quebec', 'wcb'] as const).map((l) => ({ liability: l, accruedPaise: accruedBy[l], paidPaise: paidBy[l], balancePaise: accruedBy[l] - paidBy[l] })),
    payments: payments.map((x) => ({ id: String(x.id), liability: x.liability, paidOn: ymd(x.paid_on), amountPaise: p(x.amount), reference: x.reference, note: x.note })),
  };
}

/** Post a month: what it adds to the year's employer taxes, in order, once. */
export async function postEmployerTaxMonth(trx: Trx, orgId: number, userId: number | null, period: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw badRequest('A month is yyyy-mm.');
  const year = Number(period.slice(0, 4));
  const y = await employerTaxYear(trx, orgId, year);
  const month = y.months.find((m) => m.period === period)!;
  if (month.posted) throw conflict(`${period} is already posted.`);
  const unpostedBefore = y.months.find((m) => m.period < period && m.hasPay && !m.posted);
  if (unpostedBefore) throw conflict(`Post ${unpostedBefore.period} first: the months are posted in order.`);
  if (!month.totalPaise) throw badRequest(`Nothing is owed for ${period}.`);
  const branch = await trx.selectFrom('branches').select('id').where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirstOrThrow();
  const by = { eht: 0, quebec: 0, wcb: 0 };
  for (const k of KEYS) by[LIABILITY[k]] += month.amounts[k];
  const last = new Date(Date.UTC(year, Number(period.slice(5)), 0)).toISOString().slice(0, 10);
  const lines = [
    { accountId: await account(trx, orgId, 'expense'), debit: month.totalPaise > 0 ? month.totalPaise : 0, credit: month.totalPaise < 0 ? -month.totalPaise : 0, description: `Employer payroll taxes, ${period}` },
    ...(['eht', 'quebec', 'wcb'] as const).filter((l) => by[l] !== 0).map(async (l) => ({
      accountId: await account(trx, orgId, l), credit: by[l] > 0 ? by[l] : 0, debit: by[l] < 0 ? -by[l] : 0,
      description: KEYS.filter((k) => LIABILITY[k] === l && month.amounts[k]).map((k) => `${TAX_LABEL[k]} ${(month.amounts[k] / 100).toFixed(2)}`).join('; '),
    })),
  ];
  const entry = await postEntry(trx, {
    orgId, branchId: branch.id, date: last, memo: `Employer payroll taxes for ${period}`, sourceType: 'payroll', sourceId: null, userId, module: 'accountant',
    lines: await Promise.all(lines),
  });
  await trx.insertInto('ca_employer_tax_accruals').values({
    org_id: orgId, period, amounts: JSON.stringify(month.amounts), total: toSqlFromPaise(month.totalPaise), journal_entry_id: entry.id, created_by_user_id: userId,
  }).execute();
  return { entryId: entry.id, totalPaise: month.totalPaise, amounts: month.amounts };
}

/** Take back the last month posted (reversed, never deleted from the ledger). */
export async function unpostEmployerTaxMonth(trx: Trx, orgId: number, userId: number | null, period: string) {
  const row = await trx.selectFrom('ca_employer_tax_accruals').selectAll().where('org_id', '=', orgId).where('period', '=', period).executeTakeFirst();
  if (!row) throw notFound(`${period} is not posted.`);
  const later = await trx.selectFrom('ca_employer_tax_accruals').select('period').where('org_id', '=', orgId).where('period', '>', period).where('period', 'like', `${period.slice(0, 4)}-%`).executeTakeFirst();
  if (later) throw conflict(`${later.period} is posted after it: take the months back from the last.`);
  if (row.journal_entry_id) await reverseEntry(trx, orgId, row.journal_entry_id, { userId, memo: `Employer payroll taxes for ${period} taken back`, module: 'accountant' });
  await trx.deleteFrom('ca_employer_tax_accruals').where('id', '=', row.id).execute();
}

/** A payment to an authority: what is owed on its payable, cleared from the bank. */
export async function payEmployerTax(trx: Trx, orgId: number, userId: number | null, input: { liability: 'eht' | 'quebec' | 'wcb'; amountPaise: Paise; paidOn: string; bankAccountId: number; reference?: string | null; note?: string | null }) {
  if (!(input.amountPaise > 0)) throw badRequest('Give the amount paid.');
  const bank = await trx.selectFrom('bank_accounts').select(['id', 'name', 'ledger_account_id']).where('id', '=', input.bankAccountId).where('org_id', '=', orgId).executeTakeFirst();
  if (!bank) throw notFound('That bank account does not exist.');
  const branch = await trx.selectFrom('branches').select('id').where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirstOrThrow();
  const names = { eht: 'Employer health tax', quebec: 'Quebec employer contributions', wcb: 'Workers\' compensation' };
  const entry = await postEntry(trx, {
    orgId, branchId: branch.id, date: input.paidOn, memo: `${names[input.liability]} paid${input.reference ? `, ${input.reference}` : ''}`, sourceType: 'payroll_payment', sourceId: null, userId, module: 'banking',
    lines: [
      { accountId: await account(trx, orgId, input.liability), debit: input.amountPaise, description: names[input.liability] },
      { accountId: bank.ledger_account_id, credit: input.amountPaise, description: `${names[input.liability]} from ${bank.name}` },
    ],
  });
  const id = Number((await trx.insertInto('ca_employer_tax_payments').values({
    org_id: orgId, liability: input.liability, paid_on: input.paidOn, amount: toSqlFromPaise(input.amountPaise), bank_account_id: bank.id,
    reference: input.reference?.trim().slice(0, 60) || null, note: input.note?.trim().slice(0, 300) || null, journal_entry_id: entry.id, created_by_user_id: userId,
  }).executeTakeFirstOrThrow()).insertId);
  return { id, entryId: entry.id };
}
