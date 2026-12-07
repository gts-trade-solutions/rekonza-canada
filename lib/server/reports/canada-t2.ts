import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// A Canadian company's year-end returns from its books (migration 142,
// lib/tax/canada-t2.ts):
//
//   T5018   what each flagged construction subcontractor was paid in the
//           reporting period (their bills and expenses, GST/HST and PST
//           included), reported when it is more than $500 before GST/HST
//   NR4     the gross paid to each non-resident under each income code, and
//           the Part XIII tax held back, with the month-by-month remittances
//   Schedule 8   capital cost allowance class by class: the undepreciated
//           capital cost the year opens with, additions and disposal proceeds
//           from the fixed-asset register, the first-year rule that applies,
//           the allowance and the closing balance
//   GIFI    the balance sheet (Schedule 100) and income statement (Schedule
//           125) item by item, with their totals and the checks the CRA makes
//
// The T2 return itself is filed with certified tax software; these are the
// figures that software asks for, and a GIFI file it can import.
// ─────────────────────────────────────────────────────────────────────────────

import { sql } from 'kysely';
import type { Executor, Trx } from '../db';
import type { Paise } from '../../types';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { unseal } from '../crypto/fields';
import { badRequest, conflict, notFound } from '../http';
import { postEntry, type DraftLine } from '../ledger/posting';
import { CODE, accountIds, requireAccount } from '../ledger/chart-of-accounts';
import { balanceSheet, profitAndLoss, type AccountBalance } from './statements';
import { taxProfile } from '../services/tax-profile';
import { estimateTax } from '../../tax/canada-corporate';
import { maskSin } from '../../payroll/canada';
import { remittanceDueDate } from '../../payroll/canada';
import {
  ccaClass, CCA_CLASSES, class101Limit, countryAlpha3, defaultGifi, expensingRate, firstYearFactor, GIFI_ACCUMULATED, GIFI_COST_OF_SALES,
  GIFI_CURRENT_ASSETS, GIFI_CURRENT_LIABILITIES, GIFI_EQUITY, GIFI_LONG_TERM_LIABILITIES, GIFI_NAMES, GIFI_OTHER_ASSETS, GIFI_REVENUE,
  GIFI_TANGIBLE, nr4CodeLabel, T5018_THRESHOLD_CENTS, t5018DueDate,
} from '../../tax/canada-t2';

const p = toPaiseFromSql;
const ymd = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d ?? '').slice(0, 10));

async function canadianOnly(ex: Executor, orgId: number) {
  if ((await taxProfile(ex, orgId)).country !== 'CA') throw badRequest('These are a Canadian company\'s returns.');
}

/** The fiscal year that ends in a calendar year: 1 January to 31 December unless the company's year starts elsewhere. */
export async function fiscalYear(ex: Executor, orgId: number, endingIn: number): Promise<{ from: string; to: string }> {
  const o = await ex.selectFrom('organizations').select('fiscal_year_start_month').where('id', '=', orgId).executeTakeFirst();
  const m = Number(o?.fiscal_year_start_month ?? 1);
  if (m === 1) return { from: `${endingIn}-01-01`, to: `${endingIn}-12-31` };
  const from = new Date(Date.UTC(endingIn - 1, m - 1, 1));
  const to = new Date(Date.UTC(endingIn, m - 1, 0));
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
}

// ── T5018 ────────────────────────────────────────────────────────────────────

export interface T5018Slip {
  contactId: string; name: string; identifier: string | null; identifierKind: 'BN' | 'SIN' | null; address: string | null;
  /** Box 22: what was paid, GST/HST and PST included. */
  box22: Paise;
  /** The same before GST/HST: what the $500 test is made on. */
  beforeTaxPaise: Paise;
  reportable: boolean;
  documents: number;
  problems: string[];
}

export async function t5018Return(ex: Executor, orgId: number, year: number) {
  await canadianOnly(ex, orgId);
  const org = await ex.selectFrom('organizations').select(['ca_construction', 'ca_t5018_period']).where('id', '=', orgId).executeTakeFirstOrThrow();
  const period = org.ca_t5018_period === 'fiscal' ? await fiscalYear(ex, orgId, year) : { from: `${year}-01-01`, to: `${year}-12-31` };
  const { rows } = await sql<Record<string, string>>`
    SELECT c.id, c.display_name, c.gstin, c.ca_sin, c.billing_address, c.billing_city, c.billing_state, c.billing_pincode,
           COALESCE(SUM(d.total), 0) AS total, COALESCE(SUM(d.gst), 0) AS gst, COUNT(d.id) AS n
      FROM contacts c
      LEFT JOIN (
        SELECT b.id, b.vendor_id, b.total + b.tds_amount AS total, b.cgst + b.igst AS gst
          FROM bills b WHERE b.org_id = ${orgId} AND b.status NOT IN ('draft', 'void') AND b.bill_date BETWEEN ${period.from} AND ${period.to}
        UNION ALL
        SELECT e.id, e.vendor_id, e.total, e.cgst + e.igst
          FROM expenses e WHERE e.org_id = ${orgId} AND e.status <> 'void' AND e.expense_date BETWEEN ${period.from} AND ${period.to} AND e.vendor_id IS NOT NULL
      ) d ON d.vendor_id = c.id
     WHERE c.org_id = ${orgId} AND c.ca_t5018 = 1 AND c.is_archived = 0
     GROUP BY c.id ORDER BY c.display_name
  `.execute(ex);
  const slips: T5018Slip[] = rows.map((r) => {
    const box22 = p(r.total);
    const beforeTax = box22 - p(r.gst);
    const sin = unseal(r.ca_sin);
    const problems: string[] = [];
    if (!r.gstin && !sin) problems.push('No GST/HST number or SIN: box 24 needs one of them.');
    const address = [r.billing_address, r.billing_city, r.billing_state, r.billing_pincode].filter(Boolean).join(', ') || null;
    if (!address) problems.push('No address on the contact.');
    return {
      contactId: String(r.id), name: r.display_name, identifier: r.gstin || (sin ? maskSin(sin) : null), identifierKind: r.gstin ? 'BN' : sin ? 'SIN' : null,
      address, box22, beforeTaxPaise: beforeTax, reportable: beforeTax > T5018_THRESHOLD_CENTS, documents: Number(r.n), problems,
    };
  });
  const reported = slips.filter((s) => s.reportable);
  return {
    year, period, dueDate: t5018DueDate(period.to), construction: !!org.ca_construction, periodKind: org.ca_t5018_period,
    slips,
    summary: { line80Slips: reported.length, line82Total: reported.reduce((t, s) => t + s.box22, 0) },
  };
}

