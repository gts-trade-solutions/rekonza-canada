import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// The Digital Personal Data Protection Act, 2023, as it touches a set of books.
//
// The people in the books — customers and suppliers who are individuals,
// employees, users — may ask to see what is held about them, to correct it,
// to have it erased, or complain. Each request is logged with the date it is
// due, and its answer kept, so the book can show it dealt with each.
//
// Erasure meets the tax laws, which win: invoices, bills and payroll must be
// kept for years (the CGST Act's section 36, the Income-tax Act's rule 6F, and
// so on). So a party with documents still inside the retention period has
// only what the books do not need cleared — email, phone, bank details,
// notes. Once the last document is out of it, the name and every identifying
// detail go too, and the documents stay under "Erased contact 123".
//
// Breaches are logged with when the Board and the people affected were told.
//
// A Canadian company (migration 147) answers to PIPEDA instead:
//   * the privacy officer is the person accountable for its personal data
//     (Schedule 1, principle 4.1);
//   * a request to see one's data is answered within 30 days, which may be
//     extended once by up to 30 more, the person being told why within the
//     first 30 (s.8(3)–(4));
//   * records are kept six years from the end of the last tax year they
//     relate to, as the CRA asks (Income Tax Act s.230(4));
//   * a breach is assessed for a real risk of significant harm; where there is
//     one it is reported to the Privacy Commissioner as soon as feasible, and
//     the people affected and any organization that can reduce the harm are
//     told (s.10.1); and every breach, whatever the assessment, is kept on
//     record for 24 months (Breach of Security Safeguards Regulations, s.6).
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor, Trx } from '../db';
import { toPaiseFromSql } from '../money-sql';
import { badRequest, conflict, notFound } from '../http';
import { encryptionConfigured, unseal } from '../crypto/fields';
import { SEALED_CONTACT_COLUMNS, SEALED_PERSON_COLUMNS, sealContactRow, sealPersonRow } from '../crypto/contact-fields';

export interface PrivacySettings {
  grievanceOfficer: { name: string; email: string; phone: string };
  /** Years after the end of the financial year of a party's last document that it must be kept. */
  retentionYears: number;
  /** Days in which a request is answered. The DPDP Rules, 2025 allow at most 90 for a grievance; PIPEDA 30. */
  responseDays: number;
  /** Customers' and vendors' email, phones and addresses sealed at rest (migration 167; crypto/contact-fields.ts). */
  sealContacts: boolean;
}

/** Which privacy law the company's books answer to. */
export type PrivacyLaw = 'dpdp' | 'pipeda';

export const DEFAULT_PRIVACY: PrivacySettings = {
  grievanceOfficer: { name: '', email: '', phone: '' }, retentionYears: 8, responseDays: 30, sealContacts: false,
};
/** PIPEDA's defaults: the CRA's six years, and the Act's 30 days. */
export const DEFAULT_PIPEDA: PrivacySettings = { ...DEFAULT_PRIVACY, retentionYears: 6, responseDays: 30 };
/** The most a PIPEDA request may be extended by, once (s.8(4)). */
export const PIPEDA_EXTENSION_DAYS = 30;
/** How long every breach stays on record (Breach of Security Safeguards Regulations, s.6). */
export const PIPEDA_BREACH_RECORD_MONTHS = 24;

const parsed = (v: unknown) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return v; } };
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (day: string, n: number) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return ymd(d); };

async function orgPrivacy(ex: Executor, orgId: number) {
  const o = await ex.selectFrom('organizations').select(['country', 'fiscal_year_start_month']).where('id', '=', orgId).executeTakeFirst();
  return { law: (o?.country === 'CA' ? 'pipeda' : 'dpdp') as PrivacyLaw, fyStartMonth: Number(o?.fiscal_year_start_month ?? 4) || 4 };
}

export async function privacyLaw(ex: Executor, orgId: number): Promise<PrivacyLaw> {
  return (await orgPrivacy(ex, orgId)).law;
}

/**
 * The last day of the fiscal year a date falls in, for a year starting in
 * `fyStartMonth` (4: India's April; 1: a calendar year).
 */
