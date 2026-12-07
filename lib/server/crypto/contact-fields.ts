import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Customers' and vendors' personal details sealed at rest (migration 167).
//
// With the privacy setting on (Settings → Privacy: PIPEDA principle 7,
// safeguards; the DPDP Act's reasonable security safeguards), a contact's
// email, phone numbers and addresses, and its contact persons' email and
// phones, are stored sealed with FIELD_ENCRYPTION_KEY (fields.ts), as bank
// account numbers already are. Every read opens them again on the way out of
// the database (the UnsealPlugin in db.ts), so the rest of the app is none
// the wiser; a sealed email cannot be searched with LIKE, so its keyed hash
// is kept beside it and an exact search still finds it.
//
// Sealing on is a per-company choice because it changes what a search can
// find; a company that has not turned it on writes plain text as before.
// ─────────────────────────────────────────────────────────────────────────────

import { createHmac } from 'node:crypto';
import type { Executor } from '../db';
import { encryptionConfigured, seal } from './fields';

/** The columns of `contacts` that are sealed. */
export const SEALED_CONTACT_COLUMNS = [
  'email', 'phone', 'mobile', 'billing_address', 'shipping_address', 'billing_street2', 'shipping_street2',
  'billing_phone', 'shipping_phone', 'billing_fax', 'shipping_fax', 'billing_attention', 'shipping_attention',
] as const;
/** The columns of `contact_persons` that are sealed. */
export const SEALED_PERSON_COLUMNS = ['email', 'phone', 'mobile'] as const;

/**
 * Columns the plugin leaves sealed on read: the app opens them itself, where
 * it needs them, and shows the rest masked (bank accounts, identity numbers,
 * secrets). Opening them on every read would put them in plain text in
 * places that only copy them along.
 */
export const KEEP_SEALED = new Set([
  'bank_account_no', 'account_no', 'pan', 'aadhaar_no', 'sin', 'ca_sin', 'id_number',
  'mfa_secret', 'mfa_pending_secret', 'client_secret', 'secret', 'token', 'secret_hash',
]);

/** A keyed hash of an email for exact lookups of sealed ones; the same for every spelling of the case. */
export function emailHash(email: string | null | undefined): string | null {
  const e = email?.trim().toLowerCase();
  if (!e) return null;
  const k = process.env.FIELD_ENCRYPTION_KEY?.trim() || 'rekonza-contacts';
  return createHmac('sha256', k).update(e).digest('hex');
}

/** Whether the company seals contact details (Settings → Privacy), and the server can. */
export async function sealsContacts(ex: Executor, orgId: number): Promise<boolean> {
  if (!encryptionConfigured()) return false;
  const row = await ex.selectFrom('settings').select('value').where('org_id', '=', orgId).where('scope', '=', 'privacy').where('setting_key', '=', 'sealContacts').executeTakeFirst();
  if (!row) return false;
  const v = typeof row.value === 'string' ? (() => { try { return JSON.parse(row.value as string); } catch { return row.value; } })() : row.value;
  return v === true || v === 'true';
}

/**
 * A row of `contacts` about to be written: its personal columns sealed when
 * the company seals them, and the email's hash set whenever an email is in
 * the row (so the hash is there before sealing is ever turned on). Columns
 * not in the row are left alone: a partial update stays partial.
 */
export function sealContactRow<T extends Record<string, unknown>>(row: T, on: boolean): T {
  const out: Record<string, unknown> = { ...row };
  if ('email' in out) out.email_hash = emailHash(out.email as string | null);
  if (on) for (const c of SEALED_CONTACT_COLUMNS) if (typeof out[c] === 'string') out[c] = seal(out[c] as string);
  return out as T;
}

/** The same for a contact person (migration 170): the email's hash always, the columns sealed when the company seals them. */
export function sealPersonRow<T extends Record<string, unknown>>(row: T, on: boolean): T {
  const out: Record<string, unknown> = { ...row };
  if ('email' in out) out.email_hash = emailHash(out.email as string | null);
  if (on) for (const c of SEALED_PERSON_COLUMNS) if (typeof out[c] === 'string') out[c] = seal(out[c] as string);
  return out as T;
}

/** The same, looking the company's setting up: for the write sites, one call. */
export async function sealContactFor<T extends Record<string, unknown>>(ex: Executor, orgId: number, row: T): Promise<T> {
  return sealContactRow(row, await sealsContacts(ex, orgId));
}

export async function sealPersonFor<T extends Record<string, unknown>>(ex: Executor, orgId: number, row: T): Promise<T> {
  return sealPersonRow(row, await sealsContacts(ex, orgId));
}
