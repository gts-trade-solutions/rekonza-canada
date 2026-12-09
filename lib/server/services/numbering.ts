import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Document number series, as Settings shows and changes them.
//
// Documents a GST registration issues — invoices, credit notes, challans, and
// the orders and quotes around them — are numbered per branch and financial
// year in number_series. Documents that are internal to the books — receipts,
// payments, bills, expenses, retainers — are numbered once per organisation in
// sequences. Both are listed here.
//
// What may change is the look of a series: its prefix and how many digits it
// pads to. What may not is the counter. Setting the next number by hand is how
// a book ends up with two invoices sharing a number, which is a question at
// assessment rather than a display problem. A new prefix takes effect from the
// next document and the count carries on, so every number stays unique for the
// year, as rule 46(b) requires; and it carries into the next year too.
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor, Trx } from '../db';
import { GST_SERIES, format, peekNumber, peekOrgNumber } from '../ledger/posting';
import { badRequest, notFound } from '../http';
import { fyLabelFor } from './sales';
import { localParts, orgTimezone } from './company-time';
import { seriesFor, type VoucherDocType } from './voucher-types';

export const SERIES_LABEL: Record<string, string> = {
  INV: 'Tax invoices', CN: 'Credit notes', DC: 'Delivery challans', EST: 'Estimates', SO: 'Sales orders',
  PO: 'Purchase orders', GRN: 'Goods receipts', VC: 'Vendor credits',
  RCPT: 'Receipts', PAY: 'Payments made', BILL: 'Bills', EXP: 'Expenses', RET: 'Retainer invoices',
};

/** A Canadian company's names where India's differ: it issues invoices, not tax invoices, and packing slips. */
const CA_SERIES_LABEL: Record<string, string> = { INV: 'Invoices', DC: 'Packing slips' };

/** Numbered per branch, and so each with its own prefix. */
export const BRANCH_SERIES = ['INV', 'CN', 'DC', 'EST', 'SO', 'PO', 'GRN', 'VC'] as const;
export type BranchSeries = (typeof BRANCH_SERIES)[number];

export interface SeriesRow {
  /** 'branch' series can be restyled; 'org' series are listed for reference. */
  scope: 'branch' | 'org';
  docType: string;
  label: string;
  branchId: string | null;
  branchName: string | null;
  fyLabel: string;
  prefix: string;
  padding: number;
  nextNumber: number;
  issued: number;
  /** The number the next document will get. */
  sample: string;
  /** Under the GST rules for invoices, credit notes and challans. */
  gst: boolean;
  /** The longest number this series could issue at its current padding. */
  maxLength: number;
}

const digits = (n: number) => String(n).length;

/** Every series for the current year, whether or not it has issued anything yet. */
export async function listSeries(ex: Executor, orgId: number, day?: string): Promise<SeriesRow[]> {
  const org = await ex.selectFrom('organizations').select(['country', 'fiscal_year_start_month']).where('id', '=', orgId).executeTakeFirst();
  // The company's own day and year: Canada's calendar year, India's April one.
  const today = day ?? localParts(new Date(), await orgTimezone(ex, orgId)).date;
  const fy = fyLabelFor(today, org?.fiscal_year_start_month ?? undefined);
  const canadian = org?.country === 'CA';
  const labelOf = (t: string) => (canadian && CA_SERIES_LABEL[t]) || SERIES_LABEL[t] || t;
  const [branches, rows, seqs] = await Promise.all([
    ex.selectFrom('branches').select(['id', 'name']).where('org_id', '=', orgId).where('is_active', '=', 1)
      .orderBy('is_primary', 'desc').orderBy('name').execute(),
    ex.selectFrom('number_series').select(['branch_id', 'doc_type', 'fy_label', 'prefix', 'next_number', 'padding'])
      .where('org_id', '=', orgId).orderBy('fy_label', 'desc').execute(),
    ex.selectFrom('sequences').select(['name', 'next_value']).where('org_id', '=', orgId).execute(),
  ]);

  const out: SeriesRow[] = [];
  for (const b of branches) {
    for (const docType of BRANCH_SERIES) {
      const mine = rows.filter((r) => r.branch_id === b.id && r.doc_type === docType);
      const current = mine.find((r) => r.fy_label === fy);
      const style = current ?? mine[0];
      const prefix = style?.prefix ?? docType;
      const padding = style?.padding ?? 4;
      const next = current?.next_number ?? 1;
      out.push({
        scope: 'branch', docType, label: labelOf(docType), branchId: String(b.id), branchName: b.name,
        fyLabel: fy, prefix, padding, nextNumber: next, issued: next - 1,
        sample: format(prefix, fy, next, padding), gst: !canadian && GST_SERIES.has(docType),
        maxLength: prefix.length + fy.length + 2 + Math.max(padding, digits(next)),
      });
    }
  }

  // Org-wide counters are named 'RCPT:26-27', or 'RCPT:2026' in a calendar
  // year. Others in the table (the journal entry counter, for one) are not
  // document series.
  for (const s of seqs) {
    const m = /^([A-Z]+):(\d{2}-\d{2}|\d{4})$/.exec(s.name);
    if (!m || m[2] !== fy) continue;
    const next = Number(s.next_value);
    out.push({
      scope: 'org', docType: m[1], label: labelOf(m[1]), branchId: null, branchName: null,
      fyLabel: fy, prefix: m[1], padding: 4, nextNumber: next, issued: next - 1,
      sample: format(m[1], fy, next, 4), gst: false, maxLength: m[1].length + fy.length + 2 + Math.max(4, digits(next)),
    });
  }
  return out;
}