export function fiscalYearEnd(day: string, fyStartMonth: number): string {
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  const endYear = month >= fyStartMonth ? year + (fyStartMonth === 1 ? 0 : 1) : year;
  const endMonth = fyStartMonth === 1 ? 12 : fyStartMonth - 1;
  const last = new Date(Date.UTC(endYear, endMonth, 0)).getUTCDate();
  return `${endYear}-${String(endMonth).padStart(2, '0')}-${String(last).padStart(2, '0')}`;
}

export async function getPrivacySettings(ex: Executor, orgId: number): Promise<PrivacySettings> {
  const rows = await ex.selectFrom('settings').select(['setting_key', 'value']).where('org_id', '=', orgId).where('scope', '=', 'privacy').execute();
  const defaults = (await privacyLaw(ex, orgId)) === 'pipeda' ? DEFAULT_PIPEDA : DEFAULT_PRIVACY;
  const out = structuredClone(defaults);
  for (const r of rows) {
    const v = parsed(r.value);
    if (r.setting_key === 'grievanceOfficer' && v && typeof v === 'object') out.grievanceOfficer = { ...out.grievanceOfficer, ...(v as object) };
    if (r.setting_key === 'retentionYears') out.retentionYears = Number(v) || defaults.retentionYears;
    if (r.setting_key === 'responseDays') out.responseDays = Number(v) || defaults.responseDays;
    if (r.setting_key === 'sealContacts') out.sealContacts = v === true || v === 'true';
  }
  return out;
}

export async function setPrivacySettings(trx: Trx, orgId: number, userId: number | null, patch: Partial<PrivacySettings>) {
  if (patch.retentionYears !== undefined && !(Number.isInteger(patch.retentionYears) && patch.retentionYears >= 6 && patch.retentionYears <= 20)) {
    throw badRequest('Keep records at least 6 years — the tax laws ask for that much or more — and at most 20.');
  }
  const most = (await privacyLaw(trx, orgId)) === 'pipeda' ? 30 : 90;
  if (patch.responseDays !== undefined && !(Number.isInteger(patch.responseDays) && patch.responseDays >= 1 && patch.responseDays <= most)) {
    throw badRequest(most === 30 ? 'PIPEDA gives 30 days to answer: choose 1 to 30. A request can be extended once, by up to 30 more, when it is logged.' : 'Answer requests within 1 to 90 days.');
  }
  if (patch.sealContacts && !encryptionConfigured()) {
    throw badRequest('FIELD_ENCRYPTION_KEY is not set on this server, so nothing can be sealed. Set it (see docs/soc-controls.md) and try again.');
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    await trx.insertInto('settings').values({ org_id: orgId, scope: 'privacy', setting_key: key, value: JSON.stringify(value), updated_by_user_id: userId })
      .onDuplicateKeyUpdate({ value: JSON.stringify(value), updated_by_user_id: userId }).execute();
  }
  // Turned on: what is already on file is sealed now, so nothing stays in plain text behind the setting.
  if (patch.sealContacts) await sealExistingContacts(trx, orgId);
  return getPrivacySettings(trx, orgId);
}

/** Seal every contact's and contact person's personal columns already on file; values already sealed are left alone. Returns how many rows changed. */
export async function sealExistingContacts(trx: Trx, orgId: number): Promise<{ contacts: number; persons: number }> {
  const out = { contacts: 0, persons: 0 };
  const contacts = await trx.selectFrom('contacts').select(['id', ...SEALED_CONTACT_COLUMNS]).where('org_id', '=', orgId).execute();
  for (const c of contacts) {
    const { id, ...rest } = c;
    // Read through the plugin the values are already open; seal() leaves a sealed one as it is.
    const row = sealContactRow(rest as Record<string, unknown>, true);
    await trx.updateTable('contacts').set(row as never).where('id', '=', id).execute();
    out.contacts++;
  }
  const persons = await trx.selectFrom('contact_persons').select(['id', ...SEALED_PERSON_COLUMNS]).where('org_id', '=', orgId).execute();
  for (const p of persons) {
    const { id, ...rest } = p;
    await trx.updateTable('contact_persons').set(sealPersonRow(rest as Record<string, unknown>, true) as never).where('id', '=', id).execute();
    out.persons++;
  }
  return out;
}

// ── Requests ─────────────────────────────────────────────────────────────────

export type RequestKind = 'access' | 'correction' | 'erasure' | 'grievance' | 'consent_withdrawal';
export type SubjectType = 'contact' | 'employee' | 'user' | 'other';