// ── NR4 ──────────────────────────────────────────────────────────────────────

export interface Nr4Slip {
  contactId: string; name: string; countryCode: string; recipientType: number | null; incomeCode: string; incomeLabel: string;
  /** Box 16: gross income paid; box 17: non-resident tax withheld. */
  box16: Paise; box17: Paise; ratePct: number; documents: number; problems: string[];
}

/** Part XIII tax held back in a month, and what was remitted for it. */
export interface Nr4Month { period: string; dueDate: string; withheldPaise: Paise; paid: { amountPaise: Paise; paidOn: string } | null }

export async function nr4Return(ex: Executor, orgId: number, year: number) {
  await canadianOnly(ex, orgId);
  const org = await ex.selectFrom('organizations').select(['ca_nr_account']).where('id', '=', orgId).executeTakeFirstOrThrow();
  // Bills and expenses both hold Part XIII tax back (migrations 142 and 153).
  const held = sql`
    SELECT b.vendor_id, b.tds_section, b.subtotal AS gross, b.tds_amount, b.tds_rate_pct, b.bill_date AS on_date
      FROM bills b WHERE b.org_id = ${orgId} AND b.status NOT IN ('draft', 'void') AND b.tds_section LIKE 'NR4-%'
       AND b.bill_date BETWEEN ${`${year}-01-01`} AND ${`${year}-12-31`}
    UNION ALL
    SELECT e.vendor_id, e.tds_section, e.amount, e.tds_amount, e.tds_rate_pct, e.expense_date
      FROM expenses e WHERE e.org_id = ${orgId} AND e.status <> 'void' AND e.tds_section LIKE 'NR4-%'
       AND e.expense_date BETWEEN ${`${year}-01-01`} AND ${`${year}-12-31`}`;
  const { rows } = await sql<Record<string, string>>`
    SELECT c.id, c.display_name, c.country, c.ca_recipient_type, SUBSTRING(h.tds_section, 5) AS code,
           SUM(h.gross) AS gross, SUM(h.tds_amount) AS tax, MAX(h.tds_rate_pct) AS rate, COUNT(*) AS n
      FROM (${held}) h JOIN contacts c ON c.id = h.vendor_id
     GROUP BY c.id, code ORDER BY c.display_name, code
  `.execute(ex);
  const slips: Nr4Slip[] = rows.map((r) => {
    const problems: string[] = [];
    if (!r.country) problems.push('No country on the vendor: box 12 needs it.');
    if (!r.ca_recipient_type) problems.push('No recipient type on the vendor (box 11).');
    return {
      contactId: String(r.id), name: r.display_name, countryCode: countryAlpha3(r.country), recipientType: r.ca_recipient_type ? Number(r.ca_recipient_type) : null,
      incomeCode: r.code, incomeLabel: nr4CodeLabel(r.code), box16: p(r.gross), box17: p(r.tax), ratePct: Number(r.rate), documents: Number(r.n), problems,
    };
  });
  const monthly = await sql<{ period: string; tax: string }>`
    SELECT DATE_FORMAT(h.on_date, '%Y-%m') AS period, SUM(h.tds_amount) AS tax
      FROM (${held}) h GROUP BY period ORDER BY period
  `.execute(ex);
  const paid = await ex.selectFrom('ca_remittances').selectAll().where('org_id', '=', orgId).where('authority', '=', 'NR4').where('period', 'like', `${year}-%`).execute();
  const months: Nr4Month[] = monthly.rows.filter((m) => p(m.tax) > 0).map((m) => {
    const r = paid.find((x) => x.period === m.period);
    return { period: m.period, dueDate: remittanceDueDate(m.period), withheldPaise: p(m.tax), paid: r ? { amountPaise: p(r.amount), paidOn: ymd(r.paid_on) } : null };
  });
  const withheld = slips.reduce((t, s) => t + s.box17, 0);
  const remitted = paid.reduce((t, r) => t + p(r.amount), 0);
  return {
    year, nrAccount: org.ca_nr_account, dueDate: `${year + 1}-03-31`,
    slips, months,
    summary: { slips: slips.length, grossPaise: slips.reduce((t, s) => t + s.box16, 0), withheldPaise: withheld, remittedPaise: remitted, balancePaise: withheld - remitted },
  };
}

