import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// FINTRAC: large cash transaction reports (migration 147).
//
// A reporting entity under the Proceeds of Crime (Money Laundering) and
// Terrorist Financing Act (a dealer in precious metals and stones, a real
// estate business, a money services business, an accountant acting for a
// client in a financial transaction, and others) reports to FINTRAC every
// receipt of $10,000 or more in cash, and several receipts from or for the
// same person within 24 consecutive hours that add up to $10,000 or more, in a
// large cash transaction report (LCTR) within 15 calendar days. The report and
// the records behind it are kept at least five years.
//
// The register is worked out from the books: payments received in cash (the
// payment's mode is cash, or it went into a cash account), added up per payer
// per day. The day is the 24-hour window: a payment here carries its date and
// no time, so the window is the calendar day, the same for every receipt, as
// FINTRAC lets an entity choose a fixed 24-hour period and keep to it. What is
// kept here is the report made for each day: when, FINTRAC's reference, who.
//
// Cash that comes in just under the threshold, again and again, is what
// structuring looks like. Those receipts are pointed out as something to
// consider for a suspicious transaction report (STR), which has no threshold
// and is sent as soon as practicable. Only a person can decide that it is
// suspicious; the screen says so.
//
// Whether a business is a reporting entity is the business's own setting: the
// register is shown either way, for information when it is not.
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor, Trx } from '../db';
import type { Paise } from '../../types';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { badRequest, conflict, notFound } from '../http';
import { seal } from '../crypto/fields';

/** $10,000, in cents. */
export const LCTR_THRESHOLD: Paise = 10_000_00;
/** Days from the transaction the report is due in. */
export const LCTR_DAYS = 15;
/** Years the report and its records are kept. */
export const FINTRAC_KEEP_YEARS = 5;
/** Receipts at or above this share of the threshold, but under it, are "just under". */
export const NEAR_THRESHOLD: Paise = 8_000_00;
/** The days over which repeated just-under receipts are looked for. */
export const STRUCTURING_DAYS = 7;

export const SECTORS = {
  none: 'Not a reporting entity',
  dealer: 'Dealer in precious metals and stones',
  real_estate: 'Real estate broker, sales representative or developer',
  msb: 'Money services business',
  accountant: 'Accountant or accounting firm (acting for a client in a financial transaction)',
  other: 'Another reporting entity sector',
} as const;
export type Sector = keyof typeof SECTORS;

export interface FintracSettings { sector: Sector; reportingEntity: boolean }

const ymd = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10);
const addDays = (day: string, n: number) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const parsed = (v: unknown) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return v; } };

export async function getFintracSettings(ex: Executor, orgId: number): Promise<FintracSettings> {
  const row = await ex.selectFrom('settings').select('value').where('org_id', '=', orgId).where('scope', '=', 'fintrac').where('setting_key', '=', 'sector').executeTakeFirst();
  const v = row ? parsed(row.value) : 'none';
  const sector = (typeof v === 'string' && v in SECTORS ? v : 'none') as Sector;
  return { sector, reportingEntity: sector !== 'none' };
}

export async function setFintracSettings(trx: Trx, orgId: number, userId: number | null, sector: Sector) {
  if (!(sector in SECTORS)) throw badRequest('Choose a sector from the list.');
  await trx.insertInto('settings').values({ org_id: orgId, scope: 'fintrac', setting_key: 'sector', value: JSON.stringify(sector), updated_by_user_id: userId })
    .onDuplicateKeyUpdate({ value: JSON.stringify(sector), updated_by_user_id: userId }).execute();
  return getFintracSettings(trx, orgId);
}

export interface CashReceipt { id: string; number: string; date: string; contactId: string; contact: string; amountPaise: Paise }

