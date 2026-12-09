import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// What a Canadian company owes the CRA and Revenu Québec, and by when: the
// Canadian counterpart of the compliance calendar (compliance-calendar.ts),
// worked out from what the company is: its GST/HST filing frequency, its QST
// registration, whether it runs payroll, pays contractors it reports on a
// T5018, holds back Part XIII tax, and is a corporation.
//
//   GST/HST return and payment  one month after a monthly or quarterly period,
//                               three months after an annual one (ETA s.238, s.245)
//   QST return and payment      the same days, to Revenu Québec, when registered
//   Source deductions           a regular remitter's by the 15th of the month
//                               after the pay day (ITR 108(1))
//   T4 and RL-1 slips           the last day of February after the calendar year
//   NR4 return                  31 March after the calendar year
//   T5018 return                six months after the period it covers
//   T2 return                   six months after the fiscal year end; the
//                               balance of tax two months after it (three for a
//                               CCPC that claims the small business deduction)
//
// Remittances mark themselves done from what Payroll records (ca_remittances).
// Returns are filed with the CRA outside Rekonza, which does not hear back:
// whoever files one marks it filed (ca_deadline_filings, migration 175), and
// one past its day and not marked is listed as not marked filed, never called
// overdue on a guess.
// ─────────────────────────────────────────────────────────────────────────────

import { sql } from 'kysely';
import type { Executor } from '../db';
import { caReturnDueDate } from '../../tax/canada';
import { t5018DueDate } from '../../tax/canada-t2';
import { caPeriods } from '../reports/canada-sales-tax';
import { remittancesDue } from '../payroll/canada-payroll';
import { taxProfile } from '../services/tax-profile';