export async function logRequest(
  trx: Trx, orgId: number, userId: number | null,
  input: { subjectType: SubjectType; subjectId?: number | null; subjectName: string; kind: RequestKind; details?: string | null; receivedOn: string },
) {
  const settings = await getPrivacySettings(trx, orgId);
  if (input.subjectType === 'contact' && input.subjectId) {
    const c = await trx.selectFrom('contacts').select('display_name').where('id', '=', input.subjectId).where('org_id', '=', orgId).executeTakeFirst();
    if (!c) throw notFound('That party was not found.');
    input = { ...input, subjectName: c.display_name };
  }
  const due = new Date(`${input.receivedOn}T00:00:00Z`);
  due.setUTCDate(due.getUTCDate() + settings.responseDays);
  const id = Number((await trx.insertInto('privacy_requests').values({
    org_id: orgId, subject_type: input.subjectType, subject_id: input.subjectId ?? null, subject_name: input.subjectName.trim(),
    kind: input.kind, details: input.details?.trim() || null, received_on: input.receivedOn, due_on: ymd(due), created_by_user_id: userId,
  }).executeTakeFirstOrThrow()).insertId);
  return { id, dueOn: ymd(due) };
}

export async function closeRequest(trx: Trx, orgId: number, userId: number | null, id: number, input: { status: 'done' | 'refused'; response: string }) {
  if (!input.response.trim()) throw badRequest('Record what was done or why it was refused: it is the answer the person is owed.');
  const r = await trx.updateTable('privacy_requests').set({
    status: input.status, response: input.response.trim(), handled_by_user_id: userId, closed_at: new Date(),
  }).where('id', '=', id).where('org_id', '=', orgId).where('status', '=', 'open').executeTakeFirst();
  if (!Number(r.numUpdatedRows)) throw conflict('That request is not open.');
}

/**
 * PIPEDA s.8(4): a request may be extended once, by up to 30 days, where
 * answering in time would unreasonably interfere with the business, needs
 * consultations, or the data has to be put in another format. The person is
 * told, within the first 30 days, of the new date, the reason and their right
 * to complain to the Privacy Commissioner; so the extension is made before the
 * first due date passes.
 */
export async function extendRequest(trx: Trx, orgId: number, id: number, input: { days: number; reason: string }, today = ymd(new Date())) {
  if ((await privacyLaw(trx, orgId)) !== 'pipeda') throw badRequest('Extending a request is a PIPEDA rule; it is not offered under the DPDP Act.');
  if (!Number.isInteger(input.days) || input.days < 1 || input.days > PIPEDA_EXTENSION_DAYS) throw badRequest(`Extend by 1 to ${PIPEDA_EXTENSION_DAYS} days.`);
  if (!input.reason.trim()) throw badRequest('Give the reason: the person is to be told why, and of their right to complain to the Privacy Commissioner.');
  const r = await trx.selectFrom('privacy_requests').select(['status', 'due_on', 'extended_to']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!r) throw notFound('That request was not found.');
  if (r.status !== 'open') throw conflict('That request is closed.');
  if (r.extended_to) throw conflict('It has been extended once already; PIPEDA allows one extension.');
  const due = String(r.due_on).slice(0, 10);
  if (due < today) throw conflict(`It was due on ${due}. An extension is given, and the person told, before the first 30 days are up.`);
  const to = addDays(due, input.days);
  await trx.updateTable('privacy_requests').set({ extended_to: to, extension_reason: input.reason.trim().slice(0, 300) }).where('id', '=', id).execute();
  return { extendedTo: to };
}

export async function listRequests(ex: Executor, orgId: number) {
  const rows = await ex.selectFrom('privacy_requests as r').leftJoin('users as u', 'u.id', 'r.handled_by_user_id')
    .selectAll('r').select('u.name as handled_by').where('r.org_id', '=', orgId)
    .orderBy('r.status').orderBy('r.due_on').orderBy('r.id', 'desc').limit(500).execute();
  const today = ymd(new Date());
  return rows.map((r) => {
    const dueOn = String(r.extended_to ?? r.due_on).slice(0, 10);
    return {
      id: String(r.id), subjectType: r.subject_type, subjectId: r.subject_id ? String(r.subject_id) : null, subjectName: r.subject_name,
      kind: r.kind, details: r.details, receivedOn: String(r.received_on).slice(0, 10), dueOn,
      firstDueOn: String(r.due_on).slice(0, 10), extendedTo: r.extended_to ? String(r.extended_to).slice(0, 10) : null, extensionReason: r.extension_reason,
      status: r.status, response: r.response, handledBy: r.handled_by, closedAt: r.closed_at ? new Date(r.closed_at).toISOString() : null,
      overdue: r.status === 'open' && dueOn < today,
    };
  });
}

