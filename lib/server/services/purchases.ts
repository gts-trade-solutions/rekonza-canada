import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Purchase services: bills and expenses.
//
// The buy side carries three obligations the sell side does not, and each one
// changes the journal entry rather than just a field on the document:
//
//   * Input tax credit. GST paid on a purchase is normally an asset — money the
//     government owes back. But credit on some things is blocked outright under
//     Section 17(5), and on those the tax is not an asset at all; it becomes
//     part of what the thing cost. Claiming it anyway is an assessment finding.
//
//   * Reverse charge. On certain supplies the buyer owes the GST instead of the
//     seller. The bill then posts both sides — a liability for the tax we owe,
//     and the credit we can claim against it — so both appear in the return,
//     which is what the law wants. The liability goes to its own ledger, not to
//     output GST: reverse-charge tax must be paid in cash (Section 49(4)), so
//     input credit sitting in the same ledger would make it look settled.
//
//   * TDS. Tax deducted at source is withheld from the vendor and paid to the
//     government under a section code. The vendor is credited the full amount
//     and paid less; the difference is a liability, not a discount.
// ─────────────────────────────────────────────────────────────────────────────

import { sql, type Insertable } from 'kysely';
import type { Trx } from '../db';
import type { DB } from '../db-types';
import type { Paise, SupplyType } from '../../types';
import { computeLineTax, hsnRateOn, sumTax, totalTaxPaise } from '../../tax/gst';
import { caDefaultRate, caRateOptions, caSplit, OUTSIDE_CANADA } from '../../tax/canada';
import { taxProfile } from './tax-profile';
import { provinceProblem } from './canada-supply';
import { computeTds, parseSections } from '../../tax/tds';
import { hsnRateHistory, tdsRateOn } from '../tax/rates';
import { certificateRate } from '../tax/tds-certificates';
import { checkCashBalance, checkCashPayment } from './guards';
import { afterStockMoved, stockPurchaseAccount } from './stock-ledger';
import { voidReason, voidStamp } from './void-reason';
import { registrationOn } from './statutory';
import { findOrCreateBatch, type BatchInput } from './batches';
import { checkSerials, recordSerials } from './serials';
import { checkGodown } from './godowns';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { assertApproved, ruleFor, submitForApproval } from './approvals';
import { allocateOrgNumber, postEntry, reverseEntry, type DraftLine } from '../ledger/posting';
import { CODE, accountIds, requireAccount } from '../ledger/chart-of-accounts';
import { ApiError, badRequest, conflict, notFound } from '../http';
import { findBillDuplicates, guardSupplierInvoice, registerDuplicates } from './bill-duplicates';
import { atRate, foreignOf, fyLabelFor } from './sales';
import { removeLandedCost } from './landed-cost';
import { bankLineMatched, plain, recordDeletion, reverseForChange, unlinkDocument } from './doc-delete';
import { homeCurrency } from './tax-profile';
import { PART_XIII_RATE, partXiiiTax } from '../../tax/canada-t2';

export interface BillLineInput {
  itemId?: number | null;
  accountId?: number | null;
  description?: string | null;
  hsnSac?: string | null;
  qty: number;
  uqc?: string | null;
  /** Omit to use the item's purchase price. Required when there is no item. */
  ratePaise?: Paise;
  discountPct?: number;
  gstRatePct?: number;
  /** Omit to use the cess rate on the line's HSN code. */
  cessRatePct?: number;
  itcEligibility?: 'eligible' | 'ineligible' | 'capital_goods';
  /** A batch-tracked item: the batch bought, with the dates on the pack. */
  batch?: BatchInput | null;
  /** A serial-tracked item: the number of each piece, one per unit. */
  serials?: string[] | null;
}

export interface CreateBillInput {
  branchId: number;
  /** The godown the goods leave or enter; none is the branch's main one. */
  warehouseId?: number | null;
  /** The cost centre its income or expense belongs to. */
  costCentreId?: number | null;
  vendorId: number;
  vendorInvoiceNo: string;
  date: string;
  dueDate: string;
  lines: BillLineInput[];
  isRcm?: boolean;
  tdsSectionOverride?: string | null;
  notes?: string | null;
  sourcePoId?: number | null;
  sourceGrnId?: number | null;
  /** Index for index with `lines`: the order or receipt line each one came from. */
  lineSources?: ({ type: 'purchase_order' | 'goods_receipt'; id: number } | null)[];
  /** Priced in another currency (minor units), booked in rupees at `exchangeRate`. */
  currency?: string;
  exchangeRate?: number;
  /** Set by whoever raised the bill from an order or receipt; see three-way match. */
  match?: { status: 'matched' | 'exception'; note: string | null } | null;
  /** As on an invoice: a bill an approval rule catches is saved as a draft submitted for approval. */
  holdForApproval?: boolean;
  status?: 'draft' | 'open';
  /**
   * Why this is not a duplicate, when it looks like a bill already in the
   * books (bill-duplicates.ts): kept in the audit trail and on the Possible
   * duplicate bills register. Without it such a bill is refused.
   */
  duplicateReason?: string | null;
}

/**
 * What this vendor has been billed so far this financial year.
 *
 * TDS sections have annual thresholds — 194C is ₹1,00,000 across the year, not
 * per bill — so the deduction on today's bill depends on everything already
 * billed. Computing it from one invoice in isolation under-deducts, and the
 * shortfall is recovered from us with interest, not from the vendor.
 */
export async function vendorFyTaxable(
  trx: Trx,
  orgId: number,
  vendorId: number,
  onDate: string,
  /** The bill being edited: its old figures are not part of "so far". */
  excludeBillId?: number,
  /**
   * Only the bills this user recorded: the figure a person who sees only their
   * own records is shown on the vendor's page (own-records.ts). Never for the
   * deduction itself, which the law works out on everything billed.
   */
  createdBy?: number | null,
): Promise<Paise> {
  const fyStartYear = Number(onDate.slice(0, 4)) - (Number(onDate.slice(5, 7)) < 4 ? 1 : 0);
  const from = `${fyStartYear}-04-01`;
  const to = `${fyStartYear + 1}-03-31`;

  const { rows } = await sql<{ total: string }>`
    SELECT COALESCE(SUM(subtotal), 0) AS total
    FROM bills
    WHERE org_id = ${orgId} AND vendor_id = ${vendorId}
      AND status <> 'void' AND bill_date BETWEEN ${from} AND ${to}
      AND id <> ${excludeBillId ?? 0}
      ${createdBy != null ? sql`AND created_by_user_id = ${createdBy}` : sql``}
  `.execute(trx);

  return toPaiseFromSql(rows[0]?.total ?? '0');
}

