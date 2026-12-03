import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// A Canadian company's sale: where it is made, what kind of supply it is, and
// its lines priced with the province's taxes (lib/tax/canada.ts).
//
//   * The place of supply is the province the goods are delivered to, or the
//     customer's province for a service, as the GST/HST place-of-supply rules
//     have it; a ship-to outside Canada, or a customer abroad, makes it an
//     export, zero-rated (Excise Tax Act Schedule VI, Part V).
//   * A company not registered for the GST/HST (a small supplier) charges no
//     tax at all.
//
// The Indian options an invoice can carry — an export under a Letter of
// Undertaking, a bill of supply, reverse charge, an e-commerce operator's
// section 9(5), TCS — have no Canadian counterpart and are refused by name.
// ─────────────────────────────────────────────────────────────────────────────

import type { Trx } from '../db';
import type { SupplyType } from '../../types';
import { badRequest } from '../http';
import { placeOfSupplyFor } from '../../tax/gst';
import { isProvince, OUTSIDE_CANADA, postalCodeProblem, provinceName, resolveMarketplace, type MarketplaceSetting } from '../../tax/canada';
import { costLines, type CostedDocument, type DocumentLineInput } from './lines';
import { taxProfile } from './tax-profile';

export interface CanadianSaleInput {
  customer: { state_code: string | null; gst_treatment: string | null; display_name?: string | null; ca_marketplace_collects?: MarketplaceSetting | null };
  ship: { stateCode: string; pincode?: string | null; thirdParty?: boolean | null } | null;
  /** The place of supply chosen on the document, overriding the rule. */
  override?: string | null;
  servicesOnly: boolean;
  lines: DocumentLineInput[];
  date: string;
  priceField?: 'sale_price' | 'purchase_price';
  /** Indian options the caller was asked for, refused here. */
  indian?: { reverseCharge?: boolean; billOfSupply?: boolean; eco?: boolean; tcs?: boolean; exportWithTax?: boolean };
}

export function provinceProblem(code: string | null | undefined, what: string): string | null {
  if (!code) return `${what} has no province. Give one (ON, QC, BC …), or choose Outside Canada.`;
  if (code === OUTSIDE_CANADA || isProvince(code)) return null;
  return `${what}'s province "${code}" is not a Canadian province or territory.`;
}

export async function canadianSaleSupply(trx: Trx, orgId: number, o: CanadianSaleInput): Promise<{
  placeOfSupply: string;
  supplyType: SupplyType;
  costed: CostedDocument;
  /** What the marketplace collected on this sale, once its setting is applied to the province and day. */
  marketplace: 'provincial' | 'all' | null;
}> {
  if (o.indian?.reverseCharge) throw badRequest('Reverse charge is an Indian GST rule; a Canadian invoice does not carry it.');
  if (o.indian?.billOfSupply) throw badRequest('A bill of supply is an Indian document. A Canadian invoice with no tax on it is simply an invoice for zero-rated or exempt supplies.');
  if (o.indian?.eco) throw badRequest('An e-commerce operator under section 9(5) is an Indian GST rule.');
  if (o.indian?.tcs) throw badRequest('TCS is an Indian income-tax collection; it does not apply to a Canadian sale.');

  const ship = o.ship?.stateCode ? o.ship : null;
  if (ship) {
    const p = provinceProblem(ship.stateCode, 'The ship-to address');
    if (p) throw badRequest(p);
    if (ship.stateCode !== OUTSIDE_CANADA) {
      const pc = postalCodeProblem(ship.pincode);
      if (pc) throw badRequest(`The ship-to postal code: ${pc}`);
    }
  }
  if (o.override) {
    const p = provinceProblem(o.override, 'The place of supply');
    if (p) throw badRequest(p);
  }
  const billTo = o.customer.gst_treatment === 'overseas' ? OUTSIDE_CANADA : (o.customer.state_code ?? '');
  if (!o.override && !ship) {
    const p = provinceProblem(billTo, `The customer${o.customer.display_name ? ` ${o.customer.display_name}` : ''}`);
    if (p) throw badRequest(p);
  }
  const placeOfSupply = placeOfSupplyFor({
    billToState: billTo,
    shipToState: ship?.stateCode,
    shipToThirdParty: !!ship?.thirdParty,
    servicesOnly: o.servicesOnly,
    override: o.override,
  });

  const profile = await taxProfile(trx, orgId);
  const supplyType: SupplyType = !profile.gstRegistered
    ? 'nil_or_exempt'
    : placeOfSupply === OUTSIDE_CANADA ? 'ca_export' : 'ca_domestic';
  if (o.indian?.exportWithTax && supplyType === 'ca_export') {
    throw badRequest('An export from Canada is zero-rated; it is not charged GST/HST.');
  }
  // A marketplace customer that collects the tax itself is charged only the rest (migration 147).
  // One that follows the law collects the PST only where the province makes it (migration 158).
  const market = (o.priceField ?? 'sale_price') === 'sale_price' && supplyType === 'ca_domestic'
    ? resolveMarketplace(o.customer.ca_marketplace_collects, placeOfSupply, o.date) : null;
  const costed = await costLines(trx, orgId, supplyType, o.lines, o.priceField ?? 'sale_price', o.date, supplyType === 'ca_domestic' ? placeOfSupply : null, market);
  return { placeOfSupply, supplyType, costed, marketplace: market };
}

/**
 * A Canadian purchase: the tax on it is the tax of the province the goods are
 * delivered to, or the service received in — the company's own branch — as
 * the vendor's invoice charges it; an imported purchase from a vendor abroad
 * carries none on the bill (the GST is paid at the border, on the customs
 * entry). A vendor not registered for the GST/HST charges none.
 */
export async function canadianPurchaseSupply(trx: Trx, orgId: number, o: {
  branchProvince: string | null;
  vendor: { state_code: string | null; gst_treatment: string | null; gstin?: string | null };
  override?: string | null;
  lines: DocumentLineInput[];
  date: string;
}): Promise<{ placeOfSupply: string; supplyType: SupplyType; costed: CostedDocument }> {
  const profile = await taxProfile(trx, orgId);
  const abroad = o.vendor.gst_treatment === 'overseas' || o.vendor.state_code === OUTSIDE_CANADA;
  const placeOfSupply = abroad ? OUTSIDE_CANADA : (o.override || o.branchProvince || '');
  if (!abroad) {
    const p = provinceProblem(placeOfSupply, 'The branch receiving the purchase');
    if (p) throw badRequest(p);
  }
  // A vendor with no GST/HST number charges no GST/HST.
  const vendorCharges = !abroad && o.vendor.gst_treatment !== 'unregistered';
  // What the company can claim back is decided when the bill posts (an
  // unregistered company claims nothing); what it is charged does not depend on it.
  void profile;
  const supplyType: SupplyType = abroad ? 'ca_export' : vendorCharges ? 'ca_domestic' : 'nil_or_exempt';
  const costed = await costLines(trx, orgId, supplyType, o.lines, 'purchase_price', o.date, supplyType === 'ca_domestic' ? placeOfSupply : null);
  return { placeOfSupply, supplyType, costed };
}

export function canadianPlaceLabel(code: string): string {
  return provinceName(code);
}