export interface CaDeadline {
  key: string;
  title: string;
  periodLabel: string;
  dueDate: string;
  /** unmarked: a return past its day that nobody has marked filed (Rekonza cannot know it is late). */
  status: 'done' | 'overdue' | 'unmarked' | 'due_soon' | 'upcoming';
  daysLeft: number;
  /** Whether Rekonza sees it done for itself (a remittance recorded), or it is marked filed by hand (a return filed with the CRA). */
  tracked: boolean;
  done: { on: string; reference: string | null } | null;
  amountPaise?: number;
  note?: string;
  href: string;
  area: 'sales_tax' | 'payroll' | 'slips' | 'income_tax';
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
/** The last day of the month `months` after the month a date falls in. */
const monthEndAfter = (date: string, months: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  return iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months + 1, 0)));
};
const monthName = (period: string) =>
  new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)) - 1, 1)).toLocaleString('en-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** The last day of the fiscal year that ends in a calendar year. */
export function fiscalYearEnd(endingIn: number, startMonth: number): string {
  return startMonth === 1 ? `${endingIn}-12-31` : iso(new Date(Date.UTC(endingIn, startMonth - 1, 0)));
}

export async function caDeadlines(
  ex: Executor,
  orgId: number,
  o: { from: string; to: string; today: string; payroll: boolean },
): Promise<CaDeadline[]> {
  const [profile, org, marked] = await Promise.all([
    taxProfile(ex, orgId),
    ex.selectFrom('organizations').select(['fiscal_year_start_month', 'constitution', 'ca_t5018_period']).where('id', '=', orgId).executeTakeFirst(),
    ex.selectFrom('ca_deadline_filings').select(['deadline_key', 'filed_on', 'confirmation']).where('org_id', '=', orgId).execute(),
  ]);
  const filings = new Map(marked.map((f) => [f.deadline_key, { on: String(f.filed_on).slice(0, 10), reference: f.confirmation }]));
  const fyMonth = Number(org?.fiscal_year_start_month ?? 1) || 1;
  const first = Number(o.from.slice(0, 4)) - 1;
  const last = Number(o.to.slice(0, 4));
  const years: number[] = [];
  for (let y = first; y <= last; y++) years.push(y);

  const daysLeft = (due: string) => Math.round((Date.parse(due) - Date.parse(o.today)) / 86_400_000);
  const inWindow = (due: string) => due >= o.from && due <= o.to;
  const out: CaDeadline[] = [];
  const push = (r: Omit<CaDeadline, 'status' | 'daysLeft'>) => {
    // A return filed outside Rekonza is done once someone marks it filed.
    const done = r.done ?? (r.tracked ? null : filings.get(r.key) ?? null);
    const left = daysLeft(r.dueDate);
    const status = done ? 'done' : left < 0 ? (r.tracked ? 'overdue' : 'unmarked') : left <= 7 ? 'due_soon' : 'upcoming';
    out.push({ ...r, done, status, daysLeft: left });
  };

  // ── Sales tax ──
  if (profile.gstRegistered) {
    for (const y of years) {
      for (const p of caPeriods(y, profile.filingFrequency)) {
        const due = caReturnDueDate(p.to, profile.filingFrequency);
        if (!inWindow(due)) continue;
        push({ key: `gsthst:${p.from}`, title: 'GST/HST return and payment', periodLabel: p.label, dueDate: due, tracked: false, done: null, href: '/sales-tax', area: 'sales_tax',
          note: profile.filingFrequency === 'annual' ? 'Annual filers whose net tax was $3,000 or more last year also pay quarterly instalments.' : undefined });
        if (profile.provincialRegistrations.QC) {
          push({ key: `qst:${p.from}`, title: 'QST return and payment (Revenu Québec)', periodLabel: p.label, dueDate: due, tracked: false, done: null, href: '/sales-tax?tab=qst', area: 'sales_tax' });
        }
      }
    }
  }

  // ── Payroll ──
  if (o.payroll) {
    for (const y of years) {
      for (const d of await remittancesDue(ex, orgId, y)) {
        if (d.totalPaise <= 0) continue;
        const lateAndUnpaid = !d.paid && d.dueDate < o.today;
        if (!inWindow(d.dueDate) && !lateAndUnpaid) continue;
        push({
          key: `remit:${d.authority}:${d.period}`,
          title: d.authority === 'CRA' ? 'Source deductions to the CRA (CPP, EI, income tax)' : 'Source deductions to Revenu Québec (QPP, QPIP, Quebec tax)',
          periodLabel: `${monthName(d.period)} pay days`,
          dueDate: d.dueDate, tracked: true,
          done: d.paid ? { on: d.paid.paidOn, reference: d.paid.reference } : null,
          amountPaise: d.totalPaise, href: '/payroll/canada?tab=remittances', area: 'payroll',
        });
      }
    }
    for (const y of years) {
      const due = iso(new Date(Date.UTC(y + 1, 2, 0)));
      if (!inWindow(due)) continue;
      const { rows } = await sql<{ n: number; qc: number | null }>`
        SELECT COUNT(*) AS n, MAX(l.province = 'QC') AS qc
          FROM ca_pay_lines l JOIN ca_pay_runs r ON r.id = l.run_id
         WHERE l.org_id = ${orgId} AND r.status IN ('posted', 'paid') AND r.pay_date BETWEEN ${`${y}-01-01`} AND ${`${y}-12-31`}
      `.execute(ex);
      if (!Number(rows[0]?.n)) continue;
      push({ key: `t4:${y}`, title: 'T4 slips and T4 Summary', periodLabel: String(y), dueDate: due, tracked: false, done: null, href: '/payroll/canada?tab=t4', area: 'slips' });
      if (Number(rows[0]?.qc)) push({ key: `rl1:${y}`, title: 'RL-1 slips and RLZ-1.S summary (Revenu Québec)', periodLabel: String(y), dueDate: due, tracked: false, done: null, href: '/payroll/canada?tab=rl1', area: 'slips' });
    }
  }

  // ── Slips for others: non-residents and contractors ──
  for (const y of years) {
    const due = `${y + 1}-03-31`;
    if (!inWindow(due)) continue;
    const { rows } = await sql<{ n: number }>`
      SELECT (SELECT COUNT(*) FROM bills WHERE org_id = ${orgId} AND status NOT IN ('draft', 'void') AND tds_section LIKE 'NR4-%' AND bill_date BETWEEN ${`${y}-01-01`} AND ${`${y}-12-31`})
           + (SELECT COUNT(*) FROM expenses WHERE org_id = ${orgId} AND status <> 'void' AND tds_section LIKE 'NR4-%' AND expense_date BETWEEN ${`${y}-01-01`} AND ${`${y}-12-31`}) AS n
    `.execute(ex);
    if (Number(rows[0]?.n)) push({ key: `nr4:${y}`, title: 'NR4 return (Part XIII tax)', periodLabel: String(y), dueDate: due, tracked: false, done: null, href: '/tax-returns?tab=nr4', area: 'slips' });
  }
  const contractors = await ex.selectFrom('contacts').select((eb) => eb.fn.countAll<number>().as('n'))
    .where('org_id', '=', orgId).where('ca_t5018', '=', 1).where('is_archived', '=', 0).executeTakeFirst();
  if (Number(contractors?.n)) {
    for (const y of years) {
      const end = org?.ca_t5018_period === 'fiscal' ? fiscalYearEnd(y, fyMonth) : `${y}-12-31`;
      const due = t5018DueDate(end);
      if (inWindow(due)) push({ key: `t5018:${y}`, title: 'T5018 return (contract payments)', periodLabel: org?.ca_t5018_period === 'fiscal' ? `Year ending ${end}` : String(y), dueDate: due, tracked: false, done: null, href: '/tax-returns', area: 'slips' });
    }
  }

  // ── Corporation income tax ──
  if (!/sole|partnership/i.test(org?.constitution ?? '')) {
    for (const y of years) {
      const end = fiscalYearEnd(y, fyMonth);
      const balance = monthEndAfter(end, 2);
      if (inWindow(balance)) push({ key: `t2bal:${y}`, title: 'Balance of corporation income tax', periodLabel: `Year ending ${end}`, dueDate: balance, tracked: false, done: null, href: '/tax-returns?tab=schedule1', area: 'income_tax',
        note: 'Three months after the year end for a CCPC that claims the small business deduction.' });
      const t2 = monthEndAfter(end, 6);
      if (inWindow(t2)) push({ key: `t2:${y}`, title: 'T2 corporation income tax return', periodLabel: `Year ending ${end}`, dueDate: t2, tracked: false, done: null, href: '/tax-returns?tab=gifi', area: 'income_tax' });
    }
  }

  return out.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.title.localeCompare(b.title));
}
