import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Marketplace settlements (migration 169): a settlement report booked in one
// go, each order once.
//
// The marketplace sells the company's goods, collects the money and the tax it
// is made to collect (migration 147), keeps its fees and pays over the rest.
// One settlement becomes:
//
//   1. an invoice to the marketplace for each order, on the order's date,
//      approved — the sale, with the tax the marketplace collected recorded as
//      collected by it, from the marketplace contact's own setting;
//   2. a receipt of every invoice's total into the marketplace's clearing
//      account (a wallet account made for it), applied to the invoices;
//   3. the fees as an expense paid from the clearing account (Marketplace
//      Fees, made on demand);
//   4. a transfer of what is left from clearing to the bank on the day the
//      money landed, so the bank feed matches one line.
//
// An order already booked (by its reference, for the same marketplace) is
// skipped and said so; a report uploaded twice books nothing twice.
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor, Trx } from '../db';
import type { Paise } from '../../types';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { badRequest, notFound } from '../http';
import { accountIds } from '../ledger/chart-of-accounts';
import { createInvoice } from './sales';
import { createExpense } from './purchases';
import { receivePayment } from './payments';
import { createBankAccount, createTransfer } from './banking';
import { isCanadian } from './tax-profile';
import { parseSettlement, type ParsedSettlement, type SettlementOrder } from '../../marketplace/settlement';

const p = toPaiseFromSql;
const ymd = (v: unknown) => (v === null || v === undefined ? null : (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10));

export const MARKETPLACE_FEES = { code: '6850', name: 'Marketplace Fees', description: 'Commission, fulfilment and other fees a marketplace keeps from what it collects for the company.' } as const;

async function feesAccount(trx: Trx, orgId: number): Promise<number> {
  const acc = await accountIds(trx, orgId);
  if (acc[MARKETPLACE_FEES.code]) return acc[MARKETPLACE_FEES.code];
  const r = await trx.insertInto('accounts').values({ org_id: orgId, code: MARKETPLACE_FEES.code, name: MARKETPLACE_FEES.name, type: 'expense', subtype: null, is_system: 0, is_active: 1, description: MARKETPLACE_FEES.description }).executeTakeFirstOrThrow();
  return Number(r.insertId);
}

/** The marketplace's clearing account: a wallet named for it, made the first time. */
async function clearingAccount(trx: Trx, orgId: number, userId: number | null, marketplace: string): Promise<number> {
  const name = `${marketplace} clearing`.slice(0, 100);
  const have = await trx.selectFrom('bank_accounts').select('id').where('org_id', '=', orgId).where('kind', '=', 'wallet').where('name', '=', name).executeTakeFirst();
  if (have) return have.id;
  return (await createBankAccount(trx, orgId, userId, { kind: 'wallet', name })).id;
}

export interface Preview extends ParsedSettlement {
  /** Orders already in the books, by reference. */
  alreadyBooked: string[];
}

/** Read a report and say which of its orders are already booked for this marketplace. */
export async function previewSettlement(ex: Executor, orgId: number, marketplaceId: number, text: string): Promise<Preview> {
  const parsed = parseSettlement(text);
  const refs = parsed.orders.map((o) => o.orderRef);
  const booked = refs.length
    ? await ex.selectFrom('marketplace_settlement_orders').select('order_ref').where('org_id', '=', orgId).where('marketplace_id', '=', marketplaceId).where('order_ref', 'in', refs).execute()
    : [];
  return { ...parsed, alreadyBooked: booked.map((b) => b.order_ref) };
}

export interface BookInput {
  marketplaceId: number;
  bankAccountId: number;
  depositedOn: string;
  text: string;
  fileName?: string | null;
}

export interface Booked {
  id: number; orders: number; skipped: number; invoices: string[]; grossPaise: Paise; feesPaise: Paise; netPaise: Paise;
  /** The net the report says against the net booked: a difference is tax the marketplace kept, or a refund in the report. */
  reportedNetPaise: Paise; differencePaise: Paise;
  warnings: string[];
}

