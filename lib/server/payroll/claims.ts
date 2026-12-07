import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Reimbursement claims: an employee's expenses, with the bills attached,
// approved by someone with payroll approval and repaid with the next salary.
// A repaid expense is not salary, so it is not taxed and goes to Staff
// Reimbursements, not Salaries. Once the payroll that repays it is posted, a
// claim can no longer be changed.
//
// In a Canadian company (migration 148) a claim is repaid with the next
// Canadian pay run instead, and carries the GST or HST (and QST) shown on its
// receipts, in the province the expense was incurred in: claimed back as input
// tax credits, half of it on meals and entertainment (Excise Tax Act s.67.1).
// ─────────────────────────────────────────────────────────────────────────────

import { sql } from 'kysely';
import type { Executor, Trx } from '../db';
import type { Paise } from '../../types';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { badRequest, conflict, notFound } from '../http';
import { caRatesOn, isProvince } from '../../tax/canada';
import { craMileage } from '../../payroll/canada-mileage';

const p = toPaiseFromSql;

export const CLAIM_CATEGORIES = ['Travel', 'Local conveyance', 'Meals', 'Fuel', 'Phone and internet', 'Medical', 'Other'] as const;
/** A Canadian company's categories: meals and entertainment apart, for the 50% rule. */
export const CA_CLAIM_CATEGORIES = ['Travel', 'Mileage and parking', 'Meals and entertainment', 'Fuel', 'Phone and internet', 'Office supplies', 'Training', 'Other'] as const;

/** Meals and entertainment: only half the GST/HST and QST on them is claimed back (ETA s.67.1). */
export const isMeals = (category: string) => /meal|entertain/i.test(category);

export interface ClaimInput {
  employeeId: number; claimDate: string; category: string; description?: string | null; amountPaise: Paise;
  /** Canada: the province it was spent in, and the GST/HST and QST on the receipts. */
  province?: string | null; gstPaise?: Paise; qstPaise?: Paise;
  /**
   * A journey in the employee's own car (migration 166): the distance, and the
   * rate a kilometre in dollars (0.73) when the company pays other than the
   * CRA's; the amount is then distance times rate, with no tax inside it.
   */
  distanceKm?: number | null; ratePerKm?: number | null;
}

/** A claim by the kilometre: the amount from the distance and the rate, the CRA's for the year unless one is given. */
export async function mileageFor(ex: Executor, orgId: number, input: ClaimInput): Promise<{ km: number; rate: number; amountPaise: Paise } | null> {
  if (input.distanceKm == null) return null;
  if (!(input.distanceKm > 0)) throw badRequest('The distance is above nil.');
  if (input.ratePerKm != null && !(input.ratePerKm > 0)) throw badRequest('The rate a kilometre is above nil.');
  const org = await ex.selectFrom('organizations').select('country').where('id', '=', orgId).executeTakeFirst();
  if (input.ratePerKm != null) {
    const rate = Math.round(input.ratePerKm * 10000) / 10000;
    return { km: input.distanceKm, rate, amountPaise: Math.round(input.distanceKm * rate * 100) };
  }
  if (org?.country !== 'CA') throw badRequest('Give the rate a kilometre the company pays.');
  // The employee's kilometres so far this year decide which CRA rate the next ones get.
  const year = Number(input.claimDate.slice(0, 4));
  const { rows } = await sql<{ km: string | null }>`
    SELECT SUM(distance_km) AS km FROM reimbursement_claims
     WHERE org_id = ${orgId} AND employee_id = ${input.employeeId} AND status <> 'rejected' AND YEAR(claim_date) = ${year} AND claim_date <= ${input.claimDate}`.execute(ex);
  const before = Number(rows[0]?.km ?? 0);
  const m = craMileage(input.distanceKm, year, input.province, before);
  return { km: input.distanceKm, rate: m.rateCents / 100, amountPaise: m.amountCents };
}