// ── What is held about someone ───────────────────────────────────────────────

/** Everything the books hold about a party, for a request to see it. */
export async function contactData(ex: Executor, orgId: number, contactId: number) {
  const c = await ex.selectFrom('contacts').selectAll().where('id', '=', contactId).where('org_id', '=', orgId).executeTakeFirst();
  if (!c) throw notFound('That contact was not found.');
  const [invoices, bills, payments] = await Promise.all([
    ex.selectFrom('invoices').select(['number', 'invoice_date as date', 'total', 'status']).where('org_id', '=', orgId).where('customer_id', '=', contactId).orderBy('invoice_date').execute(),
    ex.selectFrom('bills').select(['internal_no as number', 'bill_date as date', 'total', 'status']).where('org_id', '=', orgId).where('vendor_id', '=', contactId).orderBy('bill_date').execute(),
    ex.selectFrom('payments').select(['number', 'payment_date as date', 'amount', 'kind']).where('org_id', '=', orgId).where('contact_id', '=', contactId).orderBy('payment_date').execute(),
  ]);
  const doc = (r: { number: string; date: unknown; total?: unknown; amount?: unknown; status?: string; kind?: string }) => ({
    number: r.number, date: String(r.date).slice(0, 10), amountPaise: toPaiseFromSql((r.total ?? r.amount) as string), status: r.status ?? r.kind,
  });
  return {
    held: {
      name: c.display_name, legalName: c.legal_name, email: c.email, phone: c.phone, gstin: c.gstin, pan: c.pan,
      billingAddress: [c.billing_address, c.billing_city, c.billing_pincode].filter(Boolean).join(', ') || null,
      shippingAddress: [c.shipping_address, c.shipping_city, c.shipping_pincode].filter(Boolean).join(', ') || null,
      bank: c.bank_account_no ? { name: c.bank_account_name, accountNo: unseal(c.bank_account_no), ifsc: c.bank_ifsc, bank: c.bank_name } : null,
      udyam: c.msme_udyam_no, notes: c.notes,
    },
    why: (await privacyLaw(ex, orgId)) === 'pipeda'
      ? 'Held to raise and record invoices, bills and payments, and to file the GST/HST, provincial sales tax and income tax returns they appear in, as the CRA requires.'
      : 'Held to raise and record invoices, bills and payments, and to file the GST and income-tax returns they appear in.',
    documents: { invoices: invoices.map(doc), bills: bills.map(doc), payments: payments.map(doc) },
  };
}

/** The date until which a party's documents must be kept, if it has any. */
export async function retainedUntil(ex: Executor, orgId: number, contactId: number): Promise<string | null> {
  const r = await ex.selectFrom('contacts as c')
    .select((eb) => [
      eb.selectFrom('invoices').select((e) => e.fn.max('invoice_date').as('d')).where('org_id', '=', orgId).whereRef('customer_id', '=', 'c.id').as('inv'),
      eb.selectFrom('bills').select((e) => e.fn.max('bill_date').as('d')).where('org_id', '=', orgId).whereRef('vendor_id', '=', 'c.id').as('bill'),
      eb.selectFrom('payments').select((e) => e.fn.max('payment_date').as('d')).where('org_id', '=', orgId).whereRef('contact_id', '=', 'c.id').as('pay'),
    ])
    .where('c.id', '=', contactId).where('c.org_id', '=', orgId).executeTakeFirst();
  if (!r) throw notFound('That contact was not found.');
  const last = [r.inv, r.bill, r.pay].filter(Boolean).map((d) => String(d).slice(0, 10)).sort().at(-1);
  if (!last) return null;
  const years = (await getPrivacySettings(ex, orgId)).retentionYears;
  // The end of the fiscal year of the last document: India's 31 March, or a
  // Canadian company's own year end (31 December for a calendar year).
  const end = fiscalYearEnd(last, (await orgPrivacy(ex, orgId)).fyStartMonth);
  const year = Number(end.slice(0, 4)) + years;
  // 29 February moved on to a year without one is the 28th.
  const day = Math.min(Number(end.slice(8, 10)), new Date(Date.UTC(year, Number(end.slice(5, 7)), 0)).getUTCDate());
  return `${year}-${end.slice(5, 7)}-${String(day).padStart(2, '0')}`;
}

