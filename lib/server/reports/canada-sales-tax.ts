import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// A Canadian company's sales tax returns, worked out from its documents and
// checked against its ledger (migration 140, lib/tax/canada.ts).
//
//   GST/HST return (CRA, form GST34; lines as RC4022 describes them)
//     90   taxable supplies made in Canada, zero-rated ones included, exports not
//     91   exempt supplies, zero-rated exports and other revenue
//     101  sales and other revenue: 90 + 91, without the GST/HST or any PST
//     103  GST/HST collected or collectible
//     104  adjustments (entered)
//     105  total GST/HST and adjustments: 103 + 104
//     106  input tax credits (ITCs) on purchases and expenses
//     107  adjustments to ITCs (entered)
//     108  total ITCs and adjustments: 106 + 107
//     109  net tax: 105 − 108
//     110  instalments paid, 111 rebates (entered); 112 = 110 + 111
//     113A balance: 109 − 112
//     205  GST/HST due on taxable real property, 405 other GST/HST to self-assess (entered)
//     113B 205 + 405;  113C 113A + 113B: a refund (114) when below zero, a payment (115) above
//
//   QST return (Revenu Québec): 205 QST collected, 206 input tax refunds
//   (ITRs), 207 adjustments (entered), 208 = 206 + 207, 209 net QST: 205 − 208.
//
//   PST returns, one per province registered for it: British Columbia's PST
//   (with the commission a return filed and paid on time keeps), Manitoba's
//   RST, Saskatchewan's PST — taxable sales and the tax collected.
//
// A credit note takes back what its invoice charged, in the period of the
// note; a vendor credit takes back the credit claimed on its bill.
// ─────────────────────────────────────────────────────────────────────────────

import { sql } from 'kysely';
import type { Executor } from '../db';
import { toPaiseFromSql } from '../money-sql';
import { CODE, accountIds } from '../ledger/chart-of-accounts';
import { caRatesOn, caReturnDueDate, provinceName, provincialTaxName, type Province } from '../../tax/canada';
import { taxProfile } from '../services/tax-profile';

type Paise = number;
const n = (v: unknown) => toPaiseFromSql(String(v ?? '0'));

export interface CaPeriod { from: string; to: string }

/** What a person types into the return that the books cannot know. */
export interface CaEntered {
  line104?: Paise; line107?: Paise; line110?: Paise; line111?: Paise; line205?: Paise; line405?: Paise;
  qst207?: Paise;
  /** BC: the return is filed and paid on time, so the commission is kept. */
  onTime?: boolean;
}

export interface GstHstReturn {
  period: CaPeriod;
  dueDate: string;
  businessNumber: string | null;
  frequency: 'monthly' | 'quarterly' | 'annual';
  lines: {
    line90: Paise; line91: Paise; line101: Paise;
    line103: Paise; line104: Paise; line105: Paise;
    line106: Paise; line107: Paise; line108: Paise; line109: Paise;
    line110: Paise; line111: Paise; line112: Paise; line113A: Paise;
    line205: Paise; line405: Paise; line113B: Paise; line113C: Paise;
    line114: Paise; line115: Paise;
  };
  /** Where the figures come from. */
  detail: {
    gstCollected: Paise; hstCollected: Paise;
    gstItc: Paise; hstItc: Paise;
    byProvince: { province: string; name: string; taxable: Paise; gst: Paise; hst: Paise; provincial: Paise }[];
    exports: Paise; exempt: Paise; zeroRatedDomestic: Paise;
  };
  /** The return against the ledger: collected against GST/HST Payable, ITCs against the ITC accounts. */
  checks: { label: string; documents: Paise; ledger: Paise; ok: boolean }[];
  /** Sales through marketplaces that collect the tax themselves (migration 147), shown apart. */
  marketplace: MarketplaceSummary;
}

export interface MarketplaceSummary {
  invoices: number;
  /** Their value before tax: counted in line 101 with the rest of the sales. */
  sales: Paise;
  /** The tax the invoices themselves charged (in line 103). */
  charged: Paise;
  /** The tax the marketplaces collect instead, not in this return. */
  collectedByMarketplace: Paise;
  byKind: { kind: 'provincial' | 'all'; invoices: number; sales: Paise; collectedByMarketplace: Paise }[];
}

export interface QstReturn {
  period: CaPeriod;
  registered: string | null;
  lines: { suppliesInQuebec: Paise; line205: Paise; line206: Paise; line207: Paise; line208: Paise; line209: Paise };
  checks: { label: string; documents: Paise; ledger: Paise; ok: boolean }[];
}