/** Send a month's Part XIII tax to the CRA: Dr the tax held back, Cr the bank. */
export async function remitNr4(trx: Trx, orgId: number, userId: number | null, o: { period: string; bankAccountId: number; paidOn: string; reference?: string | null }): Promise<number> {
  await canadianOnly(trx, orgId);
  const r = await nr4Return(trx, orgId, Number(o.period.slice(0, 4)));
  const m = r.months.find((x) => x.period === o.period);
  if (!m) throw badRequest(`No Part XIII tax was held back in ${o.period}.`);
  if (m.paid) throw conflict(`The Part XIII tax for ${o.period} is already recorded as remitted.`);
  const bank = await trx.selectFrom('bank_accounts').select(['id', 'name', 'ledger_account_id']).where('id', '=', o.bankAccountId).where('org_id', '=', orgId).executeTakeFirst();
  if (!bank) throw notFound('That bank account does not exist.');
  const acc = await accountIds(trx, orgId);
  const branch = await trx.selectFrom('branches').select('id').where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirstOrThrow();
  const lines: DraftLine[] = [
    { accountId: requireAccount(acc, CODE.TCS_PAYABLE), debit: m.withheldPaise, description: `Part XIII tax for ${o.period}` },
    { accountId: bank.ledger_account_id, credit: m.withheldPaise, description: `Non-resident tax for ${o.period} to the CRA` },
  ];
  const entry = await postEntry(trx, {
    orgId, branchId: branch.id, date: o.paidOn, memo: `Part XIII (non-resident) tax remitted for ${o.period}`, sourceType: 'statutory_payment', userId, module: 'banking', lines,
  });
  const id = Number((await trx.insertInto('ca_remittances').values({
    org_id: orgId, authority: 'NR4', period: o.period, income_tax: toSqlFromPaise(m.withheldPaise), amount: toSqlFromPaise(m.withheldPaise),
    paid_on: o.paidOn, bank_account_id: bank.id, reference: o.reference || null, journal_entry_id: entry.id, created_by_user_id: userId,
  }).executeTakeFirstOrThrow()).insertId);
  await trx.updateTable('journal_entries').set({ source_id: id }).where('id', '=', entry.id).execute();
  return id;
}

// ── Schedule 8: capital cost allowance ───────────────────────────────────────

export interface CcaRow {
  classCode: string; label: string; ratePct: number;
  /** Col 2: UCC at the start of the year. */
  openingPaise: Paise;
  /** Col 3: cost of acquisitions; col 5: proceeds of dispositions (not more than cost). */
  additionsPaise: Paise; proceedsPaise: Paise;
  /** UCC before the allowance, and the allowance's base after the first-year rule. */
  uccBeforePaise: Paise; basePaise: Paise;
  /** What the first-year rule did to the year's net additions. */
  firstYearNote: string;
  ccaPaise: Paise;
  /** Income when the class goes below zero, or a loss when its last asset is gone. */
  recapturePaise: Paise; terminalLossPaise: Paise;
  closingPaise: Paise;
  assets: { tagNo: string; name: string; costPaise: Paise; availableOn: string }[];
  notes: string[];
}

/**
 * Schedule 8 for the tax year ending in `year`. Each asset class's CCA class
 * and rate are its income-tax block and rate; an asset counts as an addition
 * in the year it became available for use (was put to use), and as a
 * disposition at the lesser of its proceeds and its cost. The opening UCC of
 * a class is what was entered for it (ca_cca_opening), or the closing UCC
 * this schedule works out for the year before.
 */
