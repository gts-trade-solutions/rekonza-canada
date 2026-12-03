import 'server-only';
import { checkHsnCode } from '../../tax/hsn';
import { getPolicies } from './org-settings';

// ─────────────────────────────────────────────────────────────────────────────
// Costing a document's lines.
//
// An estimate, a sales order, an invoice and a credit note all price their
// lines identically: resolve the item, check the HSN, apply the discount, work
// out the tax from the supply type. Only what happens afterwards differs — an
// invoice posts to the ledger, an estimate does not.
//
// So the arithmetic lives here once. Two copies would eventually disagree, and
// a quote that does not match the invoice raised from it is the kind of bug a
// customer finds before you do.
// ─────────────────────────────────────────────────────────────────────────────

import type { Trx } from '../db';
import type { DocTaxBreakup, Paise, SupplyKind, SupplyType } from '../../types';
import { computeLineTax, hsnRateOn, sumTax } from '../../tax/gst';
import { toPaiseFromSql } from '../money-sql';
import { badRequest } from '../http';
import { hsnRateHistory } from '../tax/rates';
import { caDefaultRate, caRateOptions } from '../../tax/canada';
import { taxProfile } from './tax-profile';

export interface DocumentLineInput {
  itemId?: number | null;
  description?: string | null;
  hsnSac?: string | null;
  qty: number;
  uqc?: string | null;
  /** Omit to use the item's catalogue price. Required when there is no item. */
  ratePaise?: Paise;
  discountPct?: number;
  gstRatePct?: number;
  /** Omit to use the cess rate on the line's HSN code. */
  cessRatePct?: number;
  /**
   * Invoices only: the account the line's value is credited to instead of
   * Sales — another income head, or Asset Disposal Clearing for an asset sold.
   */
  accountId?: number | null;
  /** A batch-tracked item: the batch sold. Left out, the first to expire with stock is taken. */
  batchId?: number | null;
  /** A serial-tracked item: the number of each piece, one per unit. */
  serials?: string[] | null;
}

export interface CostedLine {
  itemId: number | null;
  description: string | null;
  hsnSac: string | null;
  qty: number;
  uqc: string;
  ratePaise: Paise;
  discountPct: number;
  gstRatePct: number;
  cessRatePct: number;
  taxable: Paise;
  tax: DocTaxBreakup;
  total: Paise;
  /** 'goods' or 'service', from the item or the code — 99xx is always a service. */
  kind: 'goods' | 'service';
}

export interface CostedDocument {
  lines: CostedLine[];
  tax: DocTaxBreakup;
  supplyKind: SupplyKind;
  /** A sale through a marketplace that collects the tax itself: the tax it collects, not charged here (migration 147). */
  marketplaceTaxPaise?: Paise;
}

/**
 * Price a document's lines against the catalogue, the approved HSN list and the
 * supply type.
 *
 * `priceField` decides which side of the catalogue an unpriced line falls back
 * to: what we sell it for, or what we pay for it.
 *
 * A line that names no rate takes the one in force on the document's `date`
 * for its HSN code, when the code has dated rates, and the item's own rate
 * otherwise. A rate the caller names is used as given.
 */
