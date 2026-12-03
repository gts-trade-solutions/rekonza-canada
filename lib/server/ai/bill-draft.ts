import 'server-only';
// ─────────────────────────────────────────────────────────────────────────────
// A supplier's invoice read by OCR (bill-capture.ts) saved as a draft bill in
// accounts payable, with the file attached, ready for a person to check and
// post: from New Bill's "read and save as draft", or from a file in the
// Documents inbox.
//
//   * The supplier is found by its GST/HST number or name; a new one is added
//     with what the invoice says (name, GST/HST number, the branch's province).
//   * Each line takes the expense account suggested from history or its words
//     (account-suggest.ts).
//   * The tax is the combined rate read from the invoice; saved, the bill
//     splits it into GST and PST/QST, or HST, by province as any bill does. A
//     rate not charged in the branch's province is replaced by the province's
//     usual rate, and the review notes say so.
// ─────────────────────────────────────────────────────────────────────────────
import type { Trx } from '../db';
import { badRequest } from '../http';
import { createBill } from '../services/purchases';
import { taxProfile } from '../services/tax-profile';
import { caDefaultRate, caRateOptions, businessNumberProblem } from '../../tax/canada';
import { suggestAccount, type AccountSuggestion } from './account-suggest';
import type { CapturedBill } from './bill-capture';

export interface DraftFromCapture { billId: number; internalNo: string; vendorId: number; vendorCreated: boolean; notes: string[]; suggestions: (AccountSuggestion | null)[] }

export async function draftBillFromCapture(
  trx: Trx, orgId: number, userId: number | null,
  read: { bill: CapturedBill; vendor: { id: string } | null },
  opts: { branchId?: number | null } = {},
): Promise<DraftFromCapture> {
  const bill = read.bill;
  if (!bill.lines.length) throw badRequest('Nothing could be read as a line of the invoice: enter it by hand.');
  const profile = await taxProfile(trx, orgId);
  const canadian = profile.country === 'CA';
  const branch = opts.branchId
    ? await trx.selectFrom('branches').select(['id', 'state_code']).where('id', '=', opts.branchId).where('org_id', '=', orgId).executeTakeFirstOrThrow()
    : await trx.selectFrom('branches').select(['id', 'state_code']).where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirstOrThrow();
  const notes: string[] = [];

  // The supplier, found or added.
  let vendorId = read.vendor ? Number(read.vendor.id) : 0;
  let vendorCreated = false;
  if (!vendorId) {
    const name = bill.vendorName?.trim();
    if (!name) throw badRequest('The supplier\'s name could not be read: choose the supplier and enter the bill by hand.');
    const number = bill.vendorGstin && (!canadian || !businessNumberProblem(bill.vendorGstin)) ? bill.vendorGstin : null;
    vendorId = Number((await trx.insertInto('contacts').values({
      org_id: orgId, kind: 'vendor', display_name: name.slice(0, 150), gstin: number, state_code: branch.state_code,
      gst_treatment: number ? 'registered' : 'unregistered', currency: profile.baseCurrency ?? (canadian ? 'CAD' : 'INR'),
      notes: 'Added from a bill read by OCR: check the details.',
    } as never).executeTakeFirstOrThrow()).insertId);
    vendorCreated = true;
    notes.push(`${name} was not a supplier yet and has been added${number ? ` with GST/HST number ${number}` : ''}: check its address and terms.`);
  }

  const date = bill.invoiceDate ?? new Date().toISOString().slice(0, 10);
  const allowed = canadian ? caRateOptions(branch.state_code, date).map((o) => o.ratePct) : null;
  const usual = canadian ? caDefaultRate({ province: branch.state_code, date, gstRegistered: true, provincialRegistrations: { [branch.state_code]: 'vendor' } }) : null;
  const suggestions: (AccountSuggestion | null)[] = [];
  const lines = [];
  for (const [i, l] of bill.lines.entries()) {
    const s = await suggestAccount(trx, orgId, { vendorId, description: l.description });
    suggestions.push(s);
    let rate = l.gstRatePct;
    if (allowed && !allowed.includes(rate)) {
      notes.push(`Line ${i + 1}: ${rate}% is not charged in ${branch.state_code}; the bill uses ${usual}%. Check the invoice.`);
      rate = usual!;
    }
    lines.push({ description: l.description, hsnSac: l.hsnSac, qty: l.qty || 1, ratePaise: l.ratePaise, gstRatePct: rate, accountId: s?.accountId ?? null });
  }
  const created = await createBill(trx, orgId, userId, {
    branchId: branch.id, vendorId, vendorInvoiceNo: bill.invoiceNumber?.trim() || `OCR-${Date.now().toString(36).toUpperCase()}`,
    date, dueDate: bill.dueDate ?? date, status: 'draft', lines,
  } as never);
  if (!bill.invoiceNumber) notes.push('No invoice number was read: the draft has a placeholder; put the supplier\'s number on it.');
  return { billId: created.id, internalNo: created.internalNo, vendorId, vendorCreated, notes, suggestions };
}