/** Payments received in cash between two dates: mode cash, or into a cash account. */
export async function cashReceipts(ex: Executor, orgId: number, from: string, to: string): Promise<CashReceipt[]> {
  const rows = await ex.selectFrom('payments as p')
    .innerJoin('bank_accounts as a', 'a.id', 'p.bank_account_id')
    .innerJoin('contacts as c', 'c.id', 'p.contact_id')
    .select(['p.id', 'p.number', 'p.payment_date', 'p.contact_id', 'c.display_name', 'p.amount'])
    .where('p.org_id', '=', orgId).where('p.kind', '=', 'received').where('p.status', '<>', 'void')
    .where('p.payment_date', '>=', from).where('p.payment_date', '<=', to)
    .where((eb) => eb.or([eb('p.mode', '=', 'cash'), eb('a.kind', '=', 'cash')]))
    .orderBy('p.payment_date').orderBy('p.id').execute();
  return rows.map((r) => ({
    id: String(r.id), number: r.number, date: ymd(r.payment_date), contactId: String(r.contact_id), contact: r.display_name, amountPaise: toPaiseFromSql(r.amount),
  }));
}

export interface LargeCash {
  contactId: string; contact: string; date: string; amountPaise: Paise; payments: { id: string; number: string; amountPaise: Paise }[];
  /** One receipt of $10,000 or more, or several that add up to it in the day. */
  single: boolean;
  dueBy: string; overdue: boolean;
  report: { id: string; reportedOn: string; reference: string; notes: string | null; by: string | null; keepUntil: string } | null;
}

/** Receipts grouped by payer and day, kept where the day's cash reaches $10,000. Pure, for the tests. */
export function largeCashDays(receipts: CashReceipt[], today: string): Omit<LargeCash, 'report'>[] {
  const by = new Map<string, CashReceipt[]>();
  for (const r of receipts) {
    const key = `${r.contactId}|${r.date}`;
    by.set(key, [...(by.get(key) ?? []), r]);
  }
  const out: Omit<LargeCash, 'report'>[] = [];
  for (const list of by.values()) {
    const amountPaise = list.reduce((s, r) => s + r.amountPaise, 0);
    if (amountPaise < LCTR_THRESHOLD) continue;
    const dueBy = addDays(list[0].date, LCTR_DAYS);
    out.push({
      contactId: list[0].contactId, contact: list[0].contact, date: list[0].date, amountPaise,
      payments: list.map((r) => ({ id: r.id, number: r.number, amountPaise: r.amountPaise })),
      single: list.some((r) => r.amountPaise >= LCTR_THRESHOLD), dueBy, overdue: dueBy < today,
    });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date) || a.contact.localeCompare(b.contact));
}

export interface StructuringHint { contactId: string; contact: string; from: string; to: string; count: number; amountPaise: Paise; payments: string[] }

/**
 * A payer's cash receipts each just under $10,000 ($8,000 to $9,999.99), two
 * or more within seven days, on days that do not themselves reach $10,000:
 * the pattern of keeping each receipt under the reporting threshold. Pure.
 */
export function structuringHints(receipts: CashReceipt[]): StructuringHint[] {
  const dayTotal = new Map<string, Paise>();
  for (const r of receipts) dayTotal.set(`${r.contactId}|${r.date}`, (dayTotal.get(`${r.contactId}|${r.date}`) ?? 0) + r.amountPaise);
  const near = receipts.filter((r) => r.amountPaise >= NEAR_THRESHOLD && r.amountPaise < LCTR_THRESHOLD && (dayTotal.get(`${r.contactId}|${r.date}`) ?? 0) < LCTR_THRESHOLD);
  const byContact = new Map<string, CashReceipt[]>();
  for (const r of near) byContact.set(r.contactId, [...(byContact.get(r.contactId) ?? []), r]);
  const out: StructuringHint[] = [];
  for (const list of byContact.values()) {
    list.sort((a, b) => a.date.localeCompare(b.date));
    let i = 0;
    while (i < list.length) {
      let j = i;
      while (j + 1 < list.length && list[j + 1].date <= addDays(list[i].date, STRUCTURING_DAYS - 1)) j += 1;
      if (j > i) {
        const run = list.slice(i, j + 1);
        out.push({
          contactId: run[0].contactId, contact: run[0].contact, from: run[0].date, to: run.at(-1)!.date, count: run.length,
          amountPaise: run.reduce((s, r) => s + r.amountPaise, 0), payments: run.map((r) => r.number),
        });
        i = j + 1;
      } else i += 1;
    }
  }
  return out.sort((a, b) => b.to.localeCompare(a.to));
}