export interface PstReturn {
  period: CaPeriod;
  province: Province;
  name: string;
  tax: string;
  registered: string | null;
  taxableSales: Paise;
  collected: Paise;
  /** BC only: kept from what was collected when the return is filed and paid on time. */
  commission: Paise;
  remit: Paise;
  /** Sales in the province through marketplaces that collect its tax, and about how much they collect (migration 147). */
  marketplaceSales: Paise;
  marketplaceTax: Paise;
}

/**
 * Invoices to marketplaces that collect the tax themselves, in a period. The
 * tax a marketplace collects was worked out when each invoice was made
 * (lines.ts): for one collecting only the provincial tax it is that tax; for
 * one collecting all of it, the provincial part is taken by the rates.
 */
async function marketplaceInvoices(ex: Executor, orgId: number, p: CaPeriod) {
  const rows = await ex.selectFrom('invoices')
    .select(['place_of_supply', 'invoice_date', 'marketplace_collects', 'subtotal', 'cgst', 'sgst', 'igst', 'marketplace_tax'])
    .where('org_id', '=', orgId).where('status', 'not in', ['draft', 'void']).where('invoice_date', '>=', p.from).where('invoice_date', '<=', p.to)
    .where('marketplace_collects', 'is not', null).execute();
  return rows.map((r) => {
    const date = String(r.invoice_date).slice(0, 10);
    const rates = caRatesOn(r.place_of_supply, date);
    const collected = n(r.marketplace_tax);
    const provincial = r.marketplace_collects === 'provincial' ? collected
      : rates.pst > 0 ? Math.round((collected * rates.pst) / (rates.gst + rates.pst)) : 0;
    return {
      pos: r.place_of_supply, kind: r.marketplace_collects as 'provincial' | 'all', sales: n(r.subtotal),
      charged: n(r.cgst) + n(r.sgst) + n(r.igst), collected, provincial,
    };
  });
}

function marketplaceSummary(list: Awaited<ReturnType<typeof marketplaceInvoices>>): MarketplaceSummary {
  const sum = (xs: typeof list, f: (x: (typeof list)[number]) => number) => xs.reduce((t, x) => t + f(x), 0);
  return {
    invoices: list.length, sales: sum(list, (x) => x.sales), charged: sum(list, (x) => x.charged), collectedByMarketplace: sum(list, (x) => x.collected),
    byKind: (['provincial', 'all'] as const).map((kind) => {
      const of = list.filter((x) => x.kind === kind);
      return { kind, invoices: of.length, sales: sum(of, (x) => x.sales), collectedByMarketplace: sum(of, (x) => x.collected) };
    }).filter((k) => k.invoices > 0),
  };
}

/** Sales lines by province: their taxable value and taxes, credit notes taken back, split into taxable, exempt, export. */
async function salesLines(ex: Executor, orgId: number, p: CaPeriod) {
  const { rows } = await sql<{
    sign: number; supply_type: string; pos: string; taxable: string; cgst: string; sgst: string; igst: string; tax_pref: string | null; rate: string;
  }>`
    SELECT 1 AS sign, i.supply_type, i.place_of_supply AS pos, l.taxable, l.cgst, l.sgst, l.igst, it.tax_pref, l.gst_rate_pct AS rate
      FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id LEFT JOIN items it ON it.id = l.item_id
     WHERE i.org_id = ${orgId} AND i.status NOT IN ('draft', 'void') AND i.invoice_date BETWEEN ${p.from} AND ${p.to}
    UNION ALL
    SELECT -1, c.supply_type, c.place_of_supply, l.taxable, l.cgst, l.sgst, l.igst, it.tax_pref, l.gst_rate_pct
      FROM credit_note_lines l JOIN credit_notes c ON c.id = l.credit_note_id LEFT JOIN items it ON it.id = l.item_id
     WHERE c.org_id = ${orgId} AND c.status NOT IN ('draft', 'void') AND c.note_date BETWEEN ${p.from} AND ${p.to}
  `.execute(ex);
  return rows.map((r) => ({
    sign: Number(r.sign), supplyType: r.supply_type, pos: r.pos, taxPref: r.tax_pref ?? 'taxable', rate: Number(r.rate),
    taxable: Number(r.sign) * n(r.taxable), cgst: Number(r.sign) * n(r.cgst), sgst: Number(r.sign) * n(r.sgst), igst: Number(r.sign) * n(r.igst),
  }));
}