export async function createBill(
  trx: Trx,
  orgId: number,
  userId: number | null,
  input: CreateBillInput,
  /**
   * Zoho's Edit (services/purchase-changes.ts): write the bill back over the
   * same row, keeping its number and self-invoice number, instead of a new one.
   * The caller has reversed its old entry and taken its old lines away.
   */
  opts: { replace?: { id: number; internalNo: string; selfInvoiceNo: string | null } } = {},
): Promise<{ id: number; internalNo: string; totalPaise: Paise; journalEntryId: number | null; heldForApproval: boolean; warnings: string[] }> {
  if (!input.lines.length) throw badRequest('A bill needs at least one line.');
  const home = await homeCurrency(trx, orgId);
  const fx = foreignOf(input, home);
  let fcSubtotal = 0;
  if (fx) {
    for (const l of input.lines) {
      if (l.ratePaise === undefined) throw badRequest('Give every line a price in the bill currency.');
      fcSubtotal += computeLineTax({ ratePaise: l.ratePaise, qty: l.qty, discountPct: l.discountPct ?? 0, gstRatePct: 0, supplyType: 'nil_or_exempt' }).taxable;
    }
    input = { ...input, lines: input.lines.map((l) => ({ ...l, ratePaise: atRate(l.ratePaise!, fx.rate) })) };
  }

  const branch = await trx
    .selectFrom('branches').select(['id', 'state_code'])
    .where('id', '=', input.branchId).where('org_id', '=', orgId).executeTakeFirst();
  if (!branch) throw notFound('That branch does not exist.');

  const vendor = await trx
    .selectFrom('contacts')
    .select(['id', 'display_name', 'state_code', 'gst_treatment', 'gstin', 'pan', 'pan_status', 'tds_section', 'ca_nr4_code', 'ca_nr4_rate'])
    .where('id', '=', input.vendorId).where('org_id', '=', orgId).executeTakeFirst();
  if (!vendor) throw notFound('That vendor does not exist.');
  // A supplier's bill number is entered once (bill-duplicates.ts): the second
  // time is refused by name, before anything is posted or paid, however the
  // number is written. (One that only looks like another is checked below,
  // once its total is known.)
  const twin = (await findBillDuplicates(trx, orgId, { vendorId: input.vendorId, vendorInvoiceNo: input.vendorInvoiceNo, excludeId: opts.replace?.id ?? null })).exact;
  if (twin) {
    throw new ApiError(409, `Bill ${input.vendorInvoiceNo.trim()} from ${twin.vendorName} is already in your books as ${twin.internalNo}, dated ${twin.date} (${twin.why}). ` +
      'A supplier\'s bill is entered once: open that one, or void it first if it was wrong.', 'duplicate_bill', { href: twin.href, twinId: twin.id, twinNo: twin.internalNo });
  }

  // A composition dealer cannot charge GST, so there is no tax on the bill and
  // nothing to claim — treating it as taxable would invent a credit.
  const isComposition = vendor.gst_treatment === 'registered_composition';
  // A Canadian company buys at its branch's province, at that province's taxes,
  // from a vendor registered for the GST/HST; a vendor abroad charges none on
  // the bill and an unregistered one charges none at all (canada-supply.ts).
  const profile = await taxProfile(trx, orgId);
  const canadian = profile.country === 'CA';
  const caAbroad = canadian && (vendor.gst_treatment === 'overseas' || vendor.state_code === OUTSIDE_CANADA);
  const supplyType: SupplyType = canadian
    ? (caAbroad ? 'ca_export' : vendor.gst_treatment === 'unregistered' ? 'nil_or_exempt' : 'ca_domestic')
    : isComposition
      ? 'nil_or_exempt'
      : vendor.state_code === branch.state_code
        ? 'intra'
        : 'inter';
  if (supplyType === 'ca_domestic') {
    const problem = provinceProblem(branch.state_code, 'The branch receiving the bill');
    if (problem) throw badRequest(problem);
  }
  const caAllowed = supplyType === 'ca_domestic' ? new Set(caRateOptions(branch.state_code, input.date).map((o) => o.ratePct)) : null;

  const itemIds = input.lines.map((l) => l.itemId).filter((x): x is number => !!x);
  const items = itemIds.length
    ? await trx
        .selectFrom('items')
        .select(['id', 'name', 'hsn_sac', 'uqc', 'gst_rate_pct', 'purchase_price', 'purchase_account_id', 'tax_pref', 'pst_exempt'])
        .where('org_id', '=', orgId).where('id', 'in', itemIds).execute()
    : [];
  const itemById = new Map(items.map((i) => [i.id, i]));

  // A supplier's bill can carry any code, approved by us or not — it is their
  // document — so the cess rate is looked up rather than validated.
  const lineCodes = input.lines
    .map((l) => l.hsnSac ?? (l.itemId ? itemById.get(l.itemId)?.hsn_sac : null))
    .filter((c): c is string => !!c);
  const [codeRows, history] = await Promise.all([
    lineCodes.length
      ? trx
          .selectFrom('hsn_codes').select(['code', 'gst_rate_pct', 'cess_rate_pct'])
          .where('org_id', '=', orgId).where('code', 'in', lineCodes).execute()
      : Promise.resolve([]),
    hsnRateHistory(trx, orgId),
  ]);
  const codeBy = new Map(codeRows.map((h) => [h.code, {
    gstRatePct: Number(h.gst_rate_pct),
    cessRatePct: Number(h.cess_rate_pct),
    rates: history.get(h.code),
  }]));

  // Only a regular registration takes input credit. A composition dealer, or a
  // business not registered, carries the tax as part of what it paid.
  const creditable = (await registrationOn(trx, orgId, input.date)) === 'regular';

  const computed = input.lines.map((l, idx) => {
    const item = l.itemId ? itemById.get(l.itemId) : undefined;
    if (l.itemId && !item) throw badRequest(`Line ${idx + 1} refers to an item that does not exist.`);
    if (l.qty <= 0) throw badRequest(`Line ${idx + 1} needs a quantity above zero.`);

    const ratePaise = l.ratePaise ?? (item ? toPaiseFromSql(item.purchase_price) : undefined);
    if (ratePaise === undefined) {
      throw badRequest(`Line ${idx + 1} needs a rate — there is no item to take one from.`);
    }

    const hsnSac = l.hsnSac ?? item?.hsn_sac ?? null;
    // An unstated rate is the one in force on the bill's date for its code,
    // when the code has dated rates, and the item's own rate otherwise.
    const code = hsnSac ? codeBy.get(hsnSac) : undefined;
    const dated = code?.rates?.length ? hsnRateOn(code, input.date) : null;
    let gstRatePct = isComposition ? 0 : (l.gstRatePct ?? dated?.gstRatePct
      ?? (item ? Number(item.gst_rate_pct) : code?.gstRatePct ?? 18));
    let cessRatePct = isComposition ? 0 : (l.cessRatePct ?? (code ? hsnRateOn(code, input.date).cessRatePct : 0));
    if (canadian) {
      // As a registered vendor in the branch's province charges it: the full
      // provincial rate on what the PST reaches (lib/tax/canada.ts).
      cessRatePct = 0;
      gstRatePct = supplyType !== 'ca_domestic' ? 0 : l.gstRatePct ?? caDefaultRate({
        province: branch.state_code, date: input.date, taxPref: item?.tax_pref ?? 'taxable', pstExempt: !!item?.pst_exempt,
        gstRegistered: true, provincialRegistrations: { [branch.state_code]: 'vendor' },
      });
      if (caAllowed && !caAllowed.has(gstRatePct)) {
        throw badRequest(`Line ${idx + 1}: ${gstRatePct}% is not a rate charged in ${branch.state_code}. Choose one of ${[...caAllowed].join('%, ')}%.`);
      }
    }
    const { taxable, tax, total } = computeLineTax({
      ratePaise,
      qty: l.qty,
      discountPct: l.discountPct ?? 0,
      gstRatePct,
      cessRatePct,
      supplyType,
      province: branch.state_code,
      date: input.date,
    });

    return {
      itemId: l.itemId ?? null,
      accountId: l.accountId ?? item?.purchase_account_id ?? null,
      description: l.description ?? item?.name ?? 'Purchase',
      hsnSac,
      qty: l.qty,
      uqc: l.uqc ?? item?.uqc ?? 'NOS',
      ratePaise,
      discountPct: l.discountPct ?? 0,
      gstRatePct,
      cessRatePct,
      taxable,
      tax,
      total,
      itcEligibility: creditable ? l.itcEligibility ?? 'eligible' : 'ineligible',
    };
  });

  const tax = sumTax(computed.map((c) => c.tax));
  const subtotal = tax.taxablePaise;

  // TDS is Indian. A Canadian company instead holds back Part XIII tax from a
  // non-resident's rent, royalty or fee (migration 142): 25% of the amount, or
  // the treaty rate on the vendor, under the vendor's NR4 income code.
  const nr4 = canadian && vendor.ca_nr4_code ? { code: vendor.ca_nr4_code, ratePct: vendor.ca_nr4_rate != null ? Number(vendor.ca_nr4_rate) : PART_XIII_RATE } : null;
  const sectionCode = canadian ? (nr4 ? `NR4-${nr4.code}` : undefined) : input.tdsSectionOverride ?? parseSections(vendor.tds_section)[0] ?? undefined;
  // A lower-deduction certificate covering this bill sets the rate, while its
  // amount lasts.
  const lower = canadian ? { ratePct: undefined } : await certificateRate(trx, orgId, input.vendorId, sectionCode, input.date, subtotal);
  // The rate in force on the bill's own date, from the book's rate table.
  const tds = canadian ? {
    applies: !!nr4, ratePct: nr4?.ratePct ?? 0, basePaise: nr4 ? subtotal : 0, tdsPaise: nr4 ? partXiiiTax(subtotal, nr4.ratePct) : 0,
    reason: nr4 ? `Part XIII tax at ${nr4.ratePct}% (NR4 code ${nr4.code})` : 'No withholding',
  } : computeTds({
    rate: sectionCode ? await tdsRateOn(trx, orgId, sectionCode, input.date) : null,
    // No PAN means the higher no-PAN rate; the PAN's fourth letter decides
    // whether an individual's lower contractor rate applies. A PAN found
    // inoperative (not linked to Aadhaar) counts as no PAN.
    pan: vendor.pan_status === 'inoperative' ? null : vendor.pan,
    billTaxable: subtotal,
    fyPaidSoFar: await vendorFyTaxable(trx, orgId, input.vendorId, input.date, opts.replace?.id),
    lowerRatePct: lower.ratePct,
  });

  // Under reverse charge the supplier does not charge tax, so the payable is
  // the taxable value alone; we account for the GST separately.
  const grossPayable = subtotal + (input.isRcm ? 0 : totalTaxPaise(tax));
  const totalPayable = grossPayable - tds.tdsPaise;

  // Our own reference for the vendor's bill, unique across the organisation
  // (uq_bill_internal). The vendor's own number is theirs and may repeat.
  // The same vendor and amount within a week under another number, or a near
  // twin of the number: saved only with a reason (bill-duplicates.ts). An edit
  // of a bill already saved with one keeps that reason unless a new one comes.
  let duplicateReason = input.duplicateReason?.trim() || null;
  if (!duplicateReason && opts.replace) {
    duplicateReason = (await trx.selectFrom('duplicate_reviews').select('entered_reason').where('org_id', '=', orgId)
      .where('doc_type', '=', 'bill').where('doc_id', '=', opts.replace.id).where('entered_reason', 'is not', null)
      .orderBy('id', 'desc').executeTakeFirst())?.entered_reason ?? null;
  }
  const twins = await guardSupplierInvoice(trx, orgId, {
    vendorId: input.vendorId, vendorInvoiceNo: input.vendorInvoiceNo, totalPaise: totalPayable, date: input.date,
    excludeId: opts.replace?.id ?? null, duplicateReason,
  });

  const held = !opts.replace && (input.status ?? 'open') !== 'draft' && !!input.holdForApproval
    && !!(await ruleFor(trx, orgId, 'bill', totalPayable));
  const status = held ? 'draft' : (input.status ?? 'open');
  const internalNo = opts.replace?.internalNo ?? await allocateOrgNumber(trx, orgId, 'BILL', fyLabelFor(input.date), 'BILL');
  // Reverse charge on a supply from someone without a GSTIN (unregistered, or
  // abroad) needs the buyer's own invoice for it: s.31(3)(f), Rule 47A.
  const selfInvoiceNo = input.isRcm && !vendor.gstin
    ? opts.replace?.selfInvoiceNo ?? await allocateOrgNumber(trx, orgId, 'RCM', fyLabelFor(input.date), 'RCM')
    : null;

  const values = {
      org_id: orgId,
      branch_id: input.branchId,
      cost_centre_id: input.costCentreId ?? null,
      warehouse_id: await checkGodown(trx, orgId, input.branchId, input.warehouseId),
      internal_no: internalNo,
      vendor_invoice_no: input.vendorInvoiceNo,
      vendor_id: input.vendorId,
      bill_date: input.date,
      due_date: input.dueDate,
      place_of_supply: caAbroad ? OUTSIDE_CANADA : branch.state_code,
      supply_type: supplyType,
      status,
      is_rcm: input.isRcm ? 1 : 0,
      self_invoice_no: selfInvoiceNo,
      subtotal: toSqlFromPaise(subtotal),
      cgst: toSqlFromPaise(tax.cgstPaise),
      sgst: toSqlFromPaise(tax.sgstPaise),
      igst: toSqlFromPaise(tax.igstPaise),
      cess: toSqlFromPaise(tax.cessPaise),
      tds_amount: toSqlFromPaise(tds.tdsPaise),
      tds_section: tds.applies ? (sectionCode ?? null) : null,
      tds_rate_pct: tds.applies ? String(tds.ratePct) : null,
      tds_lower_cert_id: tds.applies && lower.ratePct !== undefined ? lower.cert!.id : null,
      round_off: toSqlFromPaise(0),
      total: toSqlFromPaise(totalPayable),
      amount_paid: toSqlFromPaise(0),
      notes: input.notes ?? null,
      source_po_id: input.sourcePoId ?? null,
      source_grn_id: input.sourceGrnId ?? null,
      match_status: input.match?.status ?? 'not_required',
      match_note: input.match?.note ?? null,
      created_by_user_id: userId,
    } satisfies Insertable<DB['bills']>;
  let billId: number;
  if (opts.replace) {
    // In place: the money already paid on it, the order and receipt it came
    // from, its three-way match and its approval all stay as they were.
    const {
      org_id: _o, internal_no: _n, created_by_user_id: _c, amount_paid: _p,
      source_po_id: _po, source_grn_id: _grn, match_status: _ms, match_note: _mn, ...changed
    } = values;
    await trx.updateTable('bills')
      .set({ ...changed, journal_entry_id: null, currency: home, exchange_rate: '1', fc_subtotal: null, fc_total: null })
      .where('id', '=', opts.replace.id).where('org_id', '=', orgId).execute();
    billId = opts.replace.id;
  } else {
    billId = Number((await trx.insertInto('bills').values({ ...values, currency: home }).executeTakeFirstOrThrow()).insertId);
  }
  // A batch-tracked item names its batch on every purchase.
  const trackedBatches = new Set((await trx.selectFrom('items').select('id').where('org_id', '=', orgId)
    .where('track_batches', '=', 1).where('id', 'in', [0, ...input.lines.map((l) => l.itemId ?? 0)]).execute()).map((r) => r.id));
  const batchIds: (number | null)[] = [];
  for (const l of input.lines) {
    if (!l.itemId || !trackedBatches.has(l.itemId)) { batchIds.push(null); continue; }
    if (!l.batch?.batchNo?.trim()) throw badRequest('Give the batch number for each batch-tracked item.');
    batchIds.push(await findOrCreateBatch(trx, orgId, l.itemId, l.batch));
  }
  if (fx) {
    await trx.updateTable('bills').set({
      currency: fx.currency, exchange_rate: String(fx.rate), fc_subtotal: toSqlFromPaise(fcSubtotal),
      fc_total: toSqlFromPaise(fcSubtotal + Math.round((totalPayable - subtotal) / fx.rate)),
    }).where('id', '=', billId).execute();
  }

  await trx
    .insertInto('bill_lines')
    .values(
      computed.map((c, i) => ({
        org_id: orgId,
        bill_id: billId,
        source_line_type: input.lineSources?.[i]?.type ?? null,
        source_line_id: input.lineSources?.[i]?.id ?? null,
        line_no: i + 1,
        item_id: c.itemId,
        account_id: c.accountId,
        batch_id: batchIds[i] ?? null,
        description: c.description,
        hsn_sac: c.hsnSac,
        qty: c.qty,
        uqc: c.uqc,
        rate: toSqlFromPaise(c.ratePaise),
        discount_pct: c.discountPct,
        gst_rate_pct: c.gstRatePct,
        cess_rate_pct: c.cessRatePct,
        taxable: toSqlFromPaise(c.taxable),
        cgst: toSqlFromPaise(c.tax.cgstPaise),
        sgst: toSqlFromPaise(c.tax.sgstPaise),
        igst: toSqlFromPaise(c.tax.igstPaise),
        cess: toSqlFromPaise(c.tax.cessPaise),
        line_total: toSqlFromPaise(c.total),
        itc_eligibility: c.itcEligibility,
      })),
    )
    .execute();

  // The numbered pieces coming in. Goods that came on a receipt note were
  // numbered there; the bill only pays for them.
  const warnings: string[] = [];
  const lineIds = (await trx.selectFrom('bill_lines').select('id').where('bill_id', '=', billId).orderBy('line_no').execute()).map((r) => r.id);
  await recordSerials(trx, orgId, { type: 'bill', id: billId }, 1,
    input.lines.flatMap((l, i) => (input.lineSources?.[i]?.type === 'goods_receipt' ? [] : [{ lineId: lineIds[i] ?? null, itemId: l.itemId, qty: l.qty, serials: l.serials }])),
    { check: false, warnings: status !== 'draft' ? warnings : undefined });

  let journalEntryId: number | null = null;
  if (status !== 'draft') {
    journalEntryId = await postBill(trx, orgId, userId, billId);
  }
  if (held) await submitForApproval(trx, orgId, userId, 'bill', billId);

  if (twins.length) {
    await registerDuplicates(trx, orgId, userId, { type: 'bill', id: billId }, twins, duplicateReason);
    warnings.push(`Saved although it looks like ${twins.map((t) => `${t.internalNo} (${t.why})`).join('; ')}. It is on the Possible duplicate bills list for an accountant to clear.`);
  }
  return { id: billId, internalNo, totalPaise: totalPayable, journalEntryId, heldForApproval: held, warnings };
}