/** The register for a period, each day with the report made for it. */
export async function largeCashRegister(ex: Executor, orgId: number, opts: { from: string; to: string; today?: string }) {
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const receipts = await cashReceipts(ex, orgId, opts.from, opts.to);
  const days = largeCashDays(receipts, today);
  const reports = await ex.selectFrom('fintrac_reports as r').leftJoin('users as u', 'u.id', 'r.created_by_user_id')
    .select(['r.id', 'r.contact_id', 'r.txn_date', 'r.reported_on', 'r.reference', 'r.notes', 'u.name as by'])
    .where('r.org_id', '=', orgId).where('r.txn_date', '>=', opts.from).where('r.txn_date', '<=', opts.to).execute();
  const reportOf = new Map(reports.map((r) => [`${r.contact_id}|${ymd(r.txn_date)}`, r]));
  const rows: LargeCash[] = days.map((d) => {
    const r = reportOf.get(`${d.contactId}|${d.date}`);
    const reportedOn = r ? ymd(r.reported_on) : '';
    return {
      ...d, overdue: !r && d.overdue,
      report: r ? { id: String(r.id), reportedOn, reference: r.reference, notes: r.notes, by: r.by, keepUntil: `${Number(reportedOn.slice(0, 4)) + FINTRAC_KEEP_YEARS}${reportedOn.slice(4)}` } : null,
    };
  });
  return {
    threshold: LCTR_THRESHOLD, days: LCTR_DAYS, keepYears: FINTRAC_KEEP_YEARS,
    rows, hints: structuringHints(receipts),
    summary: {
      cashReceipts: receipts.length, cashPaise: receipts.reduce((s, r) => s + r.amountPaise, 0),
      toReport: rows.filter((r) => !r.report).length, overdue: rows.filter((r) => r.overdue).length, reported: rows.filter((r) => r.report).length,
    },
  };
}

/** A report made to FINTRAC for a payer's day: its reference, kept five years. */
export async function recordReport(trx: Trx, orgId: number, userId: number | null, input: { contactId: number; date: string; reportedOn: string; reference: string; notes?: string | null }) {
  if (!input.reference.trim()) throw badRequest('Give the reference FINTRAC gave the report (from FWR or the batch acknowledgement).');
  if (input.reportedOn < input.date) throw badRequest('A report is made on or after the day of the cash.');
  const receipts = (await cashReceipts(trx, orgId, input.date, input.date)).filter((r) => r.contactId === String(input.contactId));
  const total = receipts.reduce((s, r) => s + r.amountPaise, 0);
  if (total < LCTR_THRESHOLD) throw badRequest(`The cash received from them that day is not $10,000 or more, so there is nothing to report as a large cash transaction.`);
  const existing = await trx.selectFrom('fintrac_reports').select('id').where('org_id', '=', orgId).where('contact_id', '=', input.contactId).where('txn_date', '=', input.date).executeTakeFirst();
  if (existing) throw conflict('A report is already recorded for that day.');
  const id = Number((await trx.insertInto('fintrac_reports').values({
    org_id: orgId, contact_id: input.contactId, txn_date: input.date, amount: toSqlFromPaise(total), payment_ids: JSON.stringify(receipts.map((r) => Number(r.id))),
    reported_on: input.reportedOn, reference: input.reference.trim().slice(0, 60), notes: input.notes?.trim().slice(0, 500) || null, created_by_user_id: userId,
  }).executeTakeFirstOrThrow()).insertId);
  return { id, amountPaise: total, late: input.reportedOn > addDays(input.date, LCTR_DAYS) };
}

/** A reference typed wrong is put right; the record itself stays. */
export async function correctReport(trx: Trx, orgId: number, id: number, input: { reportedOn: string; reference: string; notes?: string | null }) {
  if (!input.reference.trim()) throw badRequest('Give the reference FINTRAC gave the report.');
  const r = await trx.selectFrom('fintrac_reports').select(['txn_date']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!r) throw notFound('That report was not found.');
  if (input.reportedOn < ymd(r.txn_date)) throw badRequest('A report is made on or after the day of the cash.');
  await trx.updateTable('fintrac_reports').set({ reported_on: input.reportedOn, reference: input.reference.trim().slice(0, 60), notes: input.notes?.trim().slice(0, 500) || null }).where('id', '=', id).execute();
}