/**
 * Erase what can be erased. Inside the retention period that is what the
 * books do not need; after it, everything that identifies the person.
 */
export async function eraseContact(trx: Trx, orgId: number, contactId: number, today = ymd(new Date())) {
  const until = await retainedUntil(trx, orgId, contactId);
  const contactDetails = {
    // The email's hash goes with it (migration 167): an erased contact is not found by its old address.
    email: null, email_hash: null, phone: null, mobile: null, notes: null, bank_account_name: null, bank_account_no: null, bank_ifsc: null, bank_name: null,
  };
  if (until && until >= today) {
    await trx.updateTable('contacts').set(contactDetails).where('id', '=', contactId).where('org_id', '=', orgId).execute();
    return { full: false as const, keptUntil: until };
  }
  await trx.updateTable('contacts').set({
    ...contactDetails, display_name: `Erased contact ${contactId}`, legal_name: null, pan: null, gstin: null,
    billing_address: null, billing_city: null, billing_pincode: null, shipping_address: null, shipping_city: null, shipping_pincode: null,
    msme_udyam_no: null, is_archived: 1, erased_at: new Date(),
  }).where('id', '=', contactId).where('org_id', '=', orgId).execute();
  return { full: true as const, keptUntil: null };
}

// ── Breaches ─────────────────────────────────────────────────────────────────

// ── Consent ──────────────────────────────────────────────────────────────────

/** What a person's data is used for, and so what they are asked to agree to. */
export const CONSENT_PURPOSES = {
  payroll: 'Working out salary, and payslips',
  statutory: 'PF, ESI, professional tax and TDS filings',
  bank: 'Paying salary into their bank account',
  aadhaar: 'Keeping their Aadhaar number',
} as const;
export type ConsentPurpose = keyof typeof CONSENT_PURPOSES;
/** Changed when the wording people are shown changes. */
export const CONSENT_NOTICE = '2026-10';

export async function recordConsent(trx: Trx, orgId: number, userId: number | null, input: {
  subjectType: 'employee' | 'contact'; subjectId: number; purpose: ConsentPurpose; givenBy?: string | null;
}) {
  if (!(input.purpose in CONSENT_PURPOSES)) throw badRequest('That is not a purpose consent is asked for.');
  const table = input.subjectType === 'employee' ? 'employees' : 'contacts';
  const who = await trx.selectFrom(table).select('id').where('id', '=', input.subjectId).where('org_id', '=', orgId).executeTakeFirst();
  if (!who) throw notFound('That person was not found.');
  const open = await trx.selectFrom('consents').select('id').where('org_id', '=', orgId).where('subject_type', '=', input.subjectType)
    .where('subject_id', '=', input.subjectId).where('purpose', '=', input.purpose).where('withdrawn_at', 'is', null).executeTakeFirst();
  if (open) throw conflict('Consent for that is already recorded.');
  return Number((await trx.insertInto('consents').values({
    org_id: orgId, subject_type: input.subjectType, subject_id: input.subjectId, purpose: input.purpose,
    notice_version: CONSENT_NOTICE, given_by: input.givenBy?.trim() || null, recorded_by_user_id: userId,
  }).executeTakeFirstOrThrow()).insertId);
}

/** Withdrawn as easily as given; the record of both stays. */
export async function withdrawConsent(trx: Trx, orgId: number, id: number) {
  const r = await trx.updateTable('consents').set({ withdrawn_at: new Date() })
    .where('id', '=', id).where('org_id', '=', orgId).where('withdrawn_at', 'is', null).executeTakeFirst();
  if (!Number(r.numUpdatedRows)) throw notFound('There is no consent standing to withdraw.');
}