/** Build and post the bill's journal entry. */
export async function postBill(
  trx: Trx,
  orgId: number,
  userId: number | null,
  billId: number,
): Promise<number> {
  const bill = await trx
    .selectFrom('bills').selectAll()
    .where('id', '=', billId).where('org_id', '=', orgId).executeTakeFirst();
  if (!bill) throw notFound('Bill not found.');
  if (bill.journal_entry_id) return bill.journal_entry_id;
  // Maker and checker: a rule may want someone else to approve it first.
  await assertApproved(trx, orgId, 'bill', { ...bill, number: bill.internal_no });
  // A numbered piece cannot arrive twice.
  await checkSerials(trx, orgId, { type: 'bill', id: billId });

  const lines = await trx
    .selectFrom('bill_lines').selectAll().where('bill_id', '=', billId).orderBy('line_no').execute();

  const acc = await accountIds(trx, orgId);
  const p = toPaiseFromSql;
  const isRcm = !!bill.is_rcm;
  const draft: DraftLine[] = [];

  // Credit on capital goods is as claimable as on inputs (tracked under Rule 43);
  // only blocked (s.17(5)) and composition purchases carry their tax as cost.
  const claimable = (l: { itc_eligibility: string }) => l.itc_eligibility === 'eligible' || l.itc_eligibility === 'capital_goods';

  // On perpetual inventory a stock line goes to Inventory, not to an expense (stock-ledger.ts).
  const stock = await stockPurchaseAccount(trx, orgId, String(bill.bill_date).slice(0, 10), lines.map((l) => l.item_id));
  // A Canadian company recovers the GST and HST it pays as input tax credits
  // when it is registered for the GST/HST, and the QST as input tax refunds
  // when it is registered for the QST and bought in Quebec. A PST (BC, SK)
  // or Manitoba's RST is never recovered: it is part of what the purchase cost.
  const profile = await taxProfile(trx, orgId);
  const ca = profile.country === 'CA'
    ? { itc: profile.gstRegistered, itr: profile.gstRegistered && bill.place_of_supply === 'QC' && !!profile.provincialRegistrations.QC }
    : null;
  // A lease payment booked against the lease liability (services/leases.ts):
  // tax that is not claimed back is a cost of the lease, so it goes to rent,
  // not into the liability as if it repaid some of it.
  const lineAccounts = [...new Set(lines.map((l) => l.account_id).filter((x): x is number => !!x))];
  const leaseLiabilities = new Set(lineAccounts.length
    ? (await trx.selectFrom('accounts').select('id').where('org_id', '=', orgId).where('subtype', '=', 'lease').where('id', 'in', lineAccounts).execute()).map((a) => a.id)
    : []);
  const pushCost = (l: { account_id: number | null; description: string | null }, accountId: number, taxable: number, unclaimed: number, itemId: number | null) => {
    if (unclaimed && l.account_id && leaseLiabilities.has(l.account_id)) {
      draft.push({ accountId, debit: taxable, description: l.description, itemId });
      draft.push({ accountId: requireAccount(acc, CODE.RENT), debit: unclaimed, description: 'Sales tax on a lease payment, not claimed back' });
    } else {
      draft.push({ accountId, debit: taxable + unclaimed, description: l.description, itemId });
    }
  };
  for (const l of lines) {
    if (ca) {
      const expenseAccount = stock && l.item_id && stock.items.has(l.item_id) ? stock.accountId : l.account_id ?? requireAccount(acc, CODE.PURCHASES);
      const itemId = stock && l.item_id && stock.items.has(l.item_id) ? l.item_id : null;
      const recover = claimable(l) && ca.itc;
      const gst = p(l.cgst), hst = p(l.igst), prov = p(l.sgst);
      const provRecovered = recover && ca.itr;
      pushCost(l, expenseAccount, p(l.taxable), (recover ? 0 : gst + hst) + (provRecovered ? 0 : prov), itemId);
      if (recover && gst) draft.push({ accountId: requireAccount(acc, CODE.ITC_CGST), debit: gst });
      if (recover && hst) draft.push({ accountId: requireAccount(acc, CODE.ITC_IGST), debit: hst });
      if (provRecovered && prov) draft.push({ accountId: requireAccount(acc, CODE.ITC_SGST), debit: prov });
      continue;
    }
    const expenseAccount = stock && l.item_id && stock.items.has(l.item_id)
      ? stock.accountId
      : l.account_id ?? requireAccount(acc, CODE.PURCHASES);
    const lineTax = p(l.cgst) + p(l.sgst) + p(l.igst) + p(l.cess);
    // An Inventory line names its item, so the account is kept item by item (ledger/posting.ts).
    const itemId = stock && l.item_id && stock.items.has(l.item_id) ? l.item_id : null;

    if (claimable(l) && lineTax > 0 && !isRcm) {
      // Tax is recoverable, so it is an asset and stays out of the cost.
      draft.push({ accountId: expenseAccount, debit: p(l.taxable), description: l.description, itemId });
      if (p(l.cgst)) draft.push({ accountId: requireAccount(acc, CODE.ITC_CGST), debit: p(l.cgst) });
      if (p(l.sgst)) draft.push({ accountId: requireAccount(acc, CODE.ITC_SGST), debit: p(l.sgst) });
      if (p(l.igst)) draft.push({ accountId: requireAccount(acc, CODE.ITC_IGST), debit: p(l.igst) });
      if (p(l.cess)) draft.push({ accountId: requireAccount(acc, CODE.ITC_CESS), debit: p(l.cess) });
    } else {
      // Blocked credit, composition purchase, or reverse charge: the tax is not
      // recoverable here, so it is part of what the purchase cost. Reverse
      // charge on an eligible line is the exception: its credit is taken below.
      pushCost(l, expenseAccount, p(l.taxable), isRcm && claimable(l) ? 0 : lineTax, itemId);
    }
  }

  const tdsPaise = p(bill.tds_amount);
  if (tdsPaise > 0) {
    draft.push({
      // Part XIII tax held back from a non-resident (tds_section 'NR4-<code>') has a payable of its own.
      accountId: requireAccount(acc, bill.tds_section?.startsWith('NR4-') ? CODE.TCS_PAYABLE : CODE.TDS_PAYABLE),
      credit: tdsPaise,
      description: bill.tds_section?.startsWith('NR4-') ? `Part XIII tax withheld (NR4 code ${bill.tds_section.slice(4)})` : `TDS ${bill.tds_section ?? ''} withheld`.trim(),
    });
  }

  draft.push({
    accountId: requireAccount(acc, CODE.AP),
    credit: p(bill.total),
    contactId: bill.vendor_id,
    description: `${bill.internal_no} — ${bill.vendor_invoice_no}`,
  });

  // Reverse charge posts both halves: the liability we now owe, and the credit
  // we may claim against it. Both appear in the return. The liability is kept
  // apart from output GST because it has to be paid in cash: netting it against
  // input credit in one ledger would show tax as settled that is still due.
  // Credit is taken only on lines that are eligible for it: blocked items, and
  // every line of a composition dealer, carry the tax as cost instead (above).
  if (isRcm) {
    const eligible = lines.filter(claimable);
    const sum = (k: 'cgst' | 'sgst' | 'igst' | 'cess') => eligible.reduce((t, l) => t + p(l[k]), 0);
    const heads: [string, Paise][] = [
      [CODE.ITC_CGST, sum('cgst')],
      [CODE.ITC_SGST, sum('sgst')],
      [CODE.ITC_IGST, sum('igst')],
      [CODE.ITC_CESS, sum('cess')],
    ];
    for (const [itcCode, amount] of heads) {
      if (amount <= 0) continue;
      draft.push({ accountId: requireAccount(acc, itcCode), debit: amount, description: 'Reverse charge — input credit' });
    }
    const owed = lines.reduce((t, l) => t + p(l.cgst) + p(l.sgst) + p(l.igst) + p(l.cess), 0);
    if (owed > 0) {
      draft.push({ accountId: requireAccount(acc, CODE.RCM_PAYABLE), credit: owed, description: 'Reverse charge — tax payable' });
    }
  }

  const entry = await postEntry(trx, {
    orgId,
    branchId: bill.branch_id,
    date: bill.bill_date,
    memo: `Bill ${bill.internal_no} (${bill.vendor_invoice_no})`,
    sourceType: 'bill',
    sourceId: billId,
    userId,
    module: 'purchases',
    costCentreId: bill.cost_centre_id,
    lines: draft,
  });

  await trx
    .updateTable('bills')
    .set({ journal_entry_id: entry.id, status: bill.status === 'draft' ? 'open' : bill.status })
    .where('id', '=', billId)
    .execute();

  // A bill dated before later sales changes what those sales cost under FIFO
  // (or the year's average): the difference is posted as a cost variance, with
  // this bill named as the reason (stock-ledger.ts syncStockLedger).
  if (stock) {
    const day = String(bill.bill_date).slice(0, 10);
    await afterStockMoved(trx, orgId, userId, day, `bill ${bill.internal_no} (${bill.vendor_invoice_no}) dated ${day} changes the cost of stock from that day`);
  }

  return entry.id;
}