/** Only a report recorded in error, the same day, is taken off: a real one is kept five years. */
export async function deleteReport(trx: Trx, orgId: number, id: number) {
  const r = await trx.selectFrom('fintrac_reports').select(['created_at', 'reference']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!r) throw notFound('That report was not found.');
  if (Date.now() - new Date(r.created_at).getTime() > 24 * 3600_000) {
    throw conflict(`A large cash transaction report and its records are kept at least ${FINTRAC_KEEP_YEARS} years. Correct the reference instead.`);
  }
  await trx.deleteFrom('fintrac_reports').where('id', '=', id).execute();
  return { reference: r.reference };
}


// ── Know your client (migration 164) ─────────────────────────────────────────
//
// Who the person receiving a large cash payment is, verified against a
// government-issued photo ID, a Canadian credit file at least three years old,
// or two reliable sources (the dual-process method); whether a third party is
// acting for them; whether they are a politically exposed person. The ID
// number is sealed at rest and only its last four characters shown.


export const KYC_METHODS = {
  government_id: 'Government-issued photo identification',
  credit_file: 'Canadian credit file (three years or older)',
  dual_process: 'Dual-process method (two reliable, independent sources)',
  affiliate: 'Relied on an affiliate or agent that verified them',
} as const;
export type KycMethod = keyof typeof KYC_METHODS;

export const ID_TYPES = {
  passport: 'Passport',
  drivers_licence: "Driver's licence",
  provincial_id: 'Provincial or territorial photo ID card',
  permanent_resident: 'Permanent resident card',
  citizenship: 'Citizenship card or certificate',
  other: 'Other government-issued photo identification',
} as const;
export type IdType = keyof typeof ID_TYPES;

export interface KycInput {
  contactId: number;
  method: KycMethod;
  idType?: IdType | null;
  idNumber?: string | null;
  issuer?: string | null;
  expiresOn?: string | null;
  verifiedOn: string;
  thirdParty?: boolean;
  thirdPartyName?: string | null;
  pep?: boolean;
  relationship?: string | null;
  notes?: string | null;
}

