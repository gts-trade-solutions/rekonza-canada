import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Electronic document retention (migration 151): how long each kind of
// attached file is kept, legal holds, and disposing of what is past its time.
//
// A file belongs to a record (attachments.ts); the record's date decides when
// the file may go: so many years after the end of the fiscal year it falls in,
// by its class. The law's minimum is the floor: six years in Canada (Income Tax
// Act s.230(4), Excise Tax Act s.286), eight in India (CGST Act s.36 read with
// the annual return's due date; Companies Act s.128). A class may be kept
// longer, never shorter. An employee's papers run from when they left; the
// company's own files (logo), an item's and a contact's are kept while the
// record is; a business document from when it expired.
//
// The books themselves (invoices, journals, payroll) are never disposed of
// here: this decides only the scanned bills, signed copies and statements
// attached to them. Disposing removes the bytes; file_disposals keeps the
// record of what went, why it could, and who let it.
// ─────────────────────────────────────────────────────────────────────────────

import { sql } from 'kysely';
import type { Executor, Trx } from '../db';
import { badRequest, conflict } from '../http';
import { fiscalYearEnd } from '../services/privacy';
import { ATTACHABLE, type AttachableType } from './attachments';

export type RetentionClass = 'sales' | 'purchases' | 'banking' | 'payroll' | 'ledger' | 'library' | 'inbox' | 'masters';

export const CLASS_LABEL: Record<RetentionClass, string> = {
  sales: 'Sales documents', purchases: 'Purchase documents', banking: 'Banking and payments', payroll: 'Payroll and employees',
  ledger: 'Journals, assets and tax certificates', library: 'Business documents (contracts, licences)', inbox: 'Unfiled inbox', masters: 'Company, items and contacts',
};

/** Each attachable record: its class and the SQL for its date (an employee's from leaving; none while they stay). */
const SOURCES: Record<AttachableType, { cls: RetentionClass; date: string | null }> = {
  invoice: { cls: 'sales', date: 'invoice_date' }, credit_note: { cls: 'sales', date: 'note_date' }, estimate: { cls: 'sales', date: 'estimate_date' },
  sales_order: { cls: 'sales', date: 'order_date' }, challan: { cls: 'sales', date: 'challan_date' },
  bill: { cls: 'purchases', date: 'bill_date' }, expense: { cls: 'purchases', date: 'expense_date' }, vendor_credit: { cls: 'purchases', date: 'credit_date' },
  purchase_order: { cls: 'purchases', date: 'order_date' }, goods_receipt: { cls: 'purchases', date: 'receipt_date' },
  payment: { cls: 'banking', date: 'payment_date' }, payment_batch: { cls: 'banking', date: 'pay_date' }, bank_import: { cls: 'banking', date: 'COALESCE(period_to, DATE(created_at))' },
  journal: { cls: 'ledger', date: 'entry_date' }, fixed_asset: { cls: 'ledger', date: 'disposed_on' }, tds_certificate: { cls: 'ledger', date: "STR_TO_DATE(CONCAT(fy + 1, '-03-31'), '%Y-%m-%d')" },
  employee: { cls: 'payroll', date: 'date_of_leaving' }, payroll_run: { cls: 'payroll', date: "STR_TO_DATE(CONCAT(month, '-01'), '%Y-%m-%d')" },
  reimbursement_claim: { cls: 'payroll', date: 'claim_date' }, tax_declaration: { cls: 'payroll', date: "STR_TO_DATE(CONCAT(fy_start + 1, '-03-31'), '%Y-%m-%d')" },
  document: { cls: 'library', date: 'COALESCE(expires_on, issued_on, DATE(created_at))' },
  inbox: { cls: 'inbox', date: null }, contact: { cls: 'masters', date: null }, item: { cls: 'masters', date: null }, organization: { cls: 'masters', date: null },
};

export interface RetentionPolicy {
  /** Years kept after the end of the fiscal year of the record's date, by class. */
  years: Record<Exclude<RetentionClass, 'masters'>, number>;
  /** Everything held, as for an audit or a dispute. */
  holdAll: { on: boolean; reason: string | null };
}

async function orgOf(ex: Executor, orgId: number) {
  const o = await ex.selectFrom('organizations').select(['country', 'fiscal_year_start_month']).where('id', '=', orgId).executeTakeFirst();
  return { country: o?.country === 'CA' ? 'CA' as const : 'IN' as const, fyStartMonth: Number(o?.fiscal_year_start_month ?? 4) || 4 };
}

/** The law's floor: six years in Canada, eight in India. */
export const legalMinimum = (country: 'IN' | 'CA') => (country === 'CA' ? 6 : 8);