export async function ccaSchedule(ex: Executor, orgId: number, year: number, depth = 0): Promise<{ year: number; period: { from: string; to: string }; rows: CcaRow[]; totals: { ccaPaise: Paise; recapturePaise: Paise; terminalLossPaise: Paise; closingPaise: Paise }; unclassed: string[] }> {
  await canadianOnly(ex, orgId);
  const period = await fiscalYear(ex, orgId, year);
  const assets = await ex.selectFrom('fixed_assets as a').innerJoin('asset_classes as c', 'c.id', 'a.class_id')
    .select(['a.id', 'a.tag_no', 'a.name', 'a.acquired_on', 'a.put_to_use_on', 'a.disposed_on', 'a.disposal_value', 'a.status', 'c.it_block', 'c.it_rate_pct', 'c.name as class_name'])
    .where('a.org_id', '=', orgId).execute();
  const costs = await ex.selectFrom('asset_costs').select(['asset_id', (eb) => eb.fn.sum<string>('amount').as('cost')]).where('org_id', '=', orgId).groupBy('asset_id').execute();
  const costOf = new Map(costs.map((c) => [c.asset_id, p(c.cost ?? '0')]));
  const openings = await ex.selectFrom('ca_cca_opening').selectAll().where('org_id', '=', orgId).where('tax_year', '=', year).execute();
  const entered = new Map(openings.map((o) => [o.class_code, p(o.opening_ucc)]));

  // The year before, for the opening balances nobody entered. Bounded: a book rarely goes back far.
  const earliest = assets.reduce((m, a) => (a.put_to_use_on && ymd(a.put_to_use_on) < m ? ymd(a.put_to_use_on) : m), period.from);
  const prior = depth < 12 && earliest < period.from ? await ccaSchedule(ex, orgId, year - 1, depth + 1) : null;
  const priorClosing = new Map((prior?.rows ?? []).map((r) => [r.classCode, r.closingPaise]));

  const codes = new Set<string>([...entered.keys(), ...priorClosing.keys()]);
  const unclassed: string[] = [];
  for (const a of assets) {
    const code = String(a.it_block ?? '').trim();
    if (!ccaClass(code)) { if (!unclassed.includes(a.class_name)) unclassed.push(a.class_name); continue; }
    codes.add(code);
  }

  const rows: CcaRow[] = [];
  for (const code of [...codes].sort((x, y) => Number(x) - Number(y))) {
    const cls = ccaClass(code)!;
    const mine = assets.filter((a) => String(a.it_block ?? '').trim() === code);
    const opening = entered.get(code) ?? priorClosing.get(code) ?? 0;
    const notes: string[] = [];
    let additions = 0, proceeds = 0, base = 0;
    const added: CcaRow['assets'] = [];
    let factorNote = '';
    for (const a of mine) {
      const cost = costOf.get(a.id) ?? 0;
      const available = a.put_to_use_on ? ymd(a.put_to_use_on) : null;
      // A class 10.1 vehicle's cost is capped at the prescribed limit.
      let capital = cost;
      if (code === '10.1' && available) {
        const lim = class101Limit(Number(available.slice(0, 4)));
        if (cost > lim.limitCents) { capital = lim.limitCents; if (!lim.latestKnown) notes.push(`Class 10.1 limit: the ${available.slice(0, 4)} amount was not published when this was written; the latest known was used.`); }
      }
      if (available && available >= period.from && available <= period.to) {
        additions += capital;
        added.push({ tagNo: a.tag_no, name: a.name, costPaise: capital, availableOn: available });
        const acquired = ymd(a.acquired_on);
        const expensing = cls.firstYear === 'expensing' || code === '43' ? expensingRate(code, Number(available.slice(0, 4))) : null;
        if (expensing != null && (code !== '43' || acquired > '2025-12-31')) {
          // An enhanced first-year allowance on the addition itself.
          base += Math.round((capital * expensing) / cls.ratePct);
          factorNote = `enhanced first-year allowance of ${expensing}%`;
        } else {
          const f = firstYearFactor(cls, acquired, available);
          base += Math.round(capital * f);
          factorNote = f === 0.5 ? 'half-year rule: half of net additions' : f === 1 ? 'accelerated investment incentive: half-year rule lifted' : `accelerated investment incentive: ${f} × net additions`;
        }
      }
      if (a.disposed_on && ymd(a.disposed_on) >= period.from && ymd(a.disposed_on) <= period.to) {
        proceeds += Math.min(p(a.disposal_value ?? '0'), capital);
      }
    }
    const before = opening + additions - proceeds;
    // Proceeds come off the additions' base first; the opening balance takes the rate in full.
    const allowanceBase = Math.max(0, opening - Math.max(0, proceeds - additions)) + Math.max(0, base - Math.min(proceeds, base));
    const anyLeft = mine.some((a) => a.status !== 'disposed' || (a.disposed_on && ymd(a.disposed_on) > period.to));
    let cca = 0, recapture = 0, terminal = 0;
    if (before < 0) recapture = -before;
    else if (!anyLeft && mine.length && before > 0 && code !== '10.1') terminal = before;
    else cca = Math.min(before, Math.round((allowanceBase * cls.ratePct) / 100));
    if (code === '10.1' && !anyLeft && mine.length) notes.push('Class 10.1: no recapture or terminal loss on a passenger vehicle; half the allowance is allowed in the year of sale.');
    rows.push({
      classCode: code, label: cls.label, ratePct: cls.ratePct, openingPaise: opening, additionsPaise: additions, proceedsPaise: proceeds,
      uccBeforePaise: before, basePaise: allowanceBase, firstYearNote: additions ? factorNote : '', ccaPaise: cca,
      recapturePaise: recapture, terminalLossPaise: terminal, closingPaise: Math.max(0, before - cca - terminal), assets: added, notes,
    });
  }
  const sum = (k: 'ccaPaise' | 'recapturePaise' | 'terminalLossPaise' | 'closingPaise') => rows.reduce((t, r) => t + r[k], 0);
  return { year, period, rows, totals: { ccaPaise: sum('ccaPaise'), recapturePaise: sum('recapturePaise'), terminalLossPaise: sum('terminalLossPaise'), closingPaise: sum('closingPaise') }, unclassed };
}

export async function setCcaOpening(trx: Trx, orgId: number, o: { classCode: string; taxYear: number; openingPaise: Paise }) {
  await canadianOnly(trx, orgId);
  if (!ccaClass(o.classCode)) throw badRequest(`${o.classCode} is not a CCA class this schedule knows. Known: ${CCA_CLASSES.map((c) => c.code).join(', ')}.`);
  if (o.openingPaise < 0) throw badRequest('An undepreciated capital cost cannot be negative.');
  await trx.insertInto('ca_cca_opening').values({ org_id: orgId, class_code: o.classCode, tax_year: o.taxYear, opening_ucc: toSqlFromPaise(o.openingPaise) })
    .onDuplicateKeyUpdate({ opening_ucc: toSqlFromPaise(o.openingPaise) }).execute();
}

// ── GIFI: Schedules 100 and 125 ──────────────────────────────────────────────