/** A Canadian claim's tax: the province must be given, and the tax on the receipts must fit inside the amount and the province's rates. */
export async function claimTax(ex: Executor, orgId: number, input: ClaimInput): Promise<{ province: string | null; gst: Paise; qst: Paise }> {
  const org = await ex.selectFrom('organizations').select('country').where('id', '=', orgId).executeTakeFirst();
  if (org?.country !== 'CA') return { province: null, gst: 0, qst: 0 };
  const province = (input.province ?? '').toUpperCase();
  if (!isProvince(province)) throw badRequest('Say which province the expense was incurred in: it decides the GST or HST on it.');
  const gst = input.gstPaise ?? 0, qst = input.qstPaise ?? 0;
  if (gst < 0 || qst < 0) throw badRequest('The tax on a receipt cannot be negative.');
  if (qst && province !== 'QC') throw badRequest('QST is charged only in Quebec.');
  if (gst + qst >= input.amountPaise) throw badRequest('The GST/HST and QST are part of the amount claimed, so they must be less than it.');
  // What the receipt can carry at most: the province's GST or HST on the amount before tax.
  const r = caRatesOn(province, input.claimDate);
  const most = Math.ceil((input.amountPaise * (r.kind === 'hst' ? r.hst : r.gst)) / (100 + r.gst + r.hst + r.pst));
  if (gst > most + 1) throw badRequest(`${r.kind === 'hst' ? 'HST' : 'GST'} of at most ${(most / 100).toFixed(2)} can be inside ${(input.amountPaise / 100).toFixed(2)} spent in ${province}. Check the receipt.`);
  return { province, gst, qst };
}

export async function saveClaim(trx: Trx, orgId: number, userId: number | null, input: ClaimInput): Promise<number> {
  const e = await trx.selectFrom('employees').select('id').where('id', '=', input.employeeId).where('org_id', '=', orgId).executeTakeFirst();
  if (!e) throw notFound('That employee was not found.');
  if (!input.category.trim()) throw badRequest('Say what the expense was for.');
  // By the kilometre: the amount is worked out, and no tax is inside it.
  const mileage = await mileageFor(trx, orgId, input);
  if (mileage) input = { ...input, amountPaise: mileage.amountPaise, gstPaise: 0, qstPaise: 0 };
  if (!(input.amountPaise > 0)) throw badRequest('Give the amount claimed.');
  const tax = await claimTax(trx, orgId, input);
  return Number((await trx.insertInto('reimbursement_claims').values({
    org_id: orgId, employee_id: e.id, claim_date: input.claimDate, category: input.category.trim().slice(0, 60),
    description: input.description?.trim() || null, amount: toSqlFromPaise(input.amountPaise), created_by_user_id: userId,
    province: tax.province, gst_amount: toSqlFromPaise(tax.gst), qst_amount: toSqlFromPaise(tax.qst),
    distance_km: mileage ? String(mileage.km) : null, rate_per_km: mileage ? mileage.rate.toFixed(4) : null,
  }).executeTakeFirstOrThrow()).insertId);
}

/** Approve or reject a claim; one already repaid by a posted payroll stays as it is. */
export async function reviewClaim(trx: Trx, orgId: number, userId: number | null, id: number, o: { approve: boolean; note?: string | null }) {
  const c = await trx.selectFrom('reimbursement_claims as c').leftJoin('payroll_runs as r', 'r.id', 'c.paid_in_run_id')
    .leftJoin('ca_pay_runs as k', 'k.id', 'c.ca_pay_run_id')
    .select(['c.id', 'c.status', 'r.status as run_status', 'r.month', 'k.status as ca_status', 'k.pay_date as ca_pay_date'])
    .where('c.id', '=', id).where('c.org_id', '=', orgId).executeTakeFirst();
  if (!c) throw notFound('That claim was not found.');
  if (c.run_status && c.run_status !== 'draft') throw conflict(`It was repaid with the ${c.month} payroll, which is ${c.run_status}.`);
  if (c.ca_status && c.ca_status !== 'draft') throw conflict(`It was repaid with the pay run of ${String(c.ca_pay_date).slice(0, 10)}, which is ${c.ca_status}.`);
  if (!o.approve && !o.note?.trim()) throw badRequest('Say why it is rejected.');
  await trx.updateTable('reimbursement_claims').set({
    status: o.approve ? 'approved' : 'rejected', review_note: o.note?.trim() || null, reviewed_by_user_id: userId,
    // Rejected, it leaves the draft payroll it was on; the next recompute drops it.
    ...(o.approve ? {} : { paid_in_run_id: null, ca_pay_run_id: null }),
  }).where('id', '=', id).execute();
}