/** Tax paid on purchases that can be claimed: bills, expenses, less vendor credits; with the province each was bought in. */
async function purchaseTax(ex: Executor, orgId: number, p: CaPeriod) {
  const { rows } = await sql<{ pos: string | null; cgst: string; sgst: string; igst: string }>`
    SELECT b.place_of_supply AS pos, l.cgst, l.sgst, l.igst
      FROM bill_lines l JOIN bills b ON b.id = l.bill_id
     WHERE b.org_id = ${orgId} AND b.status NOT IN ('draft', 'void') AND b.bill_date BETWEEN ${p.from} AND ${p.to}
       AND b.supply_type = 'ca_domestic' AND l.itc_eligibility IN ('eligible', 'capital_goods')
    UNION ALL
    SELECT br.state_code, e.cgst, e.sgst, e.igst
      FROM expenses e JOIN branches br ON br.id = e.branch_id
     WHERE e.org_id = ${orgId} AND e.expense_date BETWEEN ${p.from} AND ${p.to}
       AND e.itc_eligibility IN ('eligible', 'capital_goods') AND e.status <> 'void'
    UNION ALL
    SELECT COALESCE(b.place_of_supply, br.state_code), -l.cgst, -l.sgst, -l.igst
      FROM vendor_credit_lines l JOIN vendor_credits v ON v.id = l.vendor_credit_id
      LEFT JOIN bills b ON b.id = v.against_bill_id
      LEFT JOIN branches br ON br.id = v.branch_id
     WHERE v.org_id = ${orgId} AND v.status NOT IN ('draft', 'void') AND v.credit_date BETWEEN ${p.from} AND ${p.to}
  `.execute(ex);
  // Employees' expense claims repaid with a posted pay run (migration 148): their receipts' GST or HST and
  // QST, half on meals and entertainment, in the pay day's period; GST or HST by the province spent in.
  const { rows: claims } = await sql<{ pos: string | null; gst: string; qst: string; category: string; pay_date: string }>`
    SELECT c.province AS pos, c.gst_amount AS gst, c.qst_amount AS qst, c.category, r.pay_date
      FROM reimbursement_claims c JOIN ca_pay_runs r ON r.id = c.ca_pay_run_id
     WHERE c.org_id = ${orgId} AND r.status IN ('posted', 'paid') AND r.pay_date BETWEEN ${p.from} AND ${p.to}
  `.execute(ex);
  const fromClaims = claims.map((c) => {
    const share = /meal|entertain/i.test(c.category) ? 0.5 : 1;
    const gst = Math.round(n(c.gst) * share);
    const hst = caRatesOn(c.pos ?? '', String(c.pay_date).slice(0, 10)).kind === 'hst';
    return { pos: c.pos ?? '', cgst: hst ? 0 : gst, sgst: Math.round(n(c.qst) * share), igst: hst ? gst : 0 };
  });
  return [...rows.map((r) => ({ pos: r.pos ?? '', cgst: n(r.cgst), sgst: n(r.sgst), igst: n(r.igst) })), ...fromClaims];
}

/** An account's movement in the period from the documents that post tax: credits less debits (or the reverse). */
async function ledgerMovement(ex: Executor, orgId: number, codes: string[], p: CaPeriod, side: 'credit' | 'debit'): Promise<Paise> {
  const ids = await accountIds(ex, orgId);
  const accountList = codes.map((c) => ids[c]).filter((x): x is number => !!x);
  if (!accountList.length) return 0;
  const { rows } = await sql<{ amt: string }>`
    SELECT COALESCE(SUM(${side === 'credit' ? sql`l.credit - l.debit` : sql`l.debit - l.credit`}), 0) AS amt
      FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
     WHERE l.org_id = ${orgId} AND l.account_id IN (${sql.join(accountList)})
       AND e.entry_date BETWEEN ${p.from} AND ${p.to}
       AND e.source_type IN ('invoice', 'credit_note', 'bill', 'expense', 'vendor_credit', 'payroll')
  `.execute(ex);
  return n(rows[0]?.amt);
}