/** The chart's own accounts, by their code, where the account's name alone would not say it. */
const GIFI_BY_CHART_CODE: Record<string, string> = {
  [CODE.AR]: '1060', [CODE.DOUBTFUL_DEBTS_PROVISION]: '1061', [CODE.BANK_DEFAULT]: '1001', [CODE.CASH]: '1001', [CODE.PAYMENT_CLEARING]: '1001',
  [CODE.SECURITY_DEPOSITS]: '1240', [CODE.LOANS_ADVANCES]: '1240', [CODE.ITC_CGST]: '1483', [CODE.ITC_SGST]: '1483', [CODE.ITC_IGST]: '1483',
  [CODE.INVENTORY]: '1120', [CODE.FIXED_ASSETS]: '1740', [CODE.PLANT_MACHINERY]: '1740', [CODE.COMPUTERS]: '1774', [CODE.VEHICLES]: '1742',
  [CODE.BUILDINGS]: '1680', [CODE.CWIP]: '1900', [CODE.ACCUMULATED_DEPRECIATION]: '1741', [CODE.ASSET_DISPOSAL]: '1480', [CODE.INVESTMENTS]: '2180',
  [CODE.CURRENT_INVESTMENTS]: '1180', [CODE.SUSPENSE]: '1480',
  [CODE.AP]: '2620', [CODE.GOODS_RECEIVED_NOT_BILLED]: '2620', [CODE.GST_CGST]: '2680', [CODE.GST_SGST]: '2680', [CODE.GST_IGST]: '2680',
  [CODE.TDS_PAYABLE]: '2680', [CODE.TCS_PAYABLE]: '2680', [CODE.PF_PAYABLE]: '2620', [CODE.ESI_PAYABLE]: '2620', [CODE.PT_PAYABLE]: '2620',
  [CODE.UNEARNED]: '2770', [CODE.SALARIES_PAYABLE]: '2620', [CODE.CREDIT_CARD]: '2620', [CODE.BANK_OD]: '2600', [CODE.SECURED_LOANS]: '3140',
  [CODE.UNSECURED_LOANS]: '3140', [CODE.PROVISIONS]: '2620', [CODE.INCOME_TAX_PROVISION]: '2680', [CODE.DEPOSITS_RECEIVED]: '2770',
  [CODE.CAPITAL]: '3500', [CODE.DRAWINGS]: '3600', [CODE.RETAINED]: '3600', [CODE.OPENING_BALANCE_EQUITY]: '3600',
  [CODE.SALES]: '8000', [CODE.SERVICE_INCOME]: '8000', [CODE.SHIPPING_INCOME]: '8000', [CODE.DISCOUNT_ALLOWED]: '8000', [CODE.DISCOUNT_RECEIVED]: '8230',
  [CODE.OTHER_INCOME]: '8230', [CODE.PROFIT_ON_ASSET_SALE]: '8210', [CODE.FX_GAIN]: '8231',
  [CODE.COGS]: '8320', [CODE.PURCHASES]: '8320', [CODE.FREIGHT]: '8450',
  [CODE.RENT]: '8910', [CODE.SALARIES]: '9060', [CODE.EMPLOYER_CONTRIBUTIONS]: '8622', [CODE.STAFF_REIMBURSEMENTS]: '9060', '6240': '8622', [CODE.PROFESSIONAL]: '8860',
  [CODE.COMMISSION]: '9270', [CODE.UTILITIES]: '9220', [CODE.INTERNET]: '9225', [CODE.FUEL]: '9281', [CODE.OFFICE]: '8810', [CODE.MARKETING]: '8520',
  [CODE.BANK_CHARGES]: '8710', [CODE.ROUNDING]: '9270', [CODE.WRITE_OFF]: '8590', [CODE.DOUBTFUL_DEBTS_EXPENSE]: '8590', [CODE.TAX_INTEREST]: '9270',
  [CODE.DEPRECIATION]: '8670', [CODE.LOSS_ON_ASSET_SALE]: '8210', [CODE.FX_LOSS]: '8231', [CODE.CASH_SHORT_EXCESS]: '9270',
};

export interface GifiLine { code: string; name: string; amountPaise: Paise; accounts: { accountId?: string; code: string; name: string; amountPaise: Paise }[]; total?: boolean }