export async function bookSettlement(trx: Trx, orgId: number, userId: number | null, branchId: number, input: BookInput): Promise<Booked> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.depositedOn)) throw badRequest('Give the day the money landed in the bank.');
  const marketplace = await trx.selectFrom('contacts').select(['id', 'display_name', 'kind', 'ca_marketplace_collects', 'state_code']).where('id', '=', input.marketplaceId).where('org_id', '=', orgId).executeTakeFirst();
  if (!marketplace) throw notFound('That marketplace is not on the books: add it as a customer first.');
  if (marketplace.kind === 'vendor') throw badRequest(`${marketplace.display_name} is a vendor; the marketplace is the customer the sales are invoiced to.`);
  const bank = await trx.selectFrom('bank_accounts').select(['id', 'kind']).where('id', '=', input.bankAccountId).where('org_id', '=', orgId).executeTakeFirst();
  if (!bank) throw notFound('That bank account does not exist.');
  const preview = await previewSettlement(trx, orgId, marketplace.id, input.text);
  if (preview.problems.length) throw badRequest(preview.problems[0]);
  const todo = preview.orders.filter((o) => !preview.alreadyBooked.includes(o.orderRef));
  if (!todo.length) throw badRequest(preview.orders.length ? 'Every order in this report is already booked.' : 'No order to book in this report.');
  const canadian = await isCanadian(trx, orgId);
  const warnings: string[] = [];
  if (canadian && !marketplace.ca_marketplace_collects) warnings.push(`${marketplace.display_name} has no "marketplace collects tax" setting: the invoices charge tax as to any customer. Set it on the contact if the marketplace collects the tax itself.`);
  const clearing = await clearingAccount(trx, orgId, userId, marketplace.display_name);

  // 1. An invoice per order, 2. received into clearing.
  const header = Number((await trx.insertInto('marketplace_settlements').values({
    org_id: orgId, marketplace_id: marketplace.id, bank_account_id: bank.id, clearing_bank_account_id: clearing, settlement_ref: preview.settlementRef, file_name: input.fileName?.slice(0, 200) ?? null,
    period_from: preview.periodFrom, period_to: preview.periodTo, deposited_on: input.depositedOn, created_by_user_id: userId,
  }).executeTakeFirstOrThrow()).insertId);
  const invoices: { id: number; number: string; totalPaise: Paise; order: SettlementOrder }[] = [];
  for (const o of todo) {
    const inv = await createInvoice(trx, orgId, userId, {
      branchId, customerId: marketplace.id, date: o.date, dueDate: o.date, status: 'approved', orderNumber: o.orderRef.slice(0, 60),
      ...(canadian && o.province ? { placeOfSupply: o.province } : {}),
      lines: [{ description: `${o.orderRef}${o.description ? ` · ${o.description}` : ''}`.slice(0, 300), qty: 1, ratePaise: o.grossCents, ...(canadian ? {} : { gstRatePct: 0 }) }],
      notes: `Marketplace order ${o.orderRef}${preview.settlementRef ? `, settlement ${preview.settlementRef}` : ''}`,
    });
    invoices.push({ id: inv.id, number: inv.number, totalPaise: inv.totalPaise, order: o });
    await trx.insertInto('marketplace_settlement_orders').values({
      org_id: orgId, settlement_id: header, marketplace_id: marketplace.id, order_ref: o.orderRef.slice(0, 80), order_date: o.date, invoice_id: inv.id,
      gross: toSqlFromPaise(o.grossCents), marketplace_tax: toSqlFromPaise(o.taxCents), fees: toSqlFromPaise(o.feesCents),
    }).execute();
  }
  const grossPaise = invoices.reduce((t, i) => t + i.totalPaise, 0);
  const feesPaise = todo.reduce((t, o) => t + o.feesCents, 0);
  const receipt = await receivePayment(trx, orgId, userId, {
    branchId, contactId: marketplace.id, date: input.depositedOn, mode: 'other', amountPaise: grossPaise, bankAccountId: clearing,
    reference: preview.settlementRef ? `Settlement ${preview.settlementRef}` : `Settlement of ${input.depositedOn}`,
    allocations: invoices.map((i) => ({ targetType: 'invoice' as const, targetId: i.id, amountPaise: i.totalPaise })),
  });
  // 3. The fees, 4. the net to the bank.
  let feeExpenseId: number | null = null;
  if (feesPaise > 0) {
    const fee = await createExpense(trx, orgId, userId, {
      branchId, date: input.depositedOn, accountId: await feesAccount(trx, orgId), paidThroughBankAccountId: clearing, amountPaise: feesPaise, gstRatePct: 0, vendorId: null,
      reference: preview.settlementRef ?? null, notes: `${marketplace.display_name} fees on ${todo.length} order(s)`, duplicateReason: 'Marketplace fees from a settlement report.',
    });
    feeExpenseId = fee.id;
  }
  const netPaise = grossPaise - feesPaise;
  if (netPaise <= 0) throw badRequest('The fees are more than the sales: nothing reaches the bank. Check the report.');
  const transfer = await createTransfer(trx, orgId, userId, { fromBankAccountId: clearing, toBankAccountId: bank.id, date: input.depositedOn, amountPaise: netPaise, reference: preview.settlementRef ? `Settlement ${preview.settlementRef}` : null });
  const reportedNetPaise = todo.reduce((t, o) => t + o.grossCents + o.taxCents - o.feesCents, 0);
  const differencePaise = reportedNetPaise - netPaise;
  if (differencePaise) warnings.push(`The report's net (${(reportedNetPaise / 100).toFixed(2)}) differs from the net booked (${(netPaise / 100).toFixed(2)}) by ${(differencePaise / 100).toFixed(2)}: tax the marketplace collected and kept, or charged on an invoice here.`);
  await trx.updateTable('marketplace_settlements').set({
    gross: toSqlFromPaise(grossPaise), marketplace_tax: toSqlFromPaise(todo.reduce((t, o) => t + o.taxCents, 0)), fees: toSqlFromPaise(feesPaise), net: toSqlFromPaise(netPaise),
    orders: todo.length, skipped: preview.alreadyBooked.length, receipt_payment_id: receipt.id, fee_expense_id: feeExpenseId, transfer_entry_id: transfer.journalEntryId,
  }).where('id', '=', header).execute();
  return { id: header, orders: todo.length, skipped: preview.alreadyBooked.length, invoices: invoices.map((i) => i.number), grossPaise, feesPaise, netPaise, reportedNetPaise, differencePaise, warnings };
}