export async function getRetentionPolicy(ex: Executor, orgId: number): Promise<RetentionPolicy & { legalMinimum: number; country: 'IN' | 'CA' }> {
  const { country } = await orgOf(ex, orgId);
  const min = legalMinimum(country);
  const row = await ex.selectFrom('settings').select('value').where('org_id', '=', orgId).where('scope', '=', 'retention').where('setting_key', '=', 'policy').executeTakeFirst();
  const v = row ? (typeof row.value === 'string' ? JSON.parse(row.value) : row.value) as Partial<RetentionPolicy> : {};
  return {
    years: { sales: min, purchases: min, banking: min, payroll: min, ledger: min, library: min, inbox: min, ...v.years },
    holdAll: { on: false, reason: null, ...v.holdAll },
    legalMinimum: min, country,
  };
}

export async function setRetentionPolicy(trx: Trx, orgId: number, userId: number | null, p: RetentionPolicy) {
  const { country } = await orgOf(trx, orgId);
  const min = legalMinimum(country);
  for (const [cls, years] of Object.entries(p.years) as [RetentionClass, number][]) {
    if (!Number.isInteger(years) || years > 50) throw badRequest('Keep files a whole number of years, at most 50.');
    // An unfiled inbox file is not a record of anything: it may go sooner. Every other class keeps the law's minimum.
    if (cls !== 'inbox' && years < min) throw badRequest(`${CLASS_LABEL[cls]} are kept at least ${min} years in ${country === 'CA' ? 'Canada' : 'India'}.`);
    if (cls === 'inbox' && years < 1) throw badRequest('Keep the unfiled inbox at least a year.');
  }
  if (p.holdAll.on && !p.holdAll.reason?.trim()) throw badRequest('Say why everything is held (an audit, a dispute…): it is the record of the hold.');
  const value = JSON.stringify({ years: p.years, holdAll: { on: p.holdAll.on, reason: p.holdAll.on ? p.holdAll.reason?.trim().slice(0, 300) : null } });
  await trx.insertInto('settings').values({ org_id: orgId, scope: 'retention', setting_key: 'policy', value, updated_by_user_id: userId })
    .onDuplicateKeyUpdate({ value, updated_by_user_id: userId }).execute();
  return getRetentionPolicy(trx, orgId);
}

/** The date `years` after the end of the fiscal year a date falls in; 29 February moved on is the 28th. */
export function keptUntil(documentDate: string, years: number, fyStartMonth: number): string {
  const end = fiscalYearEnd(documentDate, fyStartMonth);
  const year = Number(end.slice(0, 4)) + years;
  const day = Math.min(Number(end.slice(8, 10)), new Date(Date.UTC(year, Number(end.slice(5, 7)), 0)).getUTCDate());
  return `${year}-${end.slice(5, 7)}-${String(day).padStart(2, '0')}`;
}

export interface RetainedFile {
  id: string; filename: string; sizeBytes: number; attachedTo: string | null; cls: RetentionClass;
  documentDate: string | null; keptUntil: string | null; legalHold: boolean; holdReason: string | null; eligible: boolean;
}

/** Every live file with its class, its record's date and the date it may go. */
export async function retentionRows(ex: Executor, orgId: number, today = new Date().toISOString().slice(0, 10)): Promise<RetainedFile[]> {
  const [policy, org] = await Promise.all([getRetentionPolicy(ex, orgId), orgOf(ex, orgId)]);
  const files = await ex.selectFrom('files').select(['id', 'filename', 'size_bytes', 'attached_to_type', 'attached_to_id', 'created_at', 'legal_hold', 'legal_hold_reason'])
    .where('org_id', '=', orgId).where('deleted_at', 'is', null).execute();
  // Each record's date, one query per kind of record.
  const dates = new Map<string, string | null>();
  const byType = new Map<AttachableType, number[]>();
  for (const f of files) {
    const t = f.attached_to_type as AttachableType | null;
    if (t && t in SOURCES && SOURCES[t].date && f.attached_to_id) byType.set(t, [...(byType.get(t) ?? []), Number(f.attached_to_id)]);
  }
  for (const [t, ids] of byType) {
    const { rows } = await sql<{ id: number; d: string | Date | null }>`
      SELECT id, ${sql.raw(SOURCES[t].date!)} AS d FROM ${sql.table(ATTACHABLE[t].table)} WHERE org_id = ${orgId} AND id IN (${sql.join(ids)})
    `.execute(ex);
    for (const r of rows) dates.set(`${t}|${r.id}`, r.d ? (r.d instanceof Date ? r.d.toISOString() : String(r.d)).slice(0, 10) : null);
  }
  return files.map((f) => {
    const t = (f.attached_to_type ?? 'inbox') as AttachableType;
    const cls = SOURCES[t]?.cls ?? 'inbox';
    const documentDate = cls === 'inbox' ? new Date(f.created_at).toISOString().slice(0, 10)
      : cls === 'masters' ? null : dates.get(`${t}|${f.attached_to_id}`) ?? null;
    const until = cls === 'masters' || !documentDate ? null : keptUntil(documentDate, policy.years[cls as Exclude<RetentionClass, 'masters'>], org.fyStartMonth);
    const legalHold = !!f.legal_hold;
    return {
      id: String(f.id), filename: f.filename, sizeBytes: Number(f.size_bytes), attachedTo: f.attached_to_type ? `${ATTACHABLE[t]?.label ?? t} ${f.attached_to_id}` : null,
      cls, documentDate, keptUntil: until, legalHold, holdReason: f.legal_hold_reason,
      eligible: !!until && until < today && !legalHold && !policy.holdAll.on,
    };
  });
}