/** Record how a client's identity was verified. */
export async function recordKyc(trx: Trx, orgId: number, userId: number | null, input: KycInput, today = new Date().toISOString().slice(0, 10)) {
  const c = await trx.selectFrom('contacts').select(['id', 'display_name']).where('id', '=', input.contactId).where('org_id', '=', orgId).executeTakeFirst();
  if (!c) throw notFound('That customer or vendor does not exist.');
  if (!(input.method in KYC_METHODS)) throw badRequest('Say how the identity was verified.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.verifiedOn)) throw badRequest('Give the date the identity was verified.');
  if (input.verifiedOn > today) throw badRequest('A verification cannot be dated in the future.');
  const idNumber = input.idNumber?.trim() || null;
  if (input.method === 'government_id') {
    if (!input.idType || !(input.idType in ID_TYPES)) throw badRequest('Say which identification document was seen.');
    if (!idNumber) throw badRequest('Give the document number: FINTRAC asks for it in the record.');
    if (!input.issuer?.trim()) throw badRequest('Say who issued the document (the province, or the country for a passport).');
    if (input.expiresOn && input.expiresOn < input.verifiedOn) throw badRequest('An expired document does not verify identity. Record one that was valid on the day.');
  }
  if (input.thirdParty && !input.thirdPartyName?.trim()) throw badRequest('Name the third party acting for them.');
  const id = Number((await trx.insertInto('fintrac_kyc').values({
    org_id: orgId, contact_id: c.id, method: input.method, id_type: input.method === 'government_id' ? input.idType ?? null : null,
    id_number: idNumber ? seal(idNumber) : null, id_last4: idNumber ? idNumber.slice(-4) : null, issuer: input.issuer?.trim().slice(0, 80) || null,
    expires_on: input.expiresOn || null, verified_on: input.verifiedOn, verified_by_user_id: userId,
    third_party: input.thirdParty ? 1 : 0, third_party_name: input.thirdParty ? input.thirdPartyName!.trim().slice(0, 150) : null,
    pep: input.pep ? 1 : 0, relationship: input.relationship?.trim().slice(0, 200) || null, notes: input.notes?.trim().slice(0, 500) || null,
  }).executeTakeFirstOrThrow()).insertId);
  return { id, contact: c.display_name };
}

export interface KycRow {
  id: string; contactId: string; contact: string; method: KycMethod; idType: IdType | null; idLast4: string | null; issuer: string | null;
  expiresOn: string | null; verifiedOn: string; by: string | null; thirdParty: boolean; thirdPartyName: string | null; pep: boolean; relationship: string | null; notes: string | null;
  /** The document has expired since: verify again before relying on it. */
  expired: boolean;
}

/** Every verification on record, newest first. */
export async function listKyc(ex: Executor, orgId: number, today = new Date().toISOString().slice(0, 10)): Promise<KycRow[]> {
  const rows = await ex.selectFrom('fintrac_kyc as k').innerJoin('contacts as c', 'c.id', 'k.contact_id').leftJoin('users as u', 'u.id', 'k.verified_by_user_id')
    .select(['k.id', 'k.contact_id', 'c.display_name', 'k.method', 'k.id_type', 'k.id_last4', 'k.issuer', 'k.expires_on', 'k.verified_on', 'u.name as by', 'k.third_party', 'k.third_party_name', 'k.pep', 'k.relationship', 'k.notes'])
    .where('k.org_id', '=', orgId).orderBy('k.verified_on', 'desc').orderBy('k.id', 'desc').execute();
  return rows.map((r) => ({
    id: String(r.id), contactId: String(r.contact_id), contact: r.display_name, method: r.method as KycMethod, idType: (r.id_type as IdType | null) ?? null, idLast4: r.id_last4,
    issuer: r.issuer, expiresOn: r.expires_on ? ymd(r.expires_on) : null, verifiedOn: ymd(r.verified_on), by: r.by, thirdParty: !!r.third_party, thirdPartyName: r.third_party_name,
    pep: !!r.pep, relationship: r.relationship, notes: r.notes, expired: !!r.expires_on && ymd(r.expires_on) < today,
  }));
}

/** The large-cash payers in a register with no identity verified: FINTRAC requires one for each. */
export function payersWithoutKyc(rows: { contactId: string; contact: string }[], kyc: KycRow[]): { contactId: string; contact: string }[] {
  const verified = new Set(kyc.filter((k) => !k.expired).map((k) => k.contactId));
  const seen = new Set<string>();
  return rows.filter((r) => !verified.has(r.contactId) && !seen.has(r.contactId) && seen.add(r.contactId));
}

// ── Suspicious transactions (migration 164) ──────────────────────────────────
//
// A suspicious transaction report has no threshold. What someone has
// reasonable grounds to suspect is logged with the grounds, reviewed, and
// either reported to FINTRAC (as soon as practicable, with its reference) or
// recorded as considered and not reported. The record is kept five years
// either way, and nothing here tells the client.

export interface SuspiciousInput {
  contactId?: number | null;
  paymentId?: number | null;
  txnDate: string;
  amountPaise?: Paise;
  description: string;
  grounds: string;
}

export async function logSuspicious(trx: Trx, orgId: number, userId: number | null, input: SuspiciousInput) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.txnDate)) throw badRequest('Give the date of the transaction.');
  if (!input.description?.trim()) throw badRequest('Describe the transaction.');
  if (!input.grounds?.trim() || input.grounds.trim().length < 20) throw badRequest('Set out the grounds for suspicion: what was seen, and why it does not fit. A report rests on them.');
  if ((input.amountPaise ?? 0) < 0) throw badRequest('The amount cannot be negative.');
  if (input.contactId && !(await trx.selectFrom('contacts').select('id').where('id', '=', input.contactId).where('org_id', '=', orgId).executeTakeFirst())) throw notFound('That customer or vendor does not exist.');
  if (input.paymentId && !(await trx.selectFrom('payments').select('id').where('id', '=', input.paymentId).where('org_id', '=', orgId).executeTakeFirst())) throw notFound('That payment does not exist.');
  const id = Number((await trx.insertInto('fintrac_suspicious').values({
    org_id: orgId, contact_id: input.contactId ?? null, payment_id: input.paymentId ?? null, txn_date: input.txnDate, amount: toSqlFromPaise(input.amountPaise ?? 0),
    description: input.description.trim().slice(0, 300), grounds: input.grounds.trim().slice(0, 1000), status: 'under_review', created_by_user_id: userId,
  }).executeTakeFirstOrThrow()).insertId);
  return { id };
}

