// ─────────────────────────────────────────────────────────────────────────────
// A marketplace settlement report, read into orders (migration 169).
//
// Two shapes are understood:
//
//   * Amazon's settlement report (the flat file from Seller Central →
//     Payments → Reports): tab-separated, one row per amount component —
//     ItemPrice Principal, ItemPrice Tax, ItemWithheldTax
//     MarketplaceFacilitatorTax-Principal, ItemFees Commission, Promotion
//     Principal … — grouped here by order-id. Refunds and other transaction
//     types are counted and left out.
//   * A plain sheet with a header row: order, date, amount (or gross), tax,
//     fees, and optionally province and description. Comma, tab or semicolon
//     separated.
//
// Amounts come as dollars and cents with a sign, as the marketplace writes
// them; fees are negative there and positive here. Everything is in cents.
// ─────────────────────────────────────────────────────────────────────────────

import { parseDelimitedText } from '../delimited';

export interface SettlementOrder {
  orderRef: string;
  date: string;
  description: string;
  /** What the customer paid for the goods and shipping, before any tax. */
  grossCents: number;
  /** Tax the marketplace collected and kept (remitted itself) on the order. */
  taxCents: number;
  /** The marketplace's fees on the order. */
  feesCents: number;
  province: string | null;
}

export interface ParsedSettlement {
  format: 'amazon' | 'sheet';
  settlementRef: string | null;
  periodFrom: string | null;
  periodTo: string | null;
  orders: SettlementOrder[];
  totals: { grossCents: number; taxCents: number; feesCents: number; netCents: number };
  /** Rows left out: refunds, adjustments, rows with no order. */
  skipped: { kind: string; count: number }[];
  problems: string[];
}