export async function gifiSchedules(ex: Executor, orgId: number, year: number) {
  await canadianOnly(ex, orgId);
  const period = await fiscalYear(ex, orgId, year);
  const [bs, pl, chosen] = await Promise.all([
    balanceSheet(ex, orgId, period.to),
    profitAndLoss(ex, orgId, period.from, period.to),
    ex.selectFrom('accounts').select(['id', 'gifi_code']).where('org_id', '=', orgId).where('gifi_code', 'is not', null).execute(),
  ]);
  const chosenBy = new Map(chosen.map((c) => [String(c.id), c.gifi_code as string]));
  const gifiOf = (r: AccountBalance): string => {
    if (chosenBy.has(r.accountId)) return chosenBy.get(r.accountId)!;
    // Figures the statements work out rather than read from a ledger.
    if (r.accountId === 'closing-stock') return '1120';
    if (r.accountId === 'opening-stock') return '3600';
    if (r.type === 'equity' && !r.code) return '3600';
    return GIFI_BY_CHART_CODE[r.code] ?? defaultGifi({ code: r.code, name: r.name, type: r.type, subtype: r.subtype });
  };
  const collect = (rows: AccountBalance[], sign: (r: AccountBalance, gifi: string) => number) => {
    const by = new Map<string, GifiLine>();
    for (const r of rows) {
      if (!r.balancePaise) continue;
      const code = gifiOf(r);
      const line = by.get(code) ?? { code, name: GIFI_NAMES[code] ?? `GIFI ${code}`, amountPaise: 0, accounts: [] };
      const amount = sign(r, code);
      line.amountPaise += amount;
      // A ledger account (not a figure the statements work out) can be moved to another GIFI item.
      line.accounts.push({ ...(/^\d+$/.test(r.accountId) ? { accountId: r.accountId } : {}), code: r.code, name: r.name, amountPaise: amount });
      by.set(code, line);
    }
    return by;
  };

  // ── Schedule 100 ──
  // Accumulated amortization is reported as a positive figure under its own code and taken off the total.
  const assets = collect(bs.assetRows, (r, g) => (GIFI_ACCUMULATED.includes(g) || g === '1061' ? -r.balancePaise : r.balancePaise));
  const liabilities = collect(bs.liabilityRows, (r) => r.balancePaise);
  const equity = collect(bs.equityRows, (r) => r.balancePaise);
  const pick = (m: Map<string, GifiLine>, codes: string[]) => codes.map((c) => m.get(c)).filter((x): x is GifiLine => !!x && x.amountPaise !== 0);
  const others = (m: Map<string, GifiLine>, known: string[]) => [...m.values()].filter((l) => !known.includes(l.code) && l.amountPaise !== 0);
  const total = (code: string, amountPaise: Paise): GifiLine => ({ code, name: GIFI_NAMES[code], amountPaise, accounts: [], total: true });
  const sum = (ls: GifiLine[]) => ls.reduce((t, l) => t + l.amountPaise, 0);

  const current = [...pick(assets, GIFI_CURRENT_ASSETS)];
  // The allowance reduces receivables: it is shown as a positive figure and subtracted.
  const currentTotal = current.reduce((t, l) => t + (l.code === '1061' ? -l.amountPaise : l.amountPaise), 0);
  const tangible = pick(assets, GIFI_TANGIBLE);
  const accumulated = pick(assets, GIFI_ACCUMULATED);
  const otherAssets = [...pick(assets, GIFI_OTHER_ASSETS), ...others(assets, [...GIFI_CURRENT_ASSETS, ...GIFI_TANGIBLE, ...GIFI_ACCUMULATED, ...GIFI_OTHER_ASSETS])];
  const totalAssets = currentTotal + sum(tangible) - sum(accumulated) + sum(otherAssets);
  const curLiab = [...pick(liabilities, GIFI_CURRENT_LIABILITIES), ...others(liabilities, [...GIFI_CURRENT_LIABILITIES, ...GIFI_LONG_TERM_LIABILITIES])];
  const longLiab = pick(liabilities, GIFI_LONG_TERM_LIABILITIES);
  const totalLiabilities = sum(curLiab) + sum(longLiab);
  // Everything in equity that is not share capital or surplus is retained earnings, this year's profit included.
  const share = pick(equity, ['3500', '3540']);
  // The balance sheet works the earnings out rather than reading them from a ledger: earlier years' and this year's.
  const retained = [...equity.values()].filter((l) => !['3500', '3540'].includes(l.code)).reduce((t, l) => t + l.amountPaise, 0)
    + bs.priorYearsEarnings + bs.currentPeriodEarnings;
  const retainedAccounts = [
    ...[...equity.values()].filter((l) => !['3500', '3540'].includes(l.code)).flatMap((l) => l.accounts),
    ...(bs.priorYearsEarnings ? [{ code: '', name: 'Earnings of earlier years', amountPaise: bs.priorYearsEarnings }] : []),
    ...(bs.currentPeriodEarnings ? [{ code: '', name: "This year's net income", amountPaise: bs.currentPeriodEarnings }] : []),
  ];
  const equityLines: GifiLine[] = [...share, { code: '3600', name: GIFI_NAMES['3600'], amountPaise: retained, accounts: retainedAccounts }];
  const totalEquity = sum(equityLines);
  const schedule100: GifiLine[] = [
    ...current, total('1599', currentTotal),
    ...tangible, total('2008', sum(tangible)), ...accumulated, total('2009', sum(accumulated)),
    ...otherAssets, total('2599', totalAssets),
    ...curLiab, total('3139', sum(curLiab)), ...longLiab, total('3499', totalLiabilities),
    ...equityLines, total('3620', totalEquity), total('3640', totalLiabilities + totalEquity),
  ];

  // ── Schedule 125 ──
  const revenue = collect(pl.incomeRows, (r) => r.balancePaise);
  const expenses = collect(pl.expenseRows, (r) => r.balancePaise);
  const sales = pick(revenue, ['8000']);
  const otherRevenue = [...revenue.values()].filter((l) => l.code !== '8000' && l.amountPaise !== 0);
  // Gains and losses on disposals and exchange net against each other under one code.
  for (const c of ['8210', '8231']) {
    const e = expenses.get(c);
    if (!e) continue;
    const r = otherRevenue.find((l) => l.code === c);
    if (r) { r.amountPaise -= e.amountPaise; r.accounts.push(...e.accounts.map((a) => ({ ...a, amountPaise: -a.amountPaise }))); }
    else otherRevenue.push({ ...e, amountPaise: -e.amountPaise, accounts: e.accounts.map((a) => ({ ...a, amountPaise: -a.amountPaise })) });
    expenses.delete(c);
  }
  const totalRevenue = sum(sales) + sum(otherRevenue);
  const purchases = pick(expenses, ['8320', '8450']);
  const cost: GifiLine[] = [
    ...(pl.openingStockPaise ? [{ code: '8300', name: GIFI_NAMES['8300'], amountPaise: pl.openingStockPaise, accounts: [] }] : []),
    ...purchases,
    ...(pl.closingStockPaise ? [{ code: '8500', name: GIFI_NAMES['8500'], amountPaise: pl.closingStockPaise, accounts: [] }] : []),
  ];
  const costOfSales = pl.openingStockPaise + sum(purchases) - pl.closingStockPaise;
  const incomeTax = expenses.get('9990');
  const operating = [...expenses.values()].filter((l) => !GIFI_COST_OF_SALES.includes(l.code) && l.code !== '9990' && l.amountPaise !== 0)
    .sort((a, b) => a.code.localeCompare(b.code));
  const totalOperating = sum(operating);
  const beforeTax = totalRevenue - costOfSales - totalOperating;
  const taxes = incomeTax?.amountPaise ?? 0;
  const schedule125: GifiLine[] = [
    ...sales, total('8089', sum(sales)), ...otherRevenue.sort((a, b) => a.code.localeCompare(b.code)), total('8299', totalRevenue),
    ...cost, total('8518', costOfSales), total('8519', sum(sales) - costOfSales),
    ...operating, total('9367', totalOperating), total('9368', costOfSales + totalOperating),
    total('9970', beforeTax), ...(incomeTax ? [incomeTax] : []), total('9999', beforeTax - taxes),
  ];
  void GIFI_REVENUE;

  const netIncome = beforeTax - taxes;
  return {
    year, period,
    schedule100, schedule125,
    // What the CRA checks when a return's GIFI is validated, and what ties the two schedules to the books.
    checks: [
      { label: 'Total assets (2599) equal total liabilities and shareholder equity (3640)', ok: totalAssets === totalLiabilities + totalEquity, left: totalAssets, right: totalLiabilities + totalEquity },
      { label: 'Total assets agree with the balance sheet', ok: totalAssets === bs.totalAssets, left: totalAssets, right: bs.totalAssets },
      { label: 'Net income (9999) agrees with the profit and loss', ok: netIncome === pl.netProfit, left: netIncome, right: pl.netProfit },
      { label: 'Total revenue (8299) less total expenses (9368) is the net income before taxes (9970)', ok: totalRevenue - (costOfSales + totalOperating) === beforeTax, left: totalRevenue - (costOfSales + totalOperating), right: beforeTax },
    ],
  };
}