export async function voidBill(
  trx: Trx,
  orgId: number,
  userId: number | null,
  billId: number,
  reason?: string,
): Promise<void> {
  const bill = await trx
    .selectFrom('bills').select(['id', 'internal_no', 'status', 'journal_entry_id', 'amount_paid', 'bill_date'])
    .where('id', '=', billId).where('org_id', '=', orgId).executeTakeFirst();
  if (!bill) throw notFound('Bill not found.');
  if (bill.status === 'void') throw new ApiError(409, 'That bill is already void.', 'conflict');
  if (toPaiseFromSql(bill.amount_paid) > 0) {
    throw new ApiError(
      409,
      `Bill ${bill.internal_no} has payments against it. Remove them first, or raise a vendor credit — ` +
        'voiding it would leave the payment pointing at nothing.',
      'has_payments',
    );
  }

  const why = voidReason(reason);
  if (bill.journal_entry_id) {
    await reverseEntry(trx, orgId, bill.journal_entry_id, {
      memo: `Void of bill ${bill.internal_no} — ${why}`,
      userId,
      module: 'purchases',
    });
  }

  // Landed cost it carried, or gave: off the goods, and out of Inventory on a perpetual book.
  const landed = await trx.selectFrom('landed_costs').select('id').where('org_id', '=', orgId)
    .where((eb) => eb.or([eb('goods_bill_id', '=', billId), eb('charge_bill_id', '=', billId)])).execute();
  for (const l of landed) await removeLandedCost(trx, orgId, userId, l.id);

  await trx
    .updateTable('bills').set({ status: 'void', ...voidStamp(why, userId) })
    .where('id', '=', billId).execute();
  // Its goods leave the FIFO layers: what later sales cost may change with them.
  const voidDay = String(bill.bill_date).slice(0, 10);
  await afterStockMoved(trx, orgId, userId, voidDay, `bill ${bill.internal_no} voided`);
}