export async function listConsents(ex: Executor, orgId: number, subjectType: 'employee' | 'contact', subjectId: number) {
  const rows = await ex.selectFrom('consents as c').leftJoin('users as u', 'u.id', 'c.recorded_by_user_id')
    .select(['c.id', 'c.purpose', 'c.notice_version', 'c.given_at', 'c.given_by', 'c.withdrawn_at', 'u.name as recorded_by'])
    .where('c.org_id', '=', orgId).where('c.subject_type', '=', subjectType).where('c.subject_id', '=', subjectId)
    .orderBy('c.given_at', 'desc').execute();
  return rows.map((r) => ({
    id: String(r.id), purpose: r.purpose, label: CONSENT_PURPOSES[r.purpose as ConsentPurpose] ?? r.purpose, notice: r.notice_version,
    givenAt: new Date(r.given_at).toISOString(), givenBy: r.given_by, withdrawnAt: r.withdrawn_at ? new Date(r.withdrawn_at).toISOString() : null,
    recordedBy: r.recorded_by,
  }));
}

/** Employees with no standing consent to salary processing: the gap to close. */
export async function employeesWithoutConsent(ex: Executor, orgId: number) {
  const rows = await ex.selectFrom('employees as e')
    .leftJoin('consents as c', (j) => j.onRef('c.subject_id', '=', 'e.id').on('c.subject_type', '=', 'employee').on('c.purpose', '=', 'payroll').on('c.withdrawn_at', 'is', null))
    .select(['e.id', 'e.code', 'e.name']).where('e.org_id', '=', orgId).where('e.date_of_leaving', 'is', null).where('c.id', 'is', null)
    .orderBy('e.code').execute();
  return rows.map((r) => ({ id: String(r.id), code: r.code, name: r.name }));
}

export async function logBreach(
  trx: Trx, orgId: number, userId: number | null,
  input: { discoveredAt: string; description: string; dataAffected?: string | null; peopleAffected?: number | null; measures?: string | null },
) {
  if (!input.description.trim()) throw badRequest('Say what happened.');
  return Number((await trx.insertInto('privacy_breaches').values({
    org_id: orgId, discovered_at: new Date(input.discoveredAt), description: input.description.trim(),
    data_affected: input.dataAffected?.trim() || null, people_affected: input.peopleAffected ?? null,
    measures: input.measures?.trim() || null, created_by_user_id: userId,
  }).executeTakeFirstOrThrow()).insertId);
}

/** The steps of telling: the DPDP Act's Board and people; PIPEDA's Commissioner, people and other organizations. */
export type BreachStep = 'board_informed' | 'board_report' | 'people_informed' | 'commissioner_reported' | 'orgs_notified';
const DPDP_STEPS: BreachStep[] = ['board_informed', 'board_report', 'people_informed'];
const PIPEDA_STEPS: BreachStep[] = ['commissioner_reported', 'people_informed', 'orgs_notified'];

export async function markBreach(trx: Trx, orgId: number, id: number, step: BreachStep, opts: { orgs?: string | null } = {}) {
  const law = await privacyLaw(trx, orgId);
  if (!(law === 'pipeda' ? PIPEDA_STEPS : DPDP_STEPS).includes(step)) {
    throw badRequest(law === 'pipeda' ? 'Under PIPEDA a breach is reported to the Privacy Commissioner, and the people affected and other organizations are told.' : 'Under the DPDP Act a breach is told to the Board and the people affected.');
  }
  const b = await trx.selectFrom('privacy_breaches').select(['real_risk']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!b) throw notFound('That breach was not found.');
  if (step === 'orgs_notified' && !opts.orgs?.trim()) throw badRequest('Say which organizations were told (the police, a bank, a credit bureau…).');
  const column = `${step}_at` as 'board_informed_at' | 'board_report_at' | 'people_informed_at' | 'commissioner_reported_at' | 'orgs_notified_at';
  await trx.updateTable('privacy_breaches').set({ [column]: new Date(), ...(step === 'orgs_notified' ? { orgs_notified: opts.orgs!.trim().slice(0, 300) } : {}) })
    .where('id', '=', id).where('org_id', '=', orgId).execute();
}

/**
 * PIPEDA's assessment: is there a real risk of significant harm to the people
 * affected? It weighs how sensitive the data is and how likely it is to be
 * misused (s.10.1(8)). The answer, and why, are kept with the breach: with a
 * real risk the Commissioner and the people affected must be told.
 */