/**
 * Restyle a branch's series from its next document onwards. The counter is
 * never touched.
 */
export async function setSeriesStyle(
  trx: Trx, orgId: number,
  input: { branchId: number; docType: string; prefix: string; padding: number; today?: string },
): Promise<SeriesRow> {
  if (!(BRANCH_SERIES as readonly string[]).includes(input.docType)) {
    throw badRequest(`${input.docType} is not a series a branch numbers for itself.`);
  }
  const prefix = input.prefix.trim().toUpperCase();
  if (!/^[A-Z0-9-]{1,10}$/.test(prefix)) {
    throw badRequest('A prefix is 1 to 10 letters, digits or hyphens. The slashes around the year are added for you.');
  }
  if (!(Number.isInteger(input.padding) && input.padding >= 1 && input.padding <= 6)) {
    throw badRequest('Pad the number to between 1 and 6 digits.');
  }
  const branch = await trx.selectFrom('branches').select('id')
    .where('id', '=', input.branchId).where('org_id', '=', orgId).executeTakeFirst();
  if (!branch) throw notFound('That branch is not in this organisation.');

  const org = await trx.selectFrom('organizations').select(['country', 'fiscal_year_start_month']).where('id', '=', orgId).executeTakeFirst();
  const today = input.today ?? localParts(new Date(), await orgTimezone(trx, orgId)).date;
  const fy = fyLabelFor(today, org?.fiscal_year_start_month ?? undefined);
  const row = await trx.selectFrom('number_series').select(['id', 'next_number'])
    .where('org_id', '=', orgId).where('branch_id', '=', input.branchId)
    .where('doc_type', '=', input.docType).where('fy_label', '=', fy)
    .forUpdate().executeTakeFirst();
  const next = row?.next_number ?? 1;

  // Long enough for every number the year could reasonably reach at this
  // padding, and for the one about to be issued. India's GST rule; Canada sets
  // no length.
  if (org?.country !== 'CA' && GST_SERIES.has(input.docType)) {
    const longest = prefix.length + fy.length + 2 + Math.max(input.padding, digits(next));
    if (longest > 16) {
      const room = 16 - (fy.length + 2 + Math.max(input.padding, digits(next)));
      throw badRequest(
        `${prefix}/${fy}/${'9'.repeat(Math.max(input.padding, digits(next)))} would be ${longest} characters; GST allows 16. ` +
          (room > 0 ? `Keep the prefix to ${room} character${room === 1 ? '' : 's'}, or pad to fewer digits.` : 'Pad to fewer digits.'),
      );
    }
  }

  if (row) {
    await trx.updateTable('number_series').set({ prefix, padding: input.padding }).where('id', '=', row.id).execute();
  } else {
    await trx.insertInto('number_series').values({
      org_id: orgId, branch_id: input.branchId, doc_type: input.docType, fy_label: fy,
      prefix, next_number: 1, padding: input.padding,
    }).execute();
  }

  const all = await listSeries(trx, orgId, today);
  return all.find((s) => s.scope === 'branch' && s.branchId === String(input.branchId) && s.docType === input.docType)!;
}