export async function gstHstReturn(ex: Executor, orgId: number, period: CaPeriod, entered: CaEntered = {}): Promise<GstHstReturn> {
  const profile = await taxProfile(ex, orgId);
  const branch = await ex.selectFrom('branches').select(['gstin']).where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirst();
  const sales = await salesLines(ex, orgId, period);
  const purchases = await purchaseTax(ex, orgId, period);

  let line90 = 0, exempt = 0, exports = 0, other = 0, zeroRatedDomestic = 0;
  const byProv = new Map<string, { taxable: Paise; gst: Paise; hst: Paise; provincial: Paise }>();
  for (const l of sales) {
    if (l.supplyType === 'ca_export') exports += l.taxable;
    else if (l.taxPref === 'exempt' || l.supplyType === 'nil_or_exempt') exempt += l.taxable;
    else if (l.taxPref === 'non_gst') other += l.taxable;
    else {
      line90 += l.taxable;
      if (l.rate === 0) zeroRatedDomestic += l.taxable;
    }
    const k = l.supplyType === 'ca_export' ? '96' : l.pos;
    const row = byProv.get(k) ?? { taxable: 0, gst: 0, hst: 0, provincial: 0 };
    row.taxable += l.taxable; row.gst += l.cgst; row.hst += l.igst; row.provincial += l.sgst;
    byProv.set(k, row);
  }
  const gstCollected = sales.reduce((t, l) => t + l.cgst, 0);
  const hstCollected = sales.reduce((t, l) => t + l.igst, 0);
  const line91 = exempt + exports + other;
  const line101 = line90 + line91;
  const line103 = gstCollected + hstCollected;

  // A company not registered for the GST/HST claims no credits.
  const gstItc = profile.gstRegistered ? purchases.reduce((t, l) => t + l.cgst, 0) : 0;
  const hstItc = profile.gstRegistered ? purchases.reduce((t, l) => t + l.igst, 0) : 0;
  const line106 = gstItc + hstItc;

  const line104 = entered.line104 ?? 0, line107 = entered.line107 ?? 0;
  const line105 = line103 + line104;
  const line108 = line106 + line107;
  const line109 = line105 - line108;
  const line110 = entered.line110 ?? 0, line111 = entered.line111 ?? 0;
  const line112 = line110 + line111;
  const line113A = line109 - line112;
  const line205 = entered.line205 ?? 0, line405 = entered.line405 ?? 0;
  const line113B = line205 + line405;
  const line113C = line113A + line113B;

  const [ledgerCollected, ledgerItc, market] = await Promise.all([
    ledgerMovement(ex, orgId, [CODE.GST_CGST, CODE.GST_IGST], period, 'credit'),
    ledgerMovement(ex, orgId, [CODE.ITC_CGST, CODE.ITC_IGST], period, 'debit'),
    marketplaceInvoices(ex, orgId, period),
  ]);

  return {
    period,
    dueDate: caReturnDueDate(period.to, profile.filingFrequency),
    businessNumber: branch?.gstin ?? null,
    frequency: profile.filingFrequency,
    lines: {
      line90, line91, line101, line103, line104, line105, line106, line107, line108, line109,
      line110, line111, line112, line113A, line205, line405, line113B, line113C,
      line114: line113C < 0 ? -line113C : 0,
      line115: line113C > 0 ? line113C : 0,
    },
    detail: {
      gstCollected, hstCollected, gstItc, hstItc, exports, exempt, zeroRatedDomestic,
      byProvince: [...byProv.entries()].map(([province, v]) => ({ province, name: provinceName(province), ...v }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    },
    checks: [
      { label: 'GST/HST collected (line 103) agrees with GST Payable and HST Payable', documents: line103, ledger: ledgerCollected, ok: line103 === ledgerCollected },
      { label: 'Input tax credits (line 106) agree with the GST and HST ITC accounts', documents: line106, ledger: ledgerItc, ok: line106 === ledgerItc },
    ],
    marketplace: marketplaceSummary(market),
  };
}

export async function qstReturn(ex: Executor, orgId: number, period: CaPeriod, entered: CaEntered = {}): Promise<QstReturn> {
  const profile = await taxProfile(ex, orgId);
  const registered = profile.provincialRegistrations.QC ?? null;
  const sales = (await salesLines(ex, orgId, period)).filter((l) => l.pos === 'QC' && l.supplyType === 'ca_domestic');
  const purchases = (await purchaseTax(ex, orgId, period)).filter((l) => l.pos === 'QC');
  const line205 = sales.reduce((t, l) => t + l.sgst, 0);
  const line206 = registered && profile.gstRegistered ? purchases.reduce((t, l) => t + l.sgst, 0) : 0;
  const line207 = entered.qst207 ?? 0;
  const line208 = line206 + line207;
  // QST is posted to the same provincial account as any PST: compare only when the company collects no PST.
  const others = Object.keys(profile.provincialRegistrations).filter((p) => p !== 'QC');
  const checks: QstReturn['checks'] = [];
  if (!others.length) {
    const [collected, itr] = await Promise.all([
      ledgerMovement(ex, orgId, [CODE.GST_SGST], period, 'credit'),
      ledgerMovement(ex, orgId, [CODE.ITC_SGST], period, 'debit'),
    ]);
    checks.push({ label: 'QST collected (line 205) agrees with PST/QST Payable', documents: line205, ledger: collected, ok: line205 === collected });
    checks.push({ label: 'Input tax refunds (line 206) agree with QST Paid – ITR', documents: line206, ledger: itr, ok: line206 === itr });
  }
  return {
    period, registered,
    lines: { suppliesInQuebec: sales.reduce((t, l) => t + l.taxable, 0), line205, line206, line207, line208, line209: line205 - line208 },
    checks,
  };
}

/**
 * British Columbia's commission on PST collected, kept when the return is
 * filed and paid on time: all of it up to $22, $22 up to $333.33, then 6.6%
 * of the tax collectable, at most $198 a period (BC PST return guide).
 */
export function bcCommission(collectedPaise: Paise): Paise {
  if (collectedPaise <= 0) return 0;
  if (collectedPaise <= 22_00) return collectedPaise;
  if (collectedPaise <= 333_33) return 22_00;
  return Math.min(198_00, Math.round(collectedPaise * 0.066));
}

export async function pstReturns(ex: Executor, orgId: number, period: CaPeriod, entered: CaEntered = {}): Promise<PstReturn[]> {
  const profile = await taxProfile(ex, orgId);
  const [sales, market] = await Promise.all([salesLines(ex, orgId, period), marketplaceInvoices(ex, orgId, period)]);
  const out: PstReturn[] = [];
  for (const prov of ['BC', 'MB', 'SK'] as Province[]) {
    const lines = sales.filter((l) => l.pos === prov && l.supplyType === 'ca_domestic');
    const registered = profile.provincialRegistrations[prov] ?? null;
    const viaMarket = market.filter((m) => m.pos === prov && m.provincial > 0);
    if (!registered && !lines.some((l) => l.sgst !== 0) && !viaMarket.length) continue;
    const collected = lines.reduce((t, l) => t + l.sgst, 0);
    const taxableSales = lines.filter((l) => l.sgst !== 0).reduce((t, l) => t + l.taxable, 0);
    const commission = prov === 'BC' && entered.onTime !== false ? bcCommission(collected) : 0;
    out.push({
      period, province: prov, name: provinceName(prov), tax: provincialTaxName(prov) ?? 'PST', registered,
      taxableSales, collected, commission, remit: collected - commission,
      marketplaceSales: viaMarket.reduce((t, m) => t + m.sales, 0), marketplaceTax: viaMarket.reduce((t, m) => t + m.provincial, 0),
    });
  }
  return out;
}

/** The reporting periods of a year at a frequency, newest first: for the period picker. */
export function caPeriods(year: number, frequency: 'monthly' | 'quarterly' | 'annual', fyStartMonth = 1): (CaPeriod & { label: string })[] {
  const out: (CaPeriod & { label: string })[] = [];
  const step = frequency === 'monthly' ? 1 : frequency === 'quarterly' ? 3 : 12;
  for (let m = 0; m < 12; m += step) {
    const start = new Date(Date.UTC(year, fyStartMonth - 1 + m, 1));
    const end = new Date(Date.UTC(year, fyStartMonth - 1 + m + step, 0));
    const from = start.toISOString().slice(0, 10), to = end.toISOString().slice(0, 10);
    // "Oct–Dec 2026", "Apr 2026–Mar 2027": months a person reads, not dates.
    const mon = (d: Date) => d.toLocaleString('en-CA', { month: 'short', timeZone: 'UTC' }).replace('.', '');
    const span = start.getUTCFullYear() === end.getUTCFullYear()
      ? `${mon(start)}–${mon(end)} ${end.getUTCFullYear()}`
      : `${mon(start)} ${start.getUTCFullYear()}–${mon(end)} ${end.getUTCFullYear()}`;
    const label = frequency === 'annual' ? (fyStartMonth === 1 ? `Year ${year}` : span)
      : frequency === 'quarterly' ? `Q${m / 3 + 1} · ${span}`
      : start.toLocaleString('en-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    out.push({ from, to, label });
  }
  return out.reverse();
}