export async function assessBreach(trx: Trx, orgId: number, id: number, input: { realRisk: boolean; assessment: string }) {
  if ((await privacyLaw(trx, orgId)) !== 'pipeda') throw badRequest('The real-risk-of-significant-harm assessment is a PIPEDA rule.');
  if (!input.assessment.trim()) throw badRequest('Record how sensitive the data is and how likely it is to be misused: the reasons for the answer.');
  const b = await trx.selectFrom('privacy_breaches').select(['commissioner_reported_at']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!b) throw notFound('That breach was not found.');
  if (b.commissioner_reported_at && !input.realRisk) throw conflict('It has been reported to the Commissioner as a real risk of significant harm: that assessment stays as reported.');
  await trx.updateTable('privacy_breaches').set({ real_risk: input.realRisk ? 1 : 0, risk_assessment: input.assessment.trim().slice(0, 1000) }).where('id', '=', id).execute();
}

const addMonths = (iso: string, n: number) => { const d = new Date(iso); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString(); };

export async function listBreaches(ex: Executor, orgId: number) {
  const law = await privacyLaw(ex, orgId);
  const rows = await ex.selectFrom('privacy_breaches').selectAll().where('org_id', '=', orgId).orderBy('discovered_at', 'desc').execute();
  const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
  return rows.map((b) => {
    const discoveredAt = new Date(b.discovered_at).toISOString();
    return {
      id: String(b.id), discoveredAt, description: b.description, dataAffected: b.data_affected,
      peopleAffected: b.people_affected, measures: b.measures,
      boardInformedAt: iso(b.board_informed_at), boardReportAt: iso(b.board_report_at), peopleInformedAt: iso(b.people_informed_at),
      // The Board is to have the detailed report within 72 hours of the breach becoming known.
      reportDueBy: new Date(new Date(b.discovered_at).getTime() + 72 * 3600_000).toISOString(),
      // PIPEDA: the assessment, the Commissioner and other organizations, and the 24 months the record is kept.
      realRisk: b.real_risk === null ? null : !!b.real_risk, riskAssessment: b.risk_assessment,
      commissionerReportedAt: iso(b.commissioner_reported_at), orgsNotifiedAt: iso(b.orgs_notified_at), orgsNotified: b.orgs_notified,
      keepUntil: law === 'pipeda' ? addMonths(discoveredAt, PIPEDA_BREACH_RECORD_MONTHS).slice(0, 10) : null,
    };
  });
}

/**
 * The report to the Privacy Commissioner, as the Regulations' s.2(1) lists
 * what it holds, written from the breach record, for pasting into the
 * Commissioner's breach report form.
 */
export async function commissionerReport(ex: Executor, orgId: number, id: number) {
  const b = (await listBreaches(ex, orgId)).find((x) => x.id === String(id));
  if (!b) throw notFound('That breach was not found.');
  const [settings, org] = await Promise.all([
    getPrivacySettings(ex, orgId),
    ex.selectFrom('organizations').select(['name', 'legal_name']).where('id', '=', orgId).executeTakeFirst(),
  ]);
  const officer = settings.grievanceOfficer;
  const lines = [
    `Report of a breach of security safeguards — ${org?.legal_name || org?.name || ''}`,
    '',
    `(a) What happened: ${b.description}`,
    `(b) When: found ${b.discoveredAt.slice(0, 16).replace('T', ' ')} UTC (the date or period of the breach itself, if known, is to be added).`,
    `(c) Personal information involved: ${b.dataAffected || 'to be described'}`,
    `(d) People affected: ${b.peopleAffected ?? 'not yet known; an estimate is to be given'}`,
    `(e) Steps taken to reduce the risk of harm: ${b.measures || 'to be described'}`,
    `(f) Telling the people affected: ${b.peopleInformedAt ? `told on ${b.peopleInformedAt.slice(0, 10)}` : 'not yet told; say how and when they will be'}`
      + `${b.orgsNotifiedAt ? `; also told ${b.orgsNotified} on ${b.orgsNotifiedAt.slice(0, 10)}` : ''}.`,
    `(g) Contact for questions: ${[officer.name, officer.email, officer.phone].filter(Boolean).join(', ') || 'the privacy officer is to be named under Settings → Privacy'}`,
    '',
    `Assessment: ${b.realRisk === null ? 'not yet assessed' : b.realRisk ? 'a real risk of significant harm' : 'no real risk of significant harm'}${b.riskAssessment ? ` — ${b.riskAssessment}` : ''}`,
  ];
  return { text: lines.join('\n'), fileName: `breach-report-${b.id}.txt` };
}