// ─────────────────────────────────────────────────────────────────────────────
// The next number, for a new document's form (the client's query list, item 3:
// "Service Invoice Number not auto filled").
//
// Zoho Books shows the number a document is about to get in its form before it
// is saved. The form asks here; nothing is allocated. Taking a number to show it
// would leave a gap in the series for every form someone opens and abandons,
// and an unbroken series is what rule 46(b) asks of an invoice. The cost of not
// taking it is that two people raising the same kind of document at once may
// both be shown the same number; the first to save gets it and the second gets
// the one after, which the form says in a line under the box.
//
// The answer is what the save will assign, so it follows the save's own rules:
// GST documents and the orders around them per branch (number_series, with the
// branch's prefix and padding and the voucher type's series when one is
// chosen), internal documents once for the organisation (sequences), journals
// by the entry counter every posting shares, and the financial year of the
// document's date.
//
// `editable` says whether the save accepts a number typed in its place. There
// is no "manual numbering" switch in Settings: a tax invoice (and a debit note,
// which shares its input) takes a typed number, checked against the GST rules
// and the series; every other document is numbered by its series only, so its
// box is shown read-only.
// ─────────────────────────────────────────────────────────────────────────────

type NextScope = 'branch' | 'org' | 'journal';
interface NextKind { scope: NextScope; docType: string; editable: boolean; voucher?: VoucherDocType }

export const NEXT_NUMBER_KINDS = {
  invoice: { scope: 'branch', docType: 'INV', editable: true, voucher: 'INV' },
  'debit-note': { scope: 'branch', docType: 'DN', editable: true },
  estimate: { scope: 'branch', docType: 'EST', editable: false, voucher: 'EST' },
  'sales-order': { scope: 'branch', docType: 'SO', editable: false, voucher: 'SO' },
  challan: { scope: 'branch', docType: 'DC', editable: false, voucher: 'DC' },
  'credit-note': { scope: 'branch', docType: 'CN', editable: false, voucher: 'CN' },
  'purchase-order': { scope: 'branch', docType: 'PO', editable: false, voucher: 'PO' },
  'vendor-credit': { scope: 'branch', docType: 'VC', editable: false },
  'goods-receipt': { scope: 'branch', docType: 'GRN', editable: false },
  retainer: { scope: 'org', docType: 'RET', editable: false },
  'payment-received': { scope: 'org', docType: 'RCPT', editable: false },
  'payment-made': { scope: 'org', docType: 'PAY', editable: false },
  bill: { scope: 'org', docType: 'BILL', editable: false },
  expense: { scope: 'org', docType: 'EXP', editable: false },
  journal: { scope: 'journal', docType: 'JE', editable: false },
} as const satisfies Record<string, NextKind>;
export type NextNumberKind = keyof typeof NEXT_NUMBER_KINDS;
export const NEXT_NUMBER_KIND_NAMES = Object.keys(NEXT_NUMBER_KINDS) as NextNumberKind[];

export interface NextNumber {
  kind: NextNumberKind;
  /** The number the next save will assign, as it will be printed (a journal: "#123"). */
  number: string;
  /** Whether the form may send a number of its own instead. */
  editable: boolean;
  /** 'branch' when the series depends on the branch chosen on the form. */
  scope: NextScope;
}

/**
 * The number the next document of this kind will be given, read without taking
 * it. `branchId` matters for the per-branch series, `voucherTypeId` for a
 * document raised under a voucher type, `date` for the financial year.
 */
export async function peekNextNumber(
  trx: Trx, orgId: number,
  input: { kind: NextNumberKind; branchId: number; date?: string; voucherTypeId?: number | null },
): Promise<NextNumber> {
  const k: NextKind = NEXT_NUMBER_KINDS[input.kind];
  const fy = fyLabelFor(input.date ?? new Date().toISOString().slice(0, 10));
  let number: string;
  if (k.scope === 'journal') {
    const row = await trx.selectFrom('sequences').select('next_value')
      .where('org_id', '=', orgId).where('name', '=', 'journal_entry').executeTakeFirst();
    number = `#${Number(row?.next_value ?? 1)}`;
  } else if (k.scope === 'org') {
    number = await peekOrgNumber(trx, orgId, k.docType, fy, k.docType);
  } else {
    const series = k.voucher && input.voucherTypeId
      ? await seriesFor(trx, orgId, k.voucher, input.voucherTypeId)
      : { docType: k.docType, prefix: k.docType };
    number = await peekNumber(trx, orgId, input.branchId, series.docType, fy, series.prefix);
  }
  return { kind: input.kind, number, editable: k.editable, scope: k.scope };
}