/** The review: what may go now, what is held, and the classes with their policy. */
export async function retentionReview(ex: Executor, orgId: number, today = new Date().toISOString().slice(0, 10)) {
  const [policy, rows, disposals] = await Promise.all([
    getRetentionPolicy(ex, orgId), retentionRows(ex, orgId, today),
    ex.selectFrom('file_disposals as d').leftJoin('users as u', 'u.id', 'd.disposed_by_user_id')
      .select(['d.id', 'd.filename', 'd.attached_to', 'd.retention_class', 'd.document_date', 'd.kept_until', 'd.disposed_at', 'u.name as by'])
      .where('d.org_id', '=', orgId).orderBy('d.disposed_at', 'desc').limit(200).execute(),
  ]);
  const classes = (Object.keys(CLASS_LABEL) as RetentionClass[]).map((cls) => ({
    cls, label: CLASS_LABEL[cls], years: cls === 'masters' ? null : policy.years[cls], files: rows.filter((r) => r.cls === cls).length,
    eligible: rows.filter((r) => r.cls === cls && r.eligible).length,
  }));
  return {
    policy, classes,
    eligible: rows.filter((r) => r.eligible),
    held: rows.filter((r) => r.legalHold),
    nextDue: rows.filter((r) => r.keptUntil && !r.eligible && !r.legalHold).sort((a, b) => a.keptUntil!.localeCompare(b.keptUntil!)).slice(0, 20),
    disposals: disposals.map((d) => ({
      id: String(d.id), filename: d.filename, attachedTo: d.attached_to, cls: d.retention_class, documentDate: d.document_date ? String(d.document_date).slice(0, 10) : null,
      keptUntil: String(d.kept_until).slice(0, 10), disposedAt: new Date(d.disposed_at).toISOString(), by: d.by,
    })),
  };
}

/** Put files under a legal hold, or take it off. A hold needs its reason. */
export async function setLegalHold(trx: Trx, orgId: number, userId: number | null, fileIds: number[], hold: boolean, reason?: string | null) {
  if (!fileIds.length) throw badRequest('Choose the files.');
  if (hold && !reason?.trim()) throw badRequest('Say why the files are held: an audit, a dispute, a request from an authority.');
  const r = await trx.updateTable('files').set(hold
    ? { legal_hold: 1, legal_hold_reason: reason!.trim().slice(0, 300), legal_hold_at: new Date(), legal_hold_by_user_id: userId }
    : { legal_hold: 0, legal_hold_reason: null, legal_hold_at: null, legal_hold_by_user_id: null })
    .where('org_id', '=', orgId).where('id', 'in', fileIds).where('deleted_at', 'is', null).executeTakeFirst();
  return Number(r.numUpdatedRows);
}

/**
 * Dispose of files past their time: each checked again here, then marked
 * deleted and recorded in file_disposals. Returns the storage keys whose bytes
 * the caller removes once the transaction is committed.
 */
export async function disposeFiles(trx: Trx, orgId: number, userId: number | null, fileIds: number[], today = new Date().toISOString().slice(0, 10)) {
  if (!fileIds.length) throw badRequest('Choose the files to dispose of.');
  const policy = await getRetentionPolicy(trx, orgId);
  if (policy.holdAll.on) throw conflict(`Everything is held: ${policy.holdAll.reason}. Lift the hold first.`);
  const rows = new Map((await retentionRows(trx, orgId, today)).map((r) => [r.id, r]));
  const meta = await trx.selectFrom('files').select(['id', 'storage_key', 'checksum_sha256']).where('org_id', '=', orgId).where('id', 'in', fileIds).execute();
  const keys: string[] = [];
  for (const id of fileIds) {
    const r = rows.get(String(id));
    if (!r) throw conflict('A file chosen is no longer there.');
    if (r.legalHold) throw conflict(`${r.filename} is under a legal hold.`);
    if (!r.eligible) throw conflict(`${r.filename} is kept until ${r.keptUntil ?? 'its record is closed'}.`);
    const m = meta.find((x) => Number(x.id) === id)!;
    await trx.updateTable('files').set({ deleted_at: new Date(), deleted_by_user_id: userId }).where('id', '=', id).execute();
    await trx.insertInto('file_disposals').values({
      org_id: orgId, file_id: id, filename: r.filename.slice(0, 255), checksum_sha256: m.checksum_sha256, size_bytes: r.sizeBytes,
      attached_to: r.attachedTo, retention_class: r.cls, document_date: r.documentDate, kept_until: r.keptUntil!, disposed_by_user_id: userId,
    }).execute();
    keys.push(m.storage_key);
  }
  return { disposed: fileIds.length, keys };
}