export async function costLines(
  trx: Trx,
  orgId: number,
  supplyType: SupplyType,
  lines: DocumentLineInput[],
  priceField: 'sale_price' | 'purchase_price' = 'sale_price',
  date?: string,
  /** A Canadian document (ca_domestic): the province its tax is for — its place of supply. */
  province?: string | null,
  /** A Canadian sale through a marketplace that collects the provincial tax, or all of it, itself. */
  marketplace?: 'provincial' | 'all' | null,
): Promise<CostedDocument> {
  if (!lines.length) throw badRequest('A document needs at least one line.');

  // Resolve every item in one query rather than one per line.
  const itemIds = lines.map((l) => l.itemId).filter((x): x is number => !!x);
  const items = itemIds.length
    ? await trx
        .selectFrom('items')
        .select(['id', 'name', 'kind', 'hsn_sac', 'uqc', 'gst_rate_pct', 'sale_price', 'purchase_price', 'tax_pref', 'pst_exempt'])
        .where('org_id', '=', orgId)
        .where('id', 'in', itemIds)
        .execute()
    : [];
  const itemById = new Map(items.map((i) => [i.id, i]));

  // Any properly formed HSN/SAC of the digits the business prints may reach a
  // line, as in Zoho (Settings → Items); a malformed one is stopped here, on the
  // server, because one bad code bounces the whole GSTR-1. The saved codes
  // (Settings → HSN and SAC codes) still lend a line their rate and cess.
  const [approved, history, policies] = await Promise.all([
    trx
      .selectFrom('hsn_codes')
      .select(['code', 'kind', 'gst_rate_pct', 'cess_rate_pct'])
      .where('org_id', '=', orgId)
      .where('is_active', '=', 1)
      .execute(),
    hsnRateHistory(trx, orgId),
    getPolicies(trx, orgId),
  ]);
  // Cess is decided by what the goods are, so it lives on the code, not the item.
  const codeBy = new Map(approved.map((h) => [h.code, {
    gstRatePct: Number(h.gst_rate_pct),
    cessRatePct: Number(h.cess_rate_pct),
    rates: history.get(h.code),
  }]));

  // A Canadian company's line is taxed by the province, not by its item's GST
  // rate: the item says only whether it is taxable, zero-rated or exempt, and
  // whether a provincial sales tax reaches it (lib/tax/canada.ts).
  const canadian = supplyType === 'ca_domestic' || supplyType === 'ca_export';
  const day = date ?? new Date().toISOString().slice(0, 10);
  const profile = supplyType === 'ca_domestic' ? await taxProfile(trx, orgId) : null;
  if (supplyType === 'ca_domestic' && !province) throw badRequest('Say which province the supply is made in.');
  const allowed = supplyType === 'ca_domestic' ? new Set(caRateOptions(province!, day).map((o) => o.ratePct)) : null;

  let marketplaceTax = 0;
  const costed = lines.map((l, idx) => {
    const item = l.itemId ? itemById.get(l.itemId) : undefined;
    if (l.itemId && !item) throw badRequest(`Line ${idx + 1} refers to an item that does not exist.`);

    const hsn = l.hsnSac ?? item?.hsn_sac ?? null;
    if (hsn) {
      const check = checkHsnCode(hsn, { digits: policies.hsn.digits });
      if (!check.ok) throw badRequest(`Line ${idx + 1}: ${check.problem}`);
    }
    if (l.qty <= 0) throw badRequest(`Line ${idx + 1} needs a quantity above zero.`);

    // An unpriced line takes the catalogue price. Without an item there is
    // nothing to fall back to, so the caller has to say what it is worth.
    const ratePaise = l.ratePaise ?? (item ? toPaiseFromSql(item[priceField]) : undefined);
    if (ratePaise === undefined) {
      throw badRequest(`Line ${idx + 1} needs a rate — there is no item to take one from.`);
    }

    const code = hsn ? codeBy.get(hsn) : undefined;
    const dated = code?.rates?.length ? hsnRateOn(code, date) : null;
    // Named rate, then the code's rate on the date, then the item's own, then
    // the code's current rate for a line with a code and no item.
    let gstRatePct = l.gstRatePct ?? dated?.gstRatePct
      ?? (item ? Number(item.gst_rate_pct) : code?.gstRatePct ?? 0);
    let cessRatePct = l.cessRatePct ?? (code ? hsnRateOn(code, date).cessRatePct : 0);
    if (canadian) {
      cessRatePct = 0;
      if (supplyType === 'ca_export') gstRatePct = 0;
      else {
        // A sale is charged as this company is registered to charge; a
        // purchase as a registered vendor in that province charges it.
        const buying = priceField === 'purchase_price';
        const rateOpts = {
          province: province!, date: day, taxPref: item?.tax_pref ?? 'taxable', pstExempt: !!item?.pst_exempt,
          gstRegistered: buying || profile!.gstRegistered,
          provincialRegistrations: buying ? { [province!]: 'vendor' } : profile!.provincialRegistrations,
        };
        const market = buying ? null : marketplace ?? null;
        const want = caDefaultRate({ ...rateOpts, marketplaceCollects: market });
        gstRatePct = l.gstRatePct ?? want;
        if (!allowed!.has(gstRatePct)) {
          throw badRequest(`Line ${idx + 1}: ${gstRatePct}% is not a rate charged in ${province}. Choose one of ${[...allowed!].join('%, ')}%.`);
        }
        if (market) {
          // What the marketplace collects is not charged again here.
          const most = caDefaultRate({ ...rateOpts, taxPref: 'taxable', pstExempt: false, marketplaceCollects: market });
          if (gstRatePct > most) {
            throw badRequest(`Line ${idx + 1}: the marketplace collects ${market === 'all' ? 'all the sales tax' : 'the provincial sales tax'} on this sale, so the line is charged at most ${most}%.`);
          }
          // The tax it collects instead: the full rate's tax less what this line charges.
          if (gstRatePct === want) {
            const full = caDefaultRate(rateOpts);
            const at = (pct: number) => computeLineTax({ ratePaise, qty: l.qty, discountPct: l.discountPct ?? 0, gstRatePct: pct, cessRatePct: 0, supplyType, province, date: day }).total;
            marketplaceTax += Math.max(0, at(full) - at(want));
          }
        }
      }
    }
    const { taxable, tax, total } = computeLineTax({
      ratePaise,
      qty: l.qty,
      discountPct: l.discountPct ?? 0,
      gstRatePct,
      cessRatePct,
      supplyType,
      province,
      date: day,
    });

    return {
      itemId: l.itemId ?? null,
      description: l.description ?? item?.name ?? null,
      hsnSac: hsn,
      qty: l.qty,
      uqc: l.uqc ?? item?.uqc ?? 'NOS',
      ratePaise,
      discountPct: l.discountPct ?? 0,
      gstRatePct,
      cessRatePct,
      taxable,
      tax,
      total,
      kind: (item ? (item.kind === 'service' ? 'service' : 'goods') : hsn?.startsWith('99') ? 'service' : 'goods') as
        'goods' | 'service',
    };
  });

  const kinds = new Set(costed.map((c) => c.kind));

  return {
    lines: costed,
    tax: sumTax(costed.map((c) => c.tax)),
    supplyKind: kinds.size > 1 ? 'both' : kinds.has('service') ? 'service' : 'goods',
    ...(marketplace ? { marketplaceTaxPaise: marketplaceTax } : {}),
  };
}