// ── Expenses ─────────────────────────────────────────────────────────────────

export interface CreateExpenseInput {
  branchId: number;
  /** The cost centre its income or expense belongs to. */
  costCentreId?: number | null;
  date: string;
  accountId: number;
  paidThroughBankAccountId: number;
  amountPaise: Paise;
  gstRatePct?: number;
  vendorId?: number | null;
  itcEligibility?: 'eligible' | 'ineligible' | 'capital_goods';
  isBillable?: boolean;
  /** Who a billable expense is re-charged to; a project's customer when it is booked to a project. */
  billableCustomerId?: number | null;
  /** The project it is a cost of (services/projects.ts). */
  projectId?: number | null;
  reference?: string | null;
  /** Why this is not a duplicate of a supplier invoice already in the books (bill-duplicates.ts). */
  duplicateReason?: string | null;
  notes?: string | null;
  /**
   * A journey claimed by the kilometre: the amount is the distance times the
   * rate, and there is no GST in it, because nobody charged any.
   */
  mileage?: { km: number; ratePaise: Paise } | null;
}

/**
 * An expense is money already spent, with no vendor bill to settle later.
 *
 *   Dr Expense account   what it cost
 *   Dr Input GST         if the credit is claimable
 *     Cr Bank or card    the money that left
 *     Cr Part XIII tax   held back from a non-resident (Canada), when any
 *
 * There is no payable in between, which is the whole difference from a bill.
 */