const cents = (v: string | undefined) => {
  const n = Number(String(v ?? '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};

/** A date as the file wrote it (2026-11-30, 30/11/2026, 30.11.2026 10:15:00 UTC) as yyyy-mm-dd. */
export function settlementDate(v: string | undefined): string | null {
  const s = String(v ?? '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})/.exec(s);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
}

const key = (h: string) => h.trim().toLowerCase().replace(/[\s_]+/g, '-');

export function parseSettlement(text: string): ParsedSettlement {
  const rows = parseDelimitedText(text.replace(/^﻿/, ''));
  const problems: string[] = [];
  if (rows.length < 2) return { format: 'sheet', settlementRef: null, periodFrom: null, periodTo: null, orders: [], totals: { grossCents: 0, taxCents: 0, feesCents: 0, netCents: 0 }, skipped: [], problems: ['The file has no rows under its header.'] };
  const header = rows[0].map(key);
  const col = (...names: string[]) => { for (const n of names) { const i = header.indexOf(n); if (i >= 0) return i; } return -1; };
  const skipped = new Map<string, number>();
  const skip = (k: string) => skipped.set(k, (skipped.get(k) ?? 0) + 1);

  // Amazon: transaction-type, order-id, amount-type, amount-description, amount, posted-date.
  const amazon = col('transaction-type') >= 0 && col('order-id') >= 0 && col('amount-type') >= 0 && col('amount') >= 0;
  const orders = new Map<string, SettlementOrder>();
  let settlementRef: string | null = null;
  let periodFrom: string | null = null;
  let periodTo: string | null = null;
  if (amazon) {
    const cType = col('transaction-type'), cOrder = col('order-id'), cAmtType = col('amount-type'), cDesc = col('amount-description'), cAmt = col('amount');
    const cDate = col('posted-date', 'posted-date-time'), cSku = col('sku'), cId = col('settlement-id'), cFrom = col('settlement-start-date'), cTo = col('settlement-end-date');
    for (const r of rows.slice(1)) {
      if (!r.some((c) => c.trim())) continue;
      if (cId >= 0 && r[cId]?.trim() && !settlementRef) settlementRef = r[cId].trim();
      if (cFrom >= 0 && r[cFrom]?.trim() && !periodFrom) periodFrom = settlementDate(r[cFrom]);
      if (cTo >= 0 && r[cTo]?.trim() && !periodTo) periodTo = settlementDate(r[cTo]);
      const type = (r[cType] ?? '').trim();
      const orderRef = (r[cOrder] ?? '').trim();
      if (!orderRef) { if (type || cents(r[cAmt])) skip(type ? `${type} (no order)` : 'summary rows'); continue; }
      if (type && type !== 'Order') { skip(type); continue; }
      const amtType = (r[cAmtType] ?? '').trim();
      const desc = (r[cDesc] ?? '').trim();
      const amount = cents(r[cAmt]);
      const o = orders.get(orderRef) ?? { orderRef, date: settlementDate(r[cDate]) ?? '', description: cSku >= 0 && r[cSku]?.trim() ? r[cSku].trim() : '', grossCents: 0, taxCents: 0, feesCents: 0, province: null };
      if (!o.date) o.date = settlementDate(r[cDate]) ?? o.date;
      if (amtType === 'ItemPrice' || amtType === 'Promotion') {
        if (/tax/i.test(desc)) o.taxCents += amount; else o.grossCents += amount;
      } else if (amtType === 'ItemWithheldTax') {
        // The marketplace collected the tax above and keeps it: the two cancel.
        o.taxCents += amount;
      } else if (/fee/i.test(amtType)) {
        o.feesCents += -amount;
      } else {
        skip(`${amtType || 'other'} amounts`);
      }
      orders.set(orderRef, o);
    }
  } else {
    const cOrder = col('order', 'order-id', 'order-ref', 'order-number', 'reference');
    const cDate = col('date', 'order-date', 'posted-date');
    const cGross = col('amount', 'gross', 'sale', 'principal', 'item-price');
    const cTax = col('tax', 'tax-collected', 'marketplace-tax');
    const cFees = col('fees', 'fee', 'commission');
    const cProv = col('province', 'state', 'ship-province', 'ship-state');
    const cDesc = col('description', 'item', 'sku', 'product');
    if (cOrder < 0 || cGross < 0) problems.push('The header must name the order and the amount columns: order, date, amount, tax, fees (province and description may follow).');
    else {
      for (const [i, r] of rows.slice(1).entries()) {
        if (!r.some((c) => c.trim())) continue;
        const orderRef = (r[cOrder] ?? '').trim();
        if (!orderRef) { skip('rows with no order'); continue; }
        const date = settlementDate(r[cDate]);
        if (!date) { problems.push(`Row ${i + 2}: no date that can be read.`); continue; }
        const o = orders.get(orderRef) ?? { orderRef, date, description: cDesc >= 0 ? (r[cDesc] ?? '').trim() : '', grossCents: 0, taxCents: 0, feesCents: 0, province: cProv >= 0 ? (r[cProv] ?? '').trim().toUpperCase() || null : null };
        o.grossCents += cents(r[cGross]);
        if (cTax >= 0) o.taxCents += cents(r[cTax]);
        if (cFees >= 0) o.feesCents += Math.abs(cents(r[cFees]));
        orders.set(orderRef, o);
      }
    }
  }
  const list = [...orders.values()].filter((o) => {
    if (o.grossCents <= 0) { skip('orders with nothing to invoice'); return false; }
    if (!o.date) { problems.push(`Order ${o.orderRef} has no date.`); return false; }
    return true;
  }).sort((a, b) => a.date.localeCompare(b.date) || a.orderRef.localeCompare(b.orderRef));
  const totals = list.reduce((t, o) => ({ grossCents: t.grossCents + o.grossCents, taxCents: t.taxCents + o.taxCents, feesCents: t.feesCents + o.feesCents, netCents: 0 }), { grossCents: 0, taxCents: 0, feesCents: 0, netCents: 0 });
  totals.netCents = totals.grossCents + totals.taxCents - totals.feesCents;
  return {
    format: amazon ? 'amazon' : 'sheet', settlementRef, periodFrom: periodFrom ?? list[0]?.date ?? null, periodTo: periodTo ?? list.at(-1)?.date ?? null,
    orders: list, totals, skipped: [...skipped].map(([kind, count]) => ({ kind, count })), problems,
  };
}