export async function listSettlements(ex: Executor, orgId: number) {
  const rows = await ex.selectFrom('marketplace_settlements as s').innerJoin('contacts as c', 'c.id', 's.marketplace_id').innerJoin('bank_accounts as b', 'b.id', 's.bank_account_id').leftJoin('users as u', 'u.id', 's.created_by_user_id')
    .select(['s.id', 'c.display_name as marketplace', 'b.name as bank', 's.settlement_ref', 's.file_name', 's.period_from', 's.period_to', 's.deposited_on', 's.gross', 's.marketplace_tax', 's.fees', 's.net', 's.orders', 's.skipped', 'u.name as by', 's.created_at'])
    .where('s.org_id', '=', orgId).orderBy('s.id', 'desc').limit(200).execute();
  return rows.map((r) => ({
    id: String(r.id), marketplace: r.marketplace, bank: r.bank, settlementRef: r.settlement_ref, fileName: r.file_name, periodFrom: ymd(r.period_from), periodTo: ymd(r.period_to), depositedOn: ymd(r.deposited_on)!,
    grossPaise: p(r.gross), marketplaceTaxPaise: p(r.marketplace_tax), feesPaise: p(r.fees), netPaise: p(r.net), orders: r.orders, skipped: r.skipped, by: r.by, at: new Date(r.created_at).toISOString(),
  }));
}