export async function createExpense(
  trx: Trx,
  orgId: number,
  userId: number | null,
  input: CreateExpenseInput,
  /** Rewrite this expense in place (updateExpense): same row, same number. */
  opts: { replace?: { id: number; number: string } } = {},
): Promise<{ id: number; number: string; totalPaise: Paise; journalEntryId: number; warnings?: string[] }> {
  if (input.mileage) {
    const { km, ratePaise } = input.mileage;
    if (!(km > 0) || !(ratePaise > 0)) throw badRequest('Give the distance in kilometres and the rate a kilometre.');
    input = { ...input, amountPaise: Math.round(km * ratePaise), gstRatePct: 0 };
  }
  if (input.amountPaise <= 0) throw badRequest('An expense needs an amount above zero.');
  // An expense with the supplier's invoice number as its reference is that
  // invoice booked: the same number from the same vendor again (as a bill or
  // another expense) is refused, and one that only looks like another needs a
  // reason, exactly as for a bill (bill-duplicates.ts).
  const expenseTwins = input.vendorId && input.reference?.trim()
    ? await guardSupplierInvoice(trx, orgId, {
        vendorId: input.vendorId, vendorInvoiceNo: input.reference, totalPaise: input.amountPaise, date: input.date,
        excludeExpenseId: opts.replace?.id ?? null, duplicateReason: input.duplicateReason,
      })
    : [];
  // A cost of a project, and re-charged to its customer when billable.
  let billTo = input.isBillable ? input.billableCustomerId ?? null : null;
  if (input.projectId) {
    const project = await trx.selectFrom('projects').select(['customer_id']).where('id', '=', input.projectId).where('org_id', '=', orgId).executeTakeFirst();
    if (!project) throw notFound('That project does not exist.');
    if (input.isBillable) {
      if (billTo && billTo !== project.customer_id) throw badRequest("A project's expense is re-charged to the project's customer.");
      billTo = project.customer_id;
    }
  }
  if (input.isBillable && !billTo) throw badRequest('Say which customer the expense is re-charged to.');

  const bank = await trx
    .selectFrom('bank_accounts').select(['id', 'name', 'ledger_account_id', 'kind'])
    .where('id', '=', input.paidThroughBankAccountId).where('org_id', '=', orgId).executeTakeFirst();
  if (!bank) throw notFound('That account does not exist.');

  // Section 40A(3): an expense paid in cash above the day's limit is not deductible.
  const warnings: string[] = [];
  if (bank.kind === 'cash') {
    await checkCashPayment(trx, orgId, input.vendorId ?? null, input.date, input.amountPaise, warnings);
    // Paid out of cash that is not in hand (guards.ts); an edit is measured without its old self.
    await checkCashBalance(trx, orgId, bank.id, input.date, input.amountPaise, warnings,
      opts.replace ? { sourceTypes: ['expense'], sourceId: opts.replace.id } : null);
  }

  const expenseAccount = await trx
    .selectFrom('accounts').select(['id', 'name'])
    .where('id', '=', input.accountId).where('org_id', '=', orgId).executeTakeFirst();
  if (!expenseAccount) throw notFound('That expense account does not exist.');

  const rate = input.gstRatePct ?? 0;
  // The amount entered is what was actually paid, so any GST inside it is
  // extracted rather than added — a ₹1,180 fuel bill at 18% is ₹1,000 of fuel.
  const taxable = rate > 0 ? Math.round((input.amountPaise * 100) / (100 + rate)) : input.amountPaise;
  const taxTotal = input.amountPaise - taxable;

  const branch = await trx
    .selectFrom('branches').select(['state_code'])
    .where('id', '=', input.branchId).where('org_id', '=', orgId).executeTakeFirst();
  if (!branch) throw notFound('That branch does not exist.');

  // Expenses are paid where we are, so the tax splits between centre and state.
  // In Canada, by the branch's province: GST, HST or GST and PST/QST, with
  // whatever rounding is left on the provincial or harmonized part.
  const profile = await taxProfile(trx, orgId);
  const caProvince = profile.country === 'CA' ? branch.state_code : null;
  let cgst: number, sgst: number, igst = 0;
  if (caProvince) {
    if (rate > 0) {
      const problem = provinceProblem(caProvince, 'The branch');
      if (problem) throw badRequest(problem);
      const options = caRateOptions(caProvince, input.date).map((o) => o.ratePct);
      if (!options.includes(rate)) throw badRequest(`${rate}% is not a rate charged in ${caProvince}. Choose one of ${options.join('%, ')}%.`);
    }
    const split = caSplit(caProvince, input.date, rate);
    cgst = split.gstPct ? Math.round((taxable * split.gstPct) / 100) : 0;
    if (split.hstPct) { igst = taxTotal - cgst; sgst = 0; } else { sgst = taxTotal - cgst; }
  } else {
    const half = Math.round(taxTotal / 2);
    cgst = half;
    sgst = taxTotal - half;
  }

  // A Canadian company paying a non-resident's rent, royalty or fee holds back
  // Part XIII tax, as on a bill (migration 153): 25% of the amount before
  // sales tax, or the treaty rate on the vendor, under its NR4 income code. The
  // non-resident is paid the rest; the tax is owed to the CRA by the 15th of
  // the next month and goes on their NR4 slip.
  let nr4: { code: string; ratePct: number } | null = null;
  if (caProvince && input.vendorId) {
    const v = await trx.selectFrom('contacts').select(['ca_nr4_code', 'ca_nr4_rate']).where('id', '=', input.vendorId).where('org_id', '=', orgId).executeTakeFirst();
    if (v?.ca_nr4_code) nr4 = { code: v.ca_nr4_code, ratePct: v.ca_nr4_rate != null ? Number(v.ca_nr4_rate) : PART_XIII_RATE };
  }
  const partXiii = nr4 ? partXiiiTax(taxable, nr4.ratePct) : 0;

  const number = opts.replace?.number ?? await allocateOrgNumber(trx, orgId, 'EXP', fyLabelFor(input.date), 'EXP');

  const itcEligibility = (await registrationOn(trx, orgId, input.date)) === 'regular' ? input.itcEligibility ?? 'eligible' : 'ineligible';
  const eligible = itcEligibility === 'eligible' || itcEligibility === 'capital_goods';

  const expenseValues = {
      org_id: orgId,
      branch_id: input.branchId,
      cost_centre_id: input.costCentreId ?? null,
      number,
      expense_date: input.date,
      account_id: input.accountId,
      vendor_id: input.vendorId ?? null,
      paid_through_bank_account_id: input.paidThroughBankAccountId,
      amount: toSqlFromPaise(taxable),
      gst_rate_pct: rate,
      cgst: toSqlFromPaise(eligible || caProvince ? cgst : 0),
      sgst: toSqlFromPaise(eligible || caProvince ? sgst : 0),
      igst: toSqlFromPaise(caProvince ? igst : 0),
      total: toSqlFromPaise(input.amountPaise),
      itc_eligibility: itcEligibility,
      is_billable: input.isBillable ? 1 : 0,
      billable_customer_id: billTo,
      project_id: input.projectId ?? null,
      reference: input.reference ?? null,
      notes: input.notes ?? null,
      mileage_km: input.mileage ? String(input.mileage.km) : null,
      mileage_rate: input.mileage ? toSqlFromPaise(input.mileage.ratePaise) : null,
      tds_section: nr4 ? `NR4-${nr4.code}` : null,
      tds_rate_pct: nr4 ? String(nr4.ratePct) : null,
      tds_amount: toSqlFromPaise(partXiii),
      status: 'recorded' as const,
      created_by_user_id: userId,
    };
  let expenseId: number;
  if (opts.replace) {
    const { org_id: _o, number: _n, created_by_user_id: _c, ...changed } = expenseValues;
    await trx.updateTable('expenses').set({ ...changed, gst_rate_pct: String(changed.gst_rate_pct), journal_entry_id: null }).where('id', '=', opts.replace.id).where('org_id', '=', orgId).execute();
    expenseId = opts.replace.id;
  } else {
    expenseId = Number((await trx.insertInto('expenses').values(expenseValues).executeTakeFirstOrThrow()).insertId);
  }

  const acc = await accountIds(trx, orgId);
  const draft: DraftLine[] = [];

  if (caProvince) {
    // GST/HST recovered when registered; the QST when registered for it in
    // Quebec; a PST or RST is part of the cost (as on a bill, postBill).
    const recover = eligible && profile.gstRegistered;
    const provRecovered = recover && caProvince === 'QC' && !!profile.provincialRegistrations.QC;
    draft.push({ accountId: input.accountId, debit: taxable + (recover ? 0 : cgst + igst) + (provRecovered ? 0 : sgst), description: input.notes ?? expenseAccount.name });
    if (recover && cgst) draft.push({ accountId: requireAccount(acc, CODE.ITC_CGST), debit: cgst });
    if (recover && igst) draft.push({ accountId: requireAccount(acc, CODE.ITC_IGST), debit: igst });
    if (provRecovered && sgst) draft.push({ accountId: requireAccount(acc, CODE.ITC_SGST), debit: sgst });
  } else if (eligible && taxTotal > 0) {
    draft.push({ accountId: input.accountId, debit: taxable, description: input.notes ?? expenseAccount.name });
    if (cgst) draft.push({ accountId: requireAccount(acc, CODE.ITC_CGST), debit: cgst });
    if (sgst) draft.push({ accountId: requireAccount(acc, CODE.ITC_SGST), debit: sgst });
  } else {
    // Credit not claimable, so the tax is part of the cost.
    draft.push({
      accountId: input.accountId,
      debit: input.amountPaise,
      description: input.notes ?? expenseAccount.name,
    });
  }

  draft.push({
    accountId: bank.ledger_account_id,
    credit: input.amountPaise - partXiii,
    contactId: input.vendorId ?? null,
    description: `Paid from ${bank.name}`,
  });
  if (partXiii > 0) {
    draft.push({
      accountId: requireAccount(acc, CODE.TCS_PAYABLE), credit: partXiii, contactId: input.vendorId ?? null,
      description: `Part XIII tax withheld (NR4 code ${nr4!.code})`,
    });
    warnings.push(`Part XIII tax of ${(partXiii / 100).toFixed(2)} held back at ${nr4!.ratePct}% (NR4 code ${nr4!.code}); the non-resident is paid the rest.`);
  }

  const entry = await postEntry(trx, {
    orgId,
    branchId: input.branchId,
    date: input.date,
    memo: `Expense ${number} — ${expenseAccount.name}`,
    sourceType: 'expense',
    sourceId: expenseId,
    costCentreId: input.costCentreId ?? null,
    userId,
    module: 'purchases',
    lines: draft,
  });

  await trx
    .updateTable('expenses').set({ journal_entry_id: entry.id })
    .where('id', '=', expenseId).execute();

  if (expenseTwins.length) await registerDuplicates(trx, orgId, userId, { type: 'expense', id: expenseId }, expenseTwins, input.duplicateReason ?? null);
  return { id: expenseId, number, totalPaise: input.amountPaise, journalEntryId: entry.id, warnings };
}