// ── Edit and Delete (2026-11-25) ─────────────────────────────────────────────
// A request or breach logged by hand can be put right, and one logged in
// error taken off — but only while nothing has followed from it. A closed
// request is the record of the answer the person was owed, and a breach the
// Board has been told of is the record the Board holds: those stay.

export async function updateRequest(trx: Trx, orgId: number, id: number, input: { subjectName: string; kind: RequestKind; details?: string | null; receivedOn: string }) {
  const r = await trx.selectFrom('privacy_requests').select(['status', 'subject_type', 'received_on', 'extended_to']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!r) throw notFound('That request was not found.');
  if (r.status !== 'open') throw conflict('It has been closed: the answer given stays on record as it was.');
  if (r.extended_to && String(r.received_on).slice(0, 10) !== input.receivedOn) throw conflict('It has been extended, and the person told the new date: when it was received stays as it was.');
  const settings = await getPrivacySettings(trx, orgId);
  const due = new Date(`${input.receivedOn}T00:00:00Z`);
  due.setUTCDate(due.getUTCDate() + settings.responseDays);
  await trx.updateTable('privacy_requests').set({
    kind: input.kind, details: input.details?.trim() || null, received_on: input.receivedOn, due_on: ymd(due),
    // A party's name comes from the party; anyone else's is as typed.
    ...(r.subject_type === 'contact' ? {} : { subject_name: input.subjectName.trim() }),
  }).where('id', '=', id).execute();
}

export async function deleteRequest(trx: Trx, orgId: number, id: number) {
  const r = await trx.selectFrom('privacy_requests').select(['status', 'subject_name']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!r) throw notFound('That request was not found.');
  if (r.status !== 'open') throw conflict('It has been closed: the record of what was done, or why it was refused, stays.');
  await trx.deleteFrom('privacy_requests').where('id', '=', id).execute();
  return { subjectName: r.subject_name };
}

export async function updateBreach(trx: Trx, orgId: number, id: number, input: { discoveredAt: string; description: string; dataAffected?: string | null; peopleAffected?: number | null; measures?: string | null }) {
  const b = await trx.selectFrom('privacy_breaches').select(['board_informed_at', 'discovered_at']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!b) throw notFound('That breach was not found.');
  if (!input.description.trim()) throw badRequest('Say what happened.');
  // The 72 hours run from when it became known: once the Board has been told, that time stays as told.
  const moved = new Date(input.discoveredAt).getTime() !== new Date(b.discovered_at).getTime();
  if (moved && b.board_informed_at) throw conflict('The Board has been told of it, so when it was found stays as reported.');
  await trx.updateTable('privacy_breaches').set({
    discovered_at: new Date(input.discoveredAt), description: input.description.trim(), data_affected: input.dataAffected?.trim() || null,
    people_affected: input.peopleAffected ?? null, measures: input.measures?.trim() || null,
  }).where('id', '=', id).execute();
}

export async function deleteBreach(trx: Trx, orgId: number, id: number) {
  const b = await trx.selectFrom('privacy_breaches')
    .select(['board_informed_at', 'board_report_at', 'people_informed_at', 'commissioner_reported_at', 'orgs_notified_at', 'real_risk', 'created_at', 'description'])
    .where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!b) throw notFound('That breach was not found.');
  if (b.board_informed_at || b.board_report_at || b.people_informed_at || b.commissioner_reported_at || b.orgs_notified_at) {
    throw conflict('It has been reported, or the people affected told, so the record stays. Correct it with Edit instead.');
  }
  // PIPEDA keeps a record of every breach for 24 months, whatever the
  // assessment found. Only a record logged in error, and taken off the same
  // day before it was assessed, can go.
  if ((await privacyLaw(trx, orgId)) === 'pipeda' && (b.real_risk !== null || Date.now() - new Date(b.created_at).getTime() > 24 * 3600_000)) {
    throw conflict(`PIPEDA keeps a record of every breach for ${PIPEDA_BREACH_RECORD_MONTHS} months, even one found to carry no real risk of harm. Correct it with Edit instead.`);
  }
  await trx.deleteFrom('privacy_breaches').where('id', '=', id).execute();
  return { description: b.description };
}