/** The GIFI as a text file tax software imports: one "code,amount" line an item, whole dollars as the CRA takes them. */
export function gifiFile(s: { schedule100: GifiLine[]; schedule125: GifiLine[] }): string {
  const line = (l: GifiLine) => `"${l.code}","${Math.round(l.amountPaise / 100)}"`;
  return [...s.schedule100, ...s.schedule125].filter((l) => l.amountPaise !== 0 || l.total).map(line).join('\r\n') + '\r\n';
}

// ── Schedule 1 and the tax estimate (2026-12-03) ─────────────────────────────
//
// Schedule 1 takes the net income the GIFI reports (9999) to net income for
// tax purposes: what the books deducted and the Act does not allow is added
// back, what the Act allows and the books did not deduct is taken off. Then
// taxable income (less charitable donations, at most 75% of net income, and
// the non-capital losses brought forward) and the year's federal and
// provincial tax on it (lib/tax/canada-corporate.ts).
//
// Line numbers are the CRA's Schedule 1 (T2SCH1) lines. What the books cannot
// tell (non-deductible automobile costs, club dues, life insurance premiums,
// reserves) is entered as other additions or deductions.

export interface T2Settings {
  ccpc: boolean;
  /** The share of the $500,000 business limit claimed (associated corporations share one). */
  businessLimitSharePct: number;
  /** By tax year: non-capital losses brought forward and applied, and other additions and deductions typed in. */
  years: Record<string, { lossesAppliedPaise?: number; otherAdditionsPaise?: number; otherDeductionsPaise?: number }>;
}
const DEFAULT_T2: T2Settings = { ccpc: true, businessLimitSharePct: 100, years: {} };

export async function getT2Settings(ex: Executor, orgId: number): Promise<T2Settings> {
  const row = await ex.selectFrom('settings').select('value').where('org_id', '=', orgId).where('scope', '=', 't2').where('setting_key', '=', 'settings').executeTakeFirst();
  const v = row ? (typeof row.value === 'string' ? JSON.parse(row.value) : row.value) as Partial<T2Settings> : {};
  return { ...DEFAULT_T2, ...v, years: { ...v.years } };
}

export async function setT2Settings(trx: Trx, orgId: number, userId: number | null, s: T2Settings) {
  if (!(s.businessLimitSharePct >= 0 && s.businessLimitSharePct <= 100)) throw badRequest('The share of the business limit is 0 to 100%.');
  for (const [y, v] of Object.entries(s.years)) {
    if (!/^\d{4}$/.test(y)) throw badRequest('A tax year is four digits.');
    for (const n of [v.lossesAppliedPaise, v.otherAdditionsPaise, v.otherDeductionsPaise]) if (n != null && !(n >= 0)) throw badRequest('Amounts on Schedule 1 are not negative.');
  }
  const value = JSON.stringify(s);
  await trx.insertInto('settings').values({ org_id: orgId, scope: 't2', setting_key: 'settings', value, updated_by_user_id: userId })
    .onDuplicateKeyUpdate({ value, updated_by_user_id: userId }).execute();
  return getT2Settings(trx, orgId);
}

export interface Schedule1Line { line: string; label: string; amountPaise: Paise; source: string }