// ── Edit and delete an expense, as Zoho Books has them ───────────────────────

async function expenseBlocker(trx: Trx, orgId: number, e: { id: number; number: string; status: string; billed_invoice_id: number | null; journal_entry_id: number | null }) {
  if (e.status === 'void') return `${e.number} is void.`;
  if (e.billed_invoice_id) {
    const inv = await trx.selectFrom('invoices').select('number').where('id', '=', e.billed_invoice_id).executeTakeFirst();
    return `${e.number} has been re-charged to the customer on ${inv?.number ?? 'an invoice'}. Take it off that invoice first.`;
  }
  if (await bankLineMatched(trx, orgId, 'expense', e.id) || (e.journal_entry_id && await bankLineMatched(trx, orgId, 'journal_entry', e.journal_entry_id))) {
    return `${e.number} is matched to a bank statement line. Unmatch it in Banking first.`;
  }
  return null;
}

/** Edit an expense, as Zoho Books' Edit: its entry is reversed and it is recorded again in place. */
export async function updateExpense(trx: Trx, orgId: number, userId: number | null, expenseId: number, input: CreateExpenseInput) {
  const e = await trx.selectFrom('expenses').select(['id', 'number', 'status', 'billed_invoice_id', 'journal_entry_id'])
    .where('id', '=', expenseId).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
  if (!e) throw notFound('Expense not found.');
  const blocked = await expenseBlocker(trx, orgId, e);
  if (blocked) throw new ApiError(409, blocked, 'locked_document');
  const before = plain(await trx.selectFrom('expenses').selectAll().where('id', '=', expenseId).executeTakeFirstOrThrow());
  await reverseForChange(trx, orgId, e.journal_entry_id, { memo: `Expense ${e.number} edited: the entry as it was, reversed`, userId, module: 'purchases' });
  const made = await createExpense(trx, orgId, userId, input, { replace: { id: expenseId, number: e.number } });
  // The record as it now stands, beside the one before: the audit trail writes the field-by-field edit log from the two.
  return { ...made, before, after: plain(await trx.selectFrom('expenses').selectAll().where('id', '=', expenseId).executeTakeFirstOrThrow()) };
}