export type SuspiciousDecision = { status: 'reported'; reportedOn: string; reference: string; note?: string | null } | { status: 'not_reported'; note: string };

/** Decide a logged transaction: reported to FINTRAC with its reference, or considered and not reported, with why. */
export async function decideSuspicious(trx: Trx, orgId: number, userId: number | null, id: number, d: SuspiciousDecision) {
  const r = await trx.selectFrom('fintrac_suspicious').select(['id', 'status', 'txn_date']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!r) throw notFound('That record was not found.');
  if (r.status !== 'under_review') throw conflict('That transaction has already been decided; the record is kept as it is.');
  if (d.status === 'reported') {
    if (!d.reference?.trim()) throw badRequest('Give the reference FINTRAC gave the report.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.reportedOn) || d.reportedOn < ymd(r.txn_date)) throw badRequest('A report is made on or after the day of the transaction.');
    await trx.updateTable('fintrac_suspicious').set({ status: 'reported', reported_on: d.reportedOn, reference: d.reference.trim().slice(0, 60), decision_note: d.note?.trim().slice(0, 500) || null, decided_by_user_id: userId }).where('id', '=', id).execute();
  } else {
    if (!d.note?.trim()) throw badRequest('Say why it was not reported: the reasoning is part of the record.');
    await trx.updateTable('fintrac_suspicious').set({ status: 'not_reported', decision_note: d.note.trim().slice(0, 500), decided_by_user_id: userId }).where('id', '=', id).execute();
  }
}

export interface SuspiciousRow {
  id: string; contactId: string | null; contact: string | null; paymentId: string | null; paymentNo: string | null; txnDate: string; amountPaise: Paise;
  description: string; grounds: string; status: 'under_review' | 'reported' | 'not_reported'; reportedOn: string | null; reference: string | null; note: string | null;
  by: string | null; decidedBy: string | null; loggedAt: string; keepUntil: string;
}

export async function listSuspicious(ex: Executor, orgId: number): Promise<SuspiciousRow[]> {
  const rows = await ex.selectFrom('fintrac_suspicious as s').leftJoin('contacts as c', 'c.id', 's.contact_id').leftJoin('payments as p', 'p.id', 's.payment_id')
    .leftJoin('users as u', 'u.id', 's.created_by_user_id').leftJoin('users as d', 'd.id', 's.decided_by_user_id')
    .select(['s.id', 's.contact_id', 'c.display_name', 's.payment_id', 'p.number as payment_no', 's.txn_date', 's.amount', 's.description', 's.grounds', 's.status', 's.reported_on', 's.reference', 's.decision_note', 'u.name as by', 'd.name as decided_by', 's.created_at'])
    .where('s.org_id', '=', orgId).orderBy('s.txn_date', 'desc').orderBy('s.id', 'desc').execute();
  return rows.map((r) => {
    const logged = new Date(r.created_at).toISOString().slice(0, 10);
    return {
      id: String(r.id), contactId: r.contact_id ? String(r.contact_id) : null, contact: r.display_name, paymentId: r.payment_id ? String(r.payment_id) : null, paymentNo: r.payment_no,
      txnDate: ymd(r.txn_date), amountPaise: toPaiseFromSql(r.amount), description: r.description, grounds: r.grounds, status: r.status, reportedOn: r.reported_on ? ymd(r.reported_on) : null,
      reference: r.reference, note: r.decision_note, by: r.by, decidedBy: r.decided_by, loggedAt: logged, keepUntil: `${Number(logged.slice(0, 4)) + FINTRAC_KEEP_YEARS}${logged.slice(4)}`,
    };
  });
}