/**
 * Put a month's approved claims on its payroll: those dated by the month's
 * end and not repaid by another. Returns each employee's total.
 */
export async function claimsForRun(trx: Trx, orgId: number, runId: number, monthEnd: string): Promise<Map<number, Paise>> {
  await trx.updateTable('reimbursement_claims').set({ paid_in_run_id: null })
    .where('org_id', '=', orgId).where('paid_in_run_id', '=', runId).execute();
  const due = await trx.selectFrom('reimbursement_claims').select(['id', 'employee_id', 'amount'])
    .where('org_id', '=', orgId).where('status', '=', 'approved').where('paid_in_run_id', 'is', null)
    .where('claim_date', '<=', monthEnd).execute();
  if (due.length) {
    await trx.updateTable('reimbursement_claims').set({ paid_in_run_id: runId }).where('id', 'in', due.map((c) => c.id)).execute();
  }
  const by = new Map<number, Paise>();
  for (const c of due) by.set(c.employee_id, (by.get(c.employee_id) ?? 0) + p(c.amount));
  return by;
}

/**
 * Put approved claims on a Canadian pay run: those of the run's employees
 * dated by the pay day and not repaid by another run. Returns each employee's
 * total. Called as the run is worked out, so it always says what it repays.
 */
export async function claimsForCaRun(trx: Trx, orgId: number, runId: number, payDate: string, employeeIds: number[]): Promise<Map<number, Paise>> {
  await trx.updateTable('reimbursement_claims').set({ ca_pay_run_id: null }).where('org_id', '=', orgId).where('ca_pay_run_id', '=', runId).execute();
  const by = new Map<number, Paise>();
  if (!employeeIds.length) return by;
  const due = await trx.selectFrom('reimbursement_claims').select(['id', 'employee_id', 'amount'])
    .where('org_id', '=', orgId).where('status', '=', 'approved').where('ca_pay_run_id', 'is', null).where('paid_in_run_id', 'is', null)
    .where('claim_date', '<=', payDate).where('employee_id', 'in', employeeIds).execute();
  if (due.length) await trx.updateTable('reimbursement_claims').set({ ca_pay_run_id: runId }).where('id', 'in', due.map((c) => c.id)).execute();
  for (const c of due) by.set(c.employee_id, (by.get(c.employee_id) ?? 0) + p(c.amount));
  return by;
}

/**
 * The claims a Canadian pay run repays, split for its posting: the expense,
 * and the GST, HST and QST claimed back (half on meals; QST only when the
 * company is registered for it; nothing when it is not registered at all).
 */
export async function caRunClaimsSplit(ex: Executor, orgId: number, runId: number, o: { gstRegistered: boolean; qstRegistered: boolean; payDate: string }) {
  const rows = await ex.selectFrom('reimbursement_claims').select(['amount', 'gst_amount', 'qst_amount', 'province', 'category'])
    .where('org_id', '=', orgId).where('ca_pay_run_id', '=', runId).execute();
  let total = 0, gst = 0, hst = 0, qst = 0;
  for (const r of rows) {
    total += p(r.amount);
    const share = isMeals(r.category) ? 0.5 : 1;
    const tax = o.gstRegistered ? Math.round(p(r.gst_amount) * share) : 0;
    if (r.province && caRatesOn(r.province, o.payDate).kind === 'hst') hst += tax; else gst += tax;
    if (o.gstRegistered && o.qstRegistered) qst += Math.round(p(r.qst_amount) * share);
  }
  return { total, gst, hst, qst, expense: total - gst - hst - qst };
}