/** Delete an expense, as Zoho Books' Delete: its entry is reversed and the record of it kept (migration 118). */
export async function deleteExpense(trx: Trx, orgId: number, userId: number | null, expenseId: number, reason?: string | null) {
  const e = await trx.selectFrom('expenses').selectAll().where('id', '=', expenseId).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
  if (!e) throw notFound('Expense not found.');
  const blocked = e.status === 'void' ? null : await expenseBlocker(trx, orgId, e);
  if (blocked) throw new ApiError(409, blocked, 'locked_document');
  const reversal = e.status === 'void' ? null
    : await reverseForChange(trx, orgId, e.journal_entry_id, { memo: `Expense ${e.number} deleted`, userId, module: 'purchases' });
  await unlinkDocument(trx, orgId, 'expense', expenseId);
  await recordDeletion(trx, {
    orgId, userId, docType: 'expense', docId: expenseId, number: e.number, date: String(e.expense_date).slice(0, 10),
    totalPaise: toPaiseFromSql(e.total), contactId: e.vendor_id, branchId: e.branch_id,
    journalEntryId: e.journal_entry_id, reversalEntryId: reversal, reason, snapshot: { expense: plain(e) },
  });
  await trx.deleteFrom('expenses').where('id', '=', expenseId).where('org_id', '=', orgId).execute();
  return { number: e.number };
}