export async function schedule1(ex: Executor, orgId: number, year: number) {
  await canadianOnly(ex, orgId);
  const [gifi, cca, settings, branch] = await Promise.all([
    gifiSchedules(ex, orgId, year), ccaSchedule(ex, orgId, year), getT2Settings(ex, orgId),
    ex.selectFrom('branches').select('state_code').where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirst(),
  ]);
  const period = gifi.period;
  const line = (code: string) => gifi.schedule125.find((l) => l.code === code && !l.total);
  const total = (code: string) => gifi.schedule125.find((l) => l.code === code && l.total)?.amountPaise ?? 0;
  const accounts = gifi.schedule125.filter((l) => !l.total).flatMap((l) => l.accounts.map((a) => ({ ...a, gifi: l.code })));
  const netIncome = total('9999');

  // Meals and entertainment: half is not deductible (s.67.1), whether booked to an expense account or repaid on an employee's claim.
  const mealsBooked = line('8523')?.amountPaise ?? 0;
  const { rows: claimMeals } = await sql<{ amt: string }>`
    SELECT COALESCE(SUM(c.amount - c.gst_amount - c.qst_amount), 0) AS amt
      FROM reimbursement_claims c JOIN ca_pay_runs r ON r.id = c.ca_pay_run_id
     WHERE c.org_id = ${orgId} AND r.status IN ('posted', 'paid') AND r.pay_date BETWEEN ${period.from} AND ${period.to}
       AND (c.category LIKE '%meal%' OR c.category LIKE '%ntertain%')
  `.execute(ex);
  const meals = Math.round((mealsBooked + p(claimMeals[0]?.amt)) / 2);
  const taxInterest = accounts.filter((a) => a.code === CODE.TAX_INTEREST).reduce((t, a) => t + a.amountPaise, 0);
  const donations = accounts.filter((a) => /donat|charit/i.test(a.name)).reduce((t, a) => t + a.amountPaise, 0);
  // Gains and losses on disposals net under GIFI 8210 (positive a gain): the loss is added back, the gain taken off.
  const disposals = gifi.schedule125.find((l) => l.code === '8210' && !l.total)?.amountPaise ?? 0;
  // Taxable capital gains: what a depreciable asset sold for above its cost, half of it (Schedule 6; the inclusion rate is one half).
  const { rows: gains } = await sql<{ name: string; proceeds: string; cost: string }>`
    SELECT a.name, a.disposal_value AS proceeds, COALESCE((SELECT SUM(c.amount) FROM asset_costs c WHERE c.asset_id = a.id), 0) AS cost
      FROM fixed_assets a WHERE a.org_id = ${orgId} AND a.disposed_on BETWEEN ${period.from} AND ${period.to} AND a.disposal_kind = 'sold'
  `.execute(ex);
  const capitalGain = gains.reduce((t, g) => t + Math.max(0, p(g.proceeds) - p(g.cost)), 0);
  const typed = settings.years[String(year)] ?? {};

  const additions: Schedule1Line[] = [
    { line: '101', label: 'Provision for income taxes, current', amountPaise: line('9990')?.amountPaise ?? 0, source: 'GIFI 9990' },
    { line: '103', label: 'Interest and penalties on taxes', amountPaise: taxInterest, source: `account ${CODE.TAX_INTEREST}` },
    { line: '104', label: 'Amortization of tangible assets', amountPaise: line('8670')?.amountPaise ?? 0, source: 'GIFI 8670' },
    { line: '107', label: 'Recapture of capital cost allowance (Schedule 8)', amountPaise: cca.totals.recapturePaise, source: 'Schedule 8' },
    { line: '111', label: 'Loss on disposal of assets', amountPaise: disposals < 0 ? -disposals : 0, source: 'GIFI 8210' },
    { line: '112', label: 'Charitable donations (Schedule 2)', amountPaise: donations, source: 'accounts named for donations' },
    { line: '113', label: 'Taxable capital gains (Schedule 6)', amountPaise: Math.round(capitalGain / 2), source: 'assets sold above cost' },
    { line: '121', label: 'Non-deductible meals and entertainment (50%)', amountPaise: meals, source: 'GIFI 8523 and meal claims' },
    { line: '199', label: 'Other additions', amountPaise: typed.otherAdditionsPaise ?? 0, source: 'entered' },
  ].filter((l) => l.amountPaise !== 0 || l.line === '199');
  const deductions: Schedule1Line[] = [
    { line: '401', label: 'Gain on disposal of assets per financial statements', amountPaise: disposals > 0 ? disposals : 0, source: 'GIFI 8210' },
    { line: '403', label: 'Capital cost allowance (Schedule 8)', amountPaise: cca.totals.ccaPaise, source: 'Schedule 8' },
    { line: '404', label: 'Terminal loss (Schedule 8)', amountPaise: cca.totals.terminalLossPaise, source: 'Schedule 8' },
    { line: '499', label: 'Other deductions', amountPaise: typed.otherDeductionsPaise ?? 0, source: 'entered' },
  ].filter((l) => l.amountPaise !== 0 || l.line === '499');
  const add = additions.reduce((t, l) => t + l.amountPaise, 0);
  const ded = deductions.reduce((t, l) => t + l.amountPaise, 0);
  const forTax = netIncome + add - ded;
  // Taxable income (T2 lines 311 and 331): donations up to 75% of net income, then losses brought forward.
  const donationDeduction = Math.min(donations, Math.max(0, Math.round(forTax * 0.75)));
  const losses = Math.min(typed.lossesAppliedPaise ?? 0, Math.max(0, forTax - donationDeduction));
  const taxable = Math.max(0, forTax - donationDeduction - losses);
  const province = branch?.state_code ?? 'ON';
  const estimate = estimateTax({ taxableIncomeCents: taxable, province, period, ccpc: settings.ccpc, businessLimitSharePct: settings.businessLimitSharePct });
  return {
    year, period, province, settings,
    netIncomePaise: netIncome, additions, totalAdditionsPaise: add, deductions, totalDeductionsPaise: ded,
    netIncomeForTaxPaise: forTax,
    taxable: { donationsPaise: donationDeduction, lossesPaise: losses, taxableIncomePaise: taxable, lossThisYearPaise: forTax < 0 ? -forTax : 0 },
    estimate,
    booked: { incomeTaxPaise: line('9990')?.amountPaise ?? 0 },
    notes: [
      'Schedule 1 here covers what the books can tell. Non-deductible automobile costs, club dues, life insurance premiums and reserves go in other additions or deductions.',
      ...(gains.length && capitalGain ? [`${gains.filter((g) => p(g.proceeds) > p(g.cost)).map((g) => g.name).join(', ')} sold above cost: the excess is a capital gain, half of it taxable.`] : []),
      ...(forTax < 0 ? ['A loss for tax: a non-capital loss to carry back up to three years or forward up to twenty (Schedule 4).'] : []),
    ],
  };
}