export async function listClaims(ex: Executor, orgId: number) {
  const rows = await ex.selectFrom('reimbursement_claims as c').innerJoin('employees as e', 'e.id', 'c.employee_id')
    .leftJoin('payroll_runs as r', 'r.id', 'c.paid_in_run_id')
    .leftJoin('ca_pay_runs as k', 'k.id', 'c.ca_pay_run_id')
    .select(['c.id', 'c.employee_id', 'e.code', 'e.name', 'c.claim_date', 'c.category', 'c.description', 'c.amount',
      'c.status', 'c.review_note', 'c.paid_in_run_id', 'r.month', 'r.status as run_status',
      'c.province', 'c.gst_amount', 'c.qst_amount', 'c.ca_pay_run_id', 'k.pay_date as ca_pay_date', 'k.status as ca_status', 'c.distance_km', 'c.rate_per_km'])
    .where('c.org_id', '=', orgId).orderBy('c.claim_date', 'desc').orderBy('c.id', 'desc').limit(500).execute();
  return rows.map((r) => ({
    id: String(r.id), employeeId: String(r.employee_id), code: r.code, name: r.name, claimDate: String(r.claim_date).slice(0, 10),
    category: r.category, description: r.description, amountPaise: p(r.amount), status: r.status, reviewNote: r.review_note,
    runId: r.paid_in_run_id ? String(r.paid_in_run_id) : null, runMonth: r.month ?? null, runStatus: r.run_status ?? null,
    // Canada (migration 148): the province and the tax on the receipts, and the pay run that repays it.
    province: r.province, gstPaise: p(r.gst_amount), qstPaise: p(r.qst_amount),
    caRun: r.ca_pay_run_id ? { id: String(r.ca_pay_run_id), payDate: String(r.ca_pay_date).slice(0, 10), status: String(r.ca_status) } : null,
    // By the kilometre (migration 166).
    distanceKm: r.distance_km == null ? null : Number(r.distance_km), ratePerKm: r.rate_per_km == null ? null : Number(r.rate_per_km),
  }));
}

// ── Self-service (2026-12-07) ────────────────────────────────────────────────
//
// An employee who signs in with the email on their employee record submits
// and follows their own claims (My Expense Claims), and attaches the receipts,
// without payroll rights. They see only their own; approving and repaying stay
// with payroll. A claim waiting for approval can be withdrawn by them; once
// decided, it is payroll's.

/** The employee a sign-in is, by the email on the employee record; none when nobody (still employed) has it. */
export async function employeeForUser(ex: Executor, orgId: number, email: string, today = new Date().toISOString().slice(0, 10)) {
  const e = email.trim().toLowerCase();
  if (!e) return null;
  const rows = await ex.selectFrom('employees').select(['id', 'code', 'name', 'email', 'date_of_leaving'])
    .where('org_id', '=', orgId).where('email', 'is not', null).execute();
  const me = rows.filter((r) => (r.email ?? '').trim().toLowerCase() === e && (!r.date_of_leaving || String(r.date_of_leaving).slice(0, 10) >= today));
  // Two employees with one email is not a link anyone can rely on.
  return me.length === 1 ? { id: me[0].id, code: me[0].code, name: me[0].name } : null;
}

/** Whether a claim is the signed-in employee's own, and whether it can still be changed (not repaid). */
export async function ownClaim(ex: Executor, orgId: number, email: string, claimId: number): Promise<{ own: boolean; open: boolean; status: string | null }> {
  const me = await employeeForUser(ex, orgId, email);
  if (!me) return { own: false, open: false, status: null };
  const c = await ex.selectFrom('reimbursement_claims').select(['employee_id', 'status', 'paid_in_run_id', 'ca_pay_run_id']).where('id', '=', claimId).where('org_id', '=', orgId).executeTakeFirst();
  if (!c || c.employee_id !== me.id) return { own: false, open: false, status: null };
  return { own: true, open: !c.paid_in_run_id && !c.ca_pay_run_id, status: c.status };
}

/** Withdraw one's own claim while it waits for approval. */
export async function withdrawOwnClaim(trx: Trx, orgId: number, email: string, claimId: number) {
  const o = await ownClaim(trx, orgId, email, claimId);
  if (!o.own) throw notFound('That claim was not found.');
  if (o.status !== 'submitted') throw conflict('A claim already decided is kept; ask payroll if it needs changing.');
  const c = await trx.selectFrom('reimbursement_claims').select(['category', 'amount']).where('id', '=', claimId).executeTakeFirstOrThrow();
  await trx.deleteFrom('reimbursement_claims').where('id', '=', claimId).where('org_id', '=', orgId).execute();
  return { category: c.category, amountPaise: p(c.amount) };
}
