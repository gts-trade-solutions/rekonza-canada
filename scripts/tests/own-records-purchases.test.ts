// Whose records a restricted person sees in the purchase, inventory and
// accountant screens, the approvals inbox and the document reports
// (lib/server/own-records.ts): their own bills, orders, vendor credits,
// receipts, expenses, payments made, stock documents and journals; another
// person's record is "not found"; an approver still sees what waits for them;
// a document report adds up only their own documents. Outside a request
// (scope null) everything is visible, as before.

import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../../lib/server/db';
import { withOwnerScope } from '../../lib/server/own-records';
import { wipeOrganizations } from '../../lib/server/seed/wipe';

void assert; void withOwnerScope;
const orgs: number[] = [];
test.after(async () => {
  if (orgs.length) await wipeOrganizations(db, orgs);
  await db.destroy();
});

// ── Purchases, payments made, payment batches, inventory documents, the vendor page ──
//
// Two clerks who see only their own records (Alice and Bob) each raise a bill,
// a purchase order, a vendor credit, a goods receipt, an expense, a payment
// made, a stock adjustment, a transfer and a production run for the same
// vendor and items, in a transaction rolled back at the end. Imports are
// loaded inside the section so the other section's imports stay its own.

interface PFixture {
  trx: import('../../lib/server/db').Trx; orgId: number; branchId: number; vendorId: number; bankId: number;
  itemId: number; partId: number; wh1: number; wh2: number; alice: number; bob: number;
  docs: Record<'alice' | 'bob', Record<string, number>>;
}

async function withPurchases(fn: (f: PFixture) => Promise<void>) {
  const { installChartOfAccounts, accountIds, CODE } = await import('../../lib/server/ledger/chart-of-accounts');
  const { createBill, createExpense } = await import('../../lib/server/services/purchases');
  const { createPurchaseOrder, createVendorCredit } = await import('../../lib/server/services/purchase-documents');
  const { receiveGoods } = await import('../../lib/server/services/order-flow');
  const { makePayment } = await import('../../lib/server/services/payments');
  const { createAdjustment } = await import('../../lib/server/services/stock-changes');
  const { createTransfer } = await import('../../lib/server/services/stock-transfers');
  const { saveBom, recordProduction } = await import('../../lib/server/services/manufacturing');
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const orgId = Number((await trx.insertInto('organizations').values({ name: 'Own Purchases Co (temporary)' }).executeTakeFirstOrThrow()).insertId);
      const branchId = Number((await trx.insertInto('branches').values({ org_id: orgId, name: 'HQ', state_code: '33', is_primary: 1, gstin: '33AAACR4849R1ZK' }).executeTakeFirstOrThrow()).insertId);
      await installChartOfAccounts(trx, orgId);
      const acc = await accountIds(trx, orgId);
      const user = async (name: string) => Number((await trx.insertInto('users').values({ org_id: orgId, email: `${name.toLowerCase()}-${orgId}@own.test`, name, role: 'accountant', is_active: 1 } as never).executeTakeFirstOrThrow()).insertId);
      const alice = await user('Alice');
      const bob = await user('Bob');
      const vendorId = Number((await trx.insertInto('contacts').values({
        org_id: orgId, kind: 'vendor', display_name: 'Shared Supplier', gst_treatment: 'registered', state_code: '33', pan: 'AAACS3333S', gstin: '33AAACS3333S1Z3',
      }).executeTakeFirstOrThrow()).insertId);
      const bankId = Number((await trx.insertInto('bank_accounts').values({
        org_id: orgId, kind: 'bank', name: 'ICICI', ledger_account_id: acc[CODE.BANK_DEFAULT], opening_balance: '0.0000',
      }).executeTakeFirstOrThrow()).insertId);
      const goods = async (name: string, sku: string) => Number((await trx.insertInto('items').values({
        org_id: orgId, kind: 'goods', name, sku, hsn_sac: '8708', uqc: 'NOS', sale_price: '200.0000', purchase_price: '100.0000', gst_rate_pct: 18, track_inventory: 1,
      }).executeTakeFirstOrThrow()).insertId);
      const itemId = await goods('Brake kit', 'BK-1');
      const partId = await goods('Brake pad', 'BP-1');
      await trx.insertInto('hsn_codes').values({ org_id: orgId, code: '8708', kind: 'hsn', description: 'Parts', gst_rate_pct: 18, is_active: 1 }).execute();
      const wh = async (name: string, primary: number) => Number((await trx.insertInto('warehouses').values({ org_id: orgId, branch_id: branchId, name, is_primary: primary, is_active: 1 } as never).executeTakeFirstOrThrow()).insertId);
      const wh1 = await wh('Main store', 1);
      const wh2 = await wh('Second store', 0);
      const bomId = await saveBom(trx, orgId, { itemId, name: 'Kit', outputQty: 1, lines: [{ itemId: partId, qty: 2 }] });

      const docs = { alice: {} as Record<string, number>, bob: {} as Record<string, number> };
      for (const [who, uid, no] of [['alice', alice, 'A-1'], ['bob', bob, 'B-1']] as const) {
        const d = docs[who];
        d.bill = (await createBill(trx, orgId, uid, {
          branchId, vendorId, vendorInvoiceNo: `INV-${no}`, date: '2026-10-05', dueDate: '2026-11-04', status: 'open',
          lines: [{ itemId: partId, qty: who === 'alice' ? 50 : 40, ratePaise: 100_00, gstRatePct: 18 }],
        })).id;
        d.po = (await createPurchaseOrder(trx, orgId, uid, { branchId, vendorId, date: '2026-10-01', lines: [{ itemId: partId, qty: 5, ratePaise: 100_00, gstRatePct: 18 }] })).id;
        d.vc = (await createVendorCredit(trx, orgId, uid, { branchId, vendorId, date: '2026-10-07', reason: `Short supply ${no}`, amountPaise: 100_00, gstRatePct: 18 })).id;
        d.grn = (await receiveGoods(trx, orgId, uid, { branchId, vendorId, date: '2026-10-06', lines: [{ itemId: partId, qty: 1, ratePaise: 100_00, gstRatePct: 18 }] })).id;
        d.expense = (await createExpense(trx, orgId, uid, {
          branchId, date: '2026-10-08', accountId: acc[CODE.RENT], paidThroughBankAccountId: bankId, amountPaise: who === 'alice' ? 500_00 : 450_00, vendorId, reference: `EXP-${no}`,
        })).id;
        d.payment = (await makePayment(trx, orgId, uid, {
          branchId, contactId: vendorId, date: '2026-10-09', mode: 'neft', amountPaise: 1_000_00, bankAccountId: bankId,
          allocations: [{ targetType: 'bill', targetId: d.bill, amountPaise: 1_000_00 }],
        })).id;
        d.adjustment = Number((await createAdjustment(trx, orgId, uid, { itemId: partId, warehouseId: wh1, date: '2026-10-10', qtyDelta: 1, reason: 'stocktake' })).id);
        d.transfer = Number((await createTransfer(trx, orgId, uid, { fromWarehouseId: wh1, toWarehouseId: wh2, date: '2026-10-11', lines: [{ itemId: partId, qty: 1 }] })).id);
        d.production = Number((await recordProduction(trx, orgId, uid, { bomId, qty: 1, date: '2026-10-12', branchId, warehouseId: wh1 })).id);
      }
      await fn({ trx, orgId, branchId, vendorId, bankId, itemId, partId, wh1, wh2, alice, bob, docs });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const notFound404 = (e: { status?: number; message?: string }) => e.status === 404 && /was not found/.test(e.message ?? '');

test("purchases and stock documents: someone else's is 'not found' on every by-id path; one's own and an admin's view open", async () => {
  const { assertOwnedRow, assertOwnedDocument } = await import('../../lib/server/own-guard');
  await withPurchases(async (f) => {
    const tables = {
      bill: 'bills', po: 'purchase_orders', vc: 'vendor_credits', grn: 'goods_receipts', expense: 'expenses', payment: 'payments',
      adjustment: 'stock_adjustments', transfer: 'stock_transfers', production: 'productions',
    } as const;
    await withOwnerScope(f.alice, async () => {
      for (const [k, table] of Object.entries(tables)) {
        await assert.doesNotReject(assertOwnedRow(f.trx, table, f.orgId, f.docs.alice[k], k), `Alice opens her own ${k}`);
        await assert.rejects(assertOwnedRow(f.trx, table, f.orgId, f.docs.bob[k], k), notFound404, `Bob's ${k} is not found for Alice`);
      }
      // Print, clone, share and email go through the document's print kind.
      for (const [kind, k] of [['bill', 'bill'], ['purchase-order', 'po'], ['vendor-credit', 'vc'], ['payment-made', 'payment']] as const) {
        await assert.doesNotReject(assertOwnedDocument(f.trx, f.orgId, kind, f.docs.alice[k]));
        await assert.rejects(assertOwnedDocument(f.trx, f.orgId, kind, f.docs.bob[k]), notFound404, `Bob's ${kind} does not print for Alice`);
      }
      await assert.doesNotReject(assertOwnedRow(f.trx, 'bills', f.orgId, 999_999_999, 'bill'), 'a number that does not exist is left to the route, which answers its own "not found"');
    });
    await withOwnerScope(null, async () => {
      for (const [k, table] of Object.entries(tables)) {
        await assert.doesNotReject(assertOwnedRow(f.trx, table, f.orgId, f.docs.bob[k], k), `an admin opens Bob's ${k}`);
      }
    });
    // Paying or crediting someone else's bill by its number is refused too.
    const { makePayment } = await import('../../lib/server/services/payments');
    const { createVendorCredit } = await import('../../lib/server/services/purchase-documents');
    await withOwnerScope(f.alice, async () => {
      await assert.rejects(makePayment(f.trx, f.orgId, f.alice, {
        branchId: f.branchId, contactId: f.vendorId, date: '2026-10-20', mode: 'neft', amountPaise: 10_00, bankAccountId: f.bankId,
        allocations: [{ targetType: 'bill', targetId: f.docs.bob.bill, amountPaise: 10_00 }],
      }), notFound404, "Alice cannot pay Bob's bill");
      await assert.rejects(createVendorCredit(f.trx, f.orgId, f.alice, {
        branchId: f.branchId, vendorId: f.vendorId, date: '2026-10-20', reason: 'Return', againstBillId: f.docs.bob.bill, amountPaise: 10_00, gstRatePct: 18,
      }), notFound404, "nor credit it");
    });
    // A record with no creator (old or seeded) is not a restricted person's.
    await f.trx.updateTable('bills').set({ created_by_user_id: null }).where('id', '=', f.docs.alice.bill).execute();
    await withOwnerScope(f.alice, () => assert.rejects(assertOwnedRow(f.trx, 'bills', f.orgId, f.docs.alice.bill, 'bill'), notFound404));
  });
});

test("the vendor's page lists only the clerk's own bills, orders, credits, payments and expenses, and its chart adds up only those", async () => {
  const { contactTransactions, contactIncome } = await import('../../lib/server/services/contact-activity');
  const { outstandingBeyondDocuments } = await import('../../lib/server/services/party-outstanding');
  await withPurchases(async (f) => {
    const kinds = (rows: { kind: string; id: string }[]) => rows.map((r) => `${r.kind}:${r.id}`).sort();
    const mine = (who: 'alice' | 'bob') => [
      `bill:${f.docs[who].bill}`, `purchase_order:${f.docs[who].po}`, `vendor_credit:${f.docs[who].vc}`,
      `payment_made:${f.docs[who].payment}`, `expense:${f.docs[who].expense}`,
    ];
    const all = await withOwnerScope(null, () => contactTransactions(f.trx, f.orgId, f.vendorId, { sales: false, purchases: true }));
    const alices = await withOwnerScope(f.alice, () => contactTransactions(f.trx, f.orgId, f.vendorId, { sales: false, purchases: true }));
    for (const k of [...mine('alice'), ...mine('bob')]) assert.ok(kinds(all).includes(k), `the admin sees ${k}`);
    for (const k of mine('alice')) assert.ok(kinds(alices).includes(k), `Alice sees her ${k}`);
    for (const k of mine('bob')) assert.ok(!kinds(alices).includes(k), `Alice does not see Bob's ${k}`);

    const total = (m: { amountPaise: number }[]) => m.reduce((t, x) => t + x.amountPaise, 0);
    const chartAll = await withOwnerScope(null, () => contactIncome(f.trx, f.orgId, f.vendorId, 'vendor', 'this_fy', 'accrual', '2026-11-30'));
    const chartAlice = await withOwnerScope(f.alice, () => contactIncome(f.trx, f.orgId, f.vendorId, 'vendor', 'this_fy', 'accrual', '2026-11-30'));
    assert.ok(total(chartAlice) > 0 && total(chartAll) > total(chartAlice), 'what was bought: Alice\'s bills only');
    const cashAlice = await withOwnerScope(f.alice, () => contactIncome(f.trx, f.orgId, f.vendorId, 'vendor', 'this_fy', 'cash', '2026-11-30'));
    assert.equal(total(cashAlice), 1_000_00, 'paid: Alice\'s payment only');

    // Opening bills and journals have no creator: a restricted person's totals leave them out.
    assert.equal((await withOwnerScope(f.alice, () => outstandingBeyondDocuments(f.trx, f.orgId, [f.vendorId]))).size, 0);

    // The item is shared; its Transactions tab lists only Alice's documents for her.
    const { itemTransactions } = await import('../../lib/server/services/item-activity');
    const onItem = (rows: { kind: string; id: string }[]) => rows.map((r) => `${r.kind}:${r.id}`).sort();
    const itemAlice = onItem(await withOwnerScope(f.alice, () => itemTransactions(f.trx, f.orgId, f.partId, { sales: true, purchases: true })));
    assert.deepEqual(itemAlice, [`bill:${f.docs.alice.bill}`, `purchase_order:${f.docs.alice.po}`].sort());
    assert.equal((await withOwnerScope(null, () => itemTransactions(f.trx, f.orgId, f.partId, { sales: true, purchases: true }))).length, 4);
  });
});

test('stock transfers, production runs and landed-cost charges list only the clerk\'s own; an admin lists all', async () => {
  const { listTransfers } = await import('../../lib/server/services/stock-transfers');
  const { listProductions } = await import('../../lib/server/services/manufacturing');
  const { chargeLines, allocateLandedCost } = await import('../../lib/server/services/landed-cost');
  const { createBill } = await import('../../lib/server/services/purchases');
  await withPurchases(async (f) => {
    const ids = (rows: { id: string }[]) => rows.map((r) => Number(r.id)).sort();
    assert.deepEqual(ids(await withOwnerScope(f.alice, () => listTransfers(f.trx, f.orgId))), [f.docs.alice.transfer]);
    assert.deepEqual(ids(await withOwnerScope(null, () => listTransfers(f.trx, f.orgId))), [f.docs.alice.transfer, f.docs.bob.transfer].sort());
    assert.deepEqual(ids(await withOwnerScope(f.bob, () => listProductions(f.trx, f.orgId))), [f.docs.bob.production]);
    assert.equal((await withOwnerScope(null, () => listProductions(f.trx, f.orgId))).length, 2);

    // A freight bill each: Alice spreads only her own charge, and only over her own goods.
    const { accountIds, CODE } = await import('../../lib/server/ledger/chart-of-accounts');
    const acc = await accountIds(f.trx, f.orgId);
    const freight = (uid: number, no: string, ratePaise: number) => createBill(f.trx, f.orgId, uid, {
      branchId: f.branchId, vendorId: f.vendorId, vendorInvoiceNo: no, date: '2026-10-06', dueDate: '2026-11-05', status: 'open',
      lines: [{ accountId: acc[CODE.FREIGHT], description: 'Freight', qty: 1, ratePaise, gstRatePct: 0 }],
    });
    const fa = await freight(f.alice, 'FR-A', 300_00);
    const fb = await freight(f.bob, 'FR-B', 250_00);
    const charges = await withOwnerScope(f.alice, () => chargeLines(f.trx, f.orgId));
    assert.ok(charges.some((c) => c.billId === String(fa.id)), 'Alice sees her freight');
    assert.ok(!charges.some((c) => c.billId === String(fb.id)), "and not Bob's");
    const bobCharge = (await withOwnerScope(null, () => chargeLines(f.trx, f.orgId))).find((c) => c.billId === String(fb.id))!;
    await withOwnerScope(f.alice, () => assert.rejects(
      allocateLandedCost(f.trx, f.orgId, f.alice, { goodsBillId: f.docs.alice.bill, chargeLineId: Number(bobCharge.lineId), method: 'value' }),
      notFound404, "Bob's charge cannot be spread by Alice",
    ));
  });
});

test('every purchase and stock route checks the creator: lists narrow, by-id methods refuse someone else\'s record', async () => {
  // The route handlers need a signed-in request, so this reads them: each
  // list narrows with ownedBy/ownerScope and each by-id method looks up the
  // creator before doing anything (the behaviour itself is proved above).
  const { readFileSync } = await import('node:fs');
  const src = (p: string) => readFileSync(new URL(`../../app/api/${p}`, import.meta.url), 'utf8');
  for (const p of ['bills/route.ts', 'purchase-documents/route.ts', 'goods-receipts/route.ts', 'bills-of-entry/route.ts', 'recurring-purchases/route.ts', 'expenses/route.ts', 'payments/route.ts', 'inventory/route.ts']) {
    assert.match(src(p), /ownedBy\(|ownerScope\(\)/, `${p} narrows its list`);
  }
  const byId: [string, number][] = [
    ['bills/[id]/route.ts', 4], ['purchase-orders/[id]/route.ts', 3], ['vendor-credits/[id]/route.ts', 3], ['goods-receipts/[id]/route.ts', 3],
    ['bills-of-entry/[id]/route.ts', 2], ['recurring-purchases/[id]/route.ts', 2], ['expenses/[id]/route.ts', 3], ['payments/[id]/route.ts', 4],
    ['inventory/adjustments/[id]/route.ts', 3], ['stock-transfers/[id]/route.ts', 3], ['manufacturing/[id]/route.ts', 3],
  ];
  for (const [p, methods] of byId) {
    const s = src(p);
    const handlers = s.split(/export const (?:GET|POST|PUT|PATCH|DELETE) = route\(/).slice(1);
    assert.equal(handlers.length, methods, `${p} has ${methods} methods`);
    handlers.forEach((h, i) => assert.match(h.split(/\n\);?\n/)[0], /assertOwned(Row)?\(/, `${p} method ${i + 1} checks the creator`));
  }
  for (const p of ['purchase-documents/route.ts', 'goods-receipts/route.ts', 'bills-of-entry/route.ts', 'recurring-purchases/route.ts', 'stock-transfers/route.ts', 'manufacturing/route.ts', 'payments/route.ts', 'landed-costs/route.ts', 'order-lines/route.ts', 'print/[kind]/[id]/route.ts', 'clone/route.ts', 'share/route.ts', 'email/route.ts']) {
    assert.match(src(p), /assertOwned(Row|Document)?\(|assertDecidable\(/, `${p} checks the creator of the record it acts on`);
  }
});

// ── Reports, journals, approvals, time / projects / claims ──
//
// Alice and Bob (sales, restricted) each raise an invoice on one shared
// customer and a bill on one shared supplier; Carol is an accountant who
// approves journals. Each test runs in a transaction rolled back at the end.

import type { Trx } from '../../lib/server/db';
import { installChartOfAccounts, accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { createInvoice } from '../../lib/server/services/sales';
import { createBill as createBillR } from '../../lib/server/services/purchases';
import { isCompanyWide, OWN_REPORTS } from '../../lib/server/own-records';
import { salesBy, partyBalances, purchasesByVendor } from '../../lib/server/reports/analysis';
import { partyRegister, salesSummary, projectSummary } from '../../lib/server/reports/zoho-reports';
import { ageing } from '../../lib/server/reports/statements';
import { postManualJournal, editJournal, deleteJournal } from '../../lib/server/services/journals';
import { requestReversal, reversalRegister } from '../../lib/server/services/voucher-reversals';
import { saveRule, assertDecidable, recentDecisions } from '../../lib/server/services/approvals';
import { saveJournal, approveHeldJournal, listHeldJournals } from '../../lib/server/services/held-journals';
import { saveProject, visibleProjectIds, assertProjectVisible, logTime } from '../../lib/server/services/projects';

interface Book {
  trx: Trx; orgId: number; branchId: number; acc: Record<string, number>;
  alice: number; bob: number; carol: number; customer: number; vendor: number;
}

async function withBook(fn: (b: Book) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const orgId = Number((await trx.insertInto('organizations').values({ name: 'Own Reports Co (temporary)' }).executeTakeFirstOrThrow()).insertId);
      const branchId = Number((await trx.insertInto('branches').values({ org_id: orgId, name: 'HQ', state_code: '33', is_primary: 1 }).executeTakeFirstOrThrow()).insertId);
      await installChartOfAccounts(trx, orgId);
      const user = async (name: string, role: 'sales' | 'accountant') =>
        Number((await trx.insertInto('users').values({ org_id: orgId, name, email: `${name}-${orgId}@own-reports.test`, role }).executeTakeFirstOrThrow()).insertId);
      const contact = async (kind: 'customer' | 'vendor', name: string) =>
        Number((await trx.insertInto('contacts').values({ org_id: orgId, kind, display_name: name, state_code: '33', gst_treatment: 'unregistered' } as never).executeTakeFirstOrThrow()).insertId);
      const b: Book = {
        trx, orgId, branchId, acc: await accountIds(trx, orgId),
        alice: await user('alice', 'sales'), bob: await user('bob', 'sales'), carol: await user('carol', 'accountant'),
        customer: await contact('customer', 'Shared Buyer'), vendor: await contact('vendor', 'Shared Supplier'),
      };
      for (const [who, rupees] of [[b.alice, 1_000], [b.bob, 2_500]] as const) {
        await createInvoice(trx, orgId, who, {
          branchId, customerId: b.customer, date: '2026-08-01', dueDate: '2026-08-31', status: 'approved',
          lines: [{ description: 'Work', qty: 1, ratePaise: rupees * 100, gstRatePct: 0 }],
        });
        await createBillR(trx, orgId, who, {
          branchId, vendorId: b.vendor, vendorInvoiceNo: `S-${who}`, date: '2026-08-02', dueDate: '2026-09-01', status: 'open',
          duplicateReason: 'Separate test bills', lines: [{ description: 'Stock', qty: 1, ratePaise: (rupees / 10) * 100, gstRatePct: 0 }],
        });
      }
      await fn(b);
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const rentBy = (b: Book, rupees: number) => ({
  branchId: b.branchId, date: '2026-08-05', memo: `Rent ${rupees}`,
  lines: [{ accountId: b.acc[CODE.RENT], debitPaise: rupees * 100 }, { accountId: b.acc[CODE.CASH], creditPaise: rupees * 100 }],
});
const W = { from: '2026-04-01', to: '2027-03-31' };

test("a document report adds up only the restricted person's own documents; an admin's adds up everyone's", async () => {
  await withBook(async (b) => {
    const sales = async () => (await salesBy(b.trx, b.orgId, 'customer', W)).reduce((t, r) => t + r.totalPaise, 0);
    assert.equal(await sales(), 3_500_00, 'scope null (an admin): both invoices');
    await withOwnerScope(b.alice, async () => {
      assert.equal(await sales(), 1_000_00, 'Alice: her own invoice only');
      const vendors = await partyBalances(b.trx, b.orgId, 'vendor', W);
      assert.deepEqual(vendors.map((v) => v.invoicedPaise), [100_00], 'her own bill on the shared supplier');
      const owed = await ageing(b.trx, b.orgId, 'receivable', '2026-10-15');
      assert.equal(owed.grandTotalPaise, 1_000_00, 'her receivable, read off her own open invoice');
      assert.equal(owed.rows[0].buckets['31–45'], 1_000_00, 'aged from its due date');
      assert.equal((await purchasesByVendor(b.trx, b.orgId, W)).reduce((t, r) => t + r.totalPaise, 0), 100_00);
      assert.equal((await partyRegister(b.trx, b.orgId, 'customer', W)).length, 1);
      assert.equal((await salesSummary(b.trx, b.orgId, W)).reduce((t, r) => t + r.invoices, 0), 1);
    });
    await withOwnerScope(b.bob, async () => {
      assert.equal(await sales(), 2_500_00, 'Bob: his own');
    });
    assert.equal((await ageing(b.trx, b.orgId, 'receivable', '2026-10-15')).grandTotalPaise, 3_500_00, "the admin's ageing is the ledger's, both invoices");
  });
});

test('journals: a restricted person changes, deletes and reverses only the entries they posted; the register shows only theirs', async () => {
  await withBook(async (b) => {
    const mine = await postManualJournal(b.trx, b.orgId, b.alice, rentBy(b, 100));
    const his = await postManualJournal(b.trx, b.orgId, b.bob, rentBy(b, 200));
    await withOwnerScope(b.alice, async () => {
      await assert.rejects(editJournal(b.trx, b.orgId, b.alice, his.id, rentBy(b, 1)), notFound404, "Bob's journal is not found for Alice");
      await assert.rejects(deleteJournal(b.trx, b.orgId, b.alice, his.id, 'test'), notFound404);
      await assert.rejects(requestReversal(b.trx, b.orgId, b.alice, his.id, { date: '2026-08-06', reason: 'Not hers' }), notFound404);
      const r = await requestReversal(b.trx, b.orgId, b.alice, mine.id, { date: '2026-08-06', reason: 'Wrong month' });
      assert.equal(r.held, false, 'her own reverses');
    });
    await requestReversal(b.trx, b.orgId, b.bob, his.id, { date: '2026-08-06', reason: 'His mistake' });
    await withOwnerScope(b.alice, async () => {
      const pairs = await reversalRegister(b.trx, b.orgId);
      assert.deepEqual(pairs.map((p) => p.entryId), [String(mine.id)], 'only the pair that is hers');
    });
    assert.equal((await reversalRegister(b.trx, b.orgId)).length, 2, 'an admin sees both pairs');
  });
});

test('approvals: the approver opens what waits for them though someone else entered it, and nothing else of theirs', async () => {
  await withBook(async (b) => {
    await saveRule(b.trx, b.orgId, { documentType: 'journal', thresholdPaise: 0, approverRole: 'accountant', isActive: true });
    const held = await saveJournal(b.trx, b.orgId, b.bob, rentBy(b, 300));
    assert.ok(held.held);
    const bobsInvoice = Number((await b.trx.selectFrom('invoices').select('id').where('org_id', '=', b.orgId).where('created_by_user_id', '=', b.bob).executeTakeFirstOrThrow()).id);
    await withOwnerScope(b.carol, async () => {
      await assertDecidable(b.trx, b.orgId, 'accountant', 'journal', held.id);
      await assert.rejects(assertDecidable(b.trx, b.orgId, 'accountant', 'invoice', bobsInvoice), notFound404, "Bob's invoice, not waiting for her, is not found");
      await approveHeldJournal(b.trx, b.orgId, { userId: b.carol, role: 'accountant' }, held.id);
      assert.ok((await recentDecisions(b.trx, b.orgId)).some((d) => d.action === 'approved'), 'her own decision is in her history');
    });
    await withOwnerScope(b.alice, async () => {
      await assert.rejects(assertDecidable(b.trx, b.orgId, 'sales', 'journal', held.id), notFound404, 'Alice is not its approver');
      assert.equal((await recentDecisions(b.trx, b.orgId)).length, 0, "nothing of Bob's or Carol's in Alice's history");
      assert.equal((await listHeldJournals(b.trx, b.orgId)).length, 0);
    });
  });
});

test('projects: a restricted person opens the ones they set up or work on, and sees their own time on them', async () => {
  await withBook(async (b) => {
    const project = (who: number, name: string, users: number[] = []) => saveProject(b.trx, b.orgId, who, {
      customerId: b.customer, name, billingMethod: 'project_hours', ratePaise: 1_000_00, users: users.map((userId) => ({ userId })),
    } as never);
    const alices = await project(b.alice, 'Alice project');
    const bobs = await project(b.bob, 'Bob project', [b.alice]);
    const carols = await project(b.carol, 'Carol project');
    for (const who of [b.alice, b.bob]) await logTime(b.trx, b.orgId, who, { projectId: bobs, userId: who, date: '2026-08-03', minutes: who === b.alice ? 60 : 120 });
    await withOwnerScope(b.alice, async () => {
      assert.deepEqual((await visibleProjectIds(b.trx, b.orgId))!.sort(), [alices, bobs].sort(), 'her own, and the one she is a member of');
      await assert.rejects(assertProjectVisible(b.trx, b.orgId, carols), notFound404);
      const rows = await projectSummary(b.trx, b.orgId, W);
      assert.deepEqual(rows.map((r) => r.name).sort(), ['Alice project', 'Bob project']);
      assert.equal(rows.find((r) => r.name === 'Bob project')!.hours, 1, 'her own hour, not Bob\'s two');
    });
    assert.equal((await projectSummary(b.trx, b.orgId, W)).find((r) => r.name === 'Bob project')!.hours, 3, 'an admin sees all the time');
  });
});

test('every report open to a restricted person reads their own documents; the ledger reports stay company-wide', () => {
  const q = (r: string) => new URLSearchParams(`report=${r}`);
  assert.ok(OWN_REPORTS.size >= 25);
  for (const r of OWN_REPORTS) assert.equal(isCompanyWide('/api/reports', q(r)), false, r);
  for (const r of ['trial-balance', 'profit-and-loss', 'balance-sheet', 'schedule-iii-balance-sheet', 'profit-and-loss-grouped', 'general-ledger', 'cash-flow',
    'fund-flow', 'business-ratios', 'movement-of-equity', 'account-type-summary', 'inventory-valuation', 'committed-stock', 'reconciliation-status',
    'realised-fx', 'unrealised-fx', 'abc-classification', 'system-mails', 'portal-activities']) {
    assert.equal(isCompanyWide('/api/reports', q(r)), true, r);
  }
});

test("admin requests: a restricted person's request naming someone else's entry is not kept (it would tell its number); their own is", async () => {
  const { requireAdminApproval } = await import('../../lib/server/services/admin-requests');
  const orgId = Number((await db.insertInto('organizations').values({ name: `Own Requests ${Date.now()}`, fiscal_year_start_month: 4, base_currency: 'INR' } as never).executeTakeFirstOrThrow()).insertId);
  orgs.push(orgId);
  const branchId = Number((await db.insertInto('branches').values({ org_id: orgId, name: 'HQ', state_code: '33', is_primary: 1 } as never).executeTakeFirstOrThrow()).insertId);
  const mk = async (name: string, role: 'admin' | 'accountant') => {
    const id = Number((await db.insertInto('users').values({ org_id: orgId, name, email: `${name}-${orgId}@own-req.test`, password_hash: 'x', role, is_active: 1, home_branch_id: branchId } as never).executeTakeFirstOrThrow()).insertId);
    return { userId: id, orgId, name, email: `${name}-${orgId}@own-req.test`, role, homeBranchId: branchId, activeBranchId: branchId, seesAll: role === 'admin' } as import('../../lib/server/auth/session').SessionUser;
  };
  await mk('Asha', 'admin');
  const kumar = await mk('Kumar', 'accountant');
  const ravi = await mk('Ravi', 'accountant');
  const entry = async (no: number, by: number) => Number((await db.insertInto('journal_entries').values({
    org_id: orgId, branch_id: branchId, entry_no: no, entry_date: '2026-11-01', memo: `Entry ${no}`, source_type: 'manual', total_debit: '1.0000', total_credit: '1.0000', posted_by_user_id: by,
  } as never).executeTakeFirstOrThrow()).insertId);
  const ravis = await entry(9001, ravi.userId);
  const kumars = await entry(9002, kumar.userId);
  const ask = (entryId: number) => {
    const r = new Request('http://localhost/api/journal', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entryId, date: '2026-11-28', reason: 'Wrong account' }) });
    return requireAdminApproval(r, '/api/journal', kumar).then(() => null, (e: { code?: string; message: string }) => e);
  };
  assert.equal(await ask(ravis), null, "Ravi's entry: no request is kept; the route will answer 'not found'");
  const own = await ask(kumars);
  assert.equal(own?.code, 'sent_for_approval', 'his own entry goes to the admin');
  const kept = await db.selectFrom('admin_requests').select('label').where('org_id', '=', orgId).execute();
  assert.deepEqual(kept.map((k) => k.label), ['reverse journal entry #9002'], "only his own; Ravi's number is nowhere");
});

// ── The company-wide gate, the screens, Home and the vendor's year to date (builder B) ──

import { ownHome } from '../../lib/server/reports/own-home';
import { vendorFyTaxable } from '../../lib/server/services/purchases';
import { isCompanyWideScreen, OWN_REPORTS as SHARED_OWN_REPORTS } from '../../lib/own-reports';
import { readFileSync } from 'node:fs';

test("Home for a restricted person adds up only the documents they raised; the company's totals are not in it", async () => {
  await withBook(async (b) => {
    const a = await ownHome(b.trx, b.orgId, b.alice, W, '2026-11-30');
    assert.equal(a.own, true);
    assert.equal(a.receivables.outstandingPaise, 1_000_00, "Alice's customers owe her ₹1,000 invoice, not Bob's ₹2,500");
    assert.equal(a.receivables.overduePaise, 1_000_00, 'due on 31 August, so overdue by 30 November');
    assert.equal(a.payables.outstandingPaise, 100_00, 'her own ₹100 bill');
    assert.equal(a.raised.invoicedPaise, 1_000_00);
    assert.equal(a.recentInvoices.length, 1);
    assert.equal(a.recentBills.length, 1);
    const bob = await ownHome(b.trx, b.orgId, b.bob, W, '2026-11-30');
    assert.equal(bob.receivables.outstandingPaise, 2_500_00);
    assert.ok(!('position' in a) && !('profitAndLoss' in a) && !('cash' in a), 'no control-account, P&L or bank figures');
  });
});

test("the vendor page's year-to-date billing counts the person's own bills; the TDS deduction still counts every bill", async () => {
  await withBook(async (b) => {
    assert.equal(await vendorFyTaxable(b.trx, b.orgId, b.vendor, '2026-11-30'), 350_00, 'the law: everything billed this year');
    assert.equal(await vendorFyTaxable(b.trx, b.orgId, b.vendor, '2026-11-30', undefined, b.alice), 100_00, "Alice's own bill only");
  });
});

test('the company-wide gate: reviewed areas are refused; what a restricted person needs to raise their own documents stays open', () => {
  const q = (s = '') => new URLSearchParams(s);
  for (const p of ['/api/payment-batches', '/api/payments/bulk', '/api/duplicate-reviews', '/api/exceptions', '/api/report-schedules', '/api/report-files/4',
    '/api/job-work', '/api/inbound/statements', '/api/inventory/reports', '/api/settings/backups', '/api/dashboard/extras']) {
    assert.equal(isCompanyWide(p, q()), true, p);
  }
  // The collections workbench and the reminders queue list one's own invoices (builder A), so they stay open.
  assert.equal(isCompanyWide('/api/collections', q()), false);
  assert.equal(isCompanyWide('/api/reminders', q()), false);
  assert.equal(isCompanyWide('/api/cost-centres', q('from=2026-04-01&to=2026-11-30')), true, "the cost centres' profit and loss");
  assert.equal(isCompanyWide('/api/cost-centres', q()), false, 'the list of centres to post to');
  assert.equal(isCompanyWide('/api/audit/output', q(), 'POST'), false, 'their own prints still go in the audit trail');
  assert.equal(isCompanyWide('/api/audit', q()), true);
  // GST: the returns are company-wide; one document's IRN and e-way bill are not (the route checks the document is theirs).
  assert.equal(isCompanyWide('/api/gst', q('view=gstr1&period=2026-11')), true);
  assert.equal(isCompanyWide('/api/gst', q('view=einvoices')), true, 'the IRN register of everyone');
  assert.equal(isCompanyWide('/api/gst', q('view=eway-bills')), true);
  assert.equal(isCompanyWide('/api/gst', q('view=einvoice-preview&invoiceId=9')), false);
  assert.equal(isCompanyWide('/api/gst', q('view=eway-check&invoiceId=9')), false);
  assert.equal(isCompanyWide('/api/gst', q(), 'POST'), false, 'submit or cancel an IRN, generate or change an e-way bill');
  assert.equal(isCompanyWide('/api/gst/returns', q(), 'POST'), true, 'filing a return is not one document');
  for (const p of ['/api/masters', '/api/accounts', '/api/tax-rates', '/api/items', '/api/contacts', '/api/settings/numbering', '/api/company-lookup', '/api/hsn-codes', '/api/print/bill/4', '/api/dashboard']) {
    assert.equal(isCompanyWide(p, q()), false, p);
  }
  // The GST route checks the document's creator on every per-document view and action.
  const src = readFileSync('app/api/gst/route.ts', 'utf8');
  for (const a of ["'submit-einvoice'", "'cancel-einvoice'", "'update-eway-vehicle'", "'extend-eway-bill'", "'cancel-eway-bill'"]) {
    const at = src.indexOf(`input.action === ${a}`);
    assert.ok(at > 0 && /assertOwn(Doc|EwayBill)\(/.test(src.slice(at, at + 260)), a);
  }
  assert.match(src.slice(src.indexOf("case 'einvoice-preview'"), src.indexOf("case 'eway-bills'")), /assertOwnDoc[\s\S]*assertOwnDoc/);
  // The duplicate-bill warning stands for them, without another person's number, link or amount.
  assert.match(readFileSync('lib/server/services/bill-duplicates.ts', 'utf8'), /canSee\(r\.createdBy\) \?[\s\S]*internalNo: OTHERS/);
  // The chart of accounts and the bank accounts reach them without figures.
  assert.match(readFileSync('app/api/accounts/route.ts', 'utf8'), /hideFigures = ownerScope\(\) !== null/);
  assert.match(readFileSync('app/api/masters/route.ts', 'utf8'), /openingBalancePaise: ownerScope\(\) === null/);
});

test('the screens: the menu and the Reports centre read the same list as the server', () => {
  assert.equal(SHARED_OWN_REPORTS, OWN_REPORTS, 'one list, not a copy');
  for (const p of ['/reports/balance-sheet', '/reports/profit-and-loss', '/reports/general-ledger', '/reports/trial-balance', '/reports/stock-ageing',
    '/reports/scheduled', '/banking', '/banking/reconcile', '/gst/gstr1', '/payroll/runs', '/accountant/audit-trail', '/accountant/budgets?tab=costing',
    '/purchases/payment-batches', '/purchases/duplicate-bills', '/sales/overdue-interest', '/exceptions', '/checklist', '/analytics', '/tally/import',
    '/sales/customers/12/statement', '/purchases/vendors/7/statement', '/sales/customers/statements']) {
    assert.equal(isCompanyWideScreen(p), true, p);
  }
  for (const p of ['/dashboard', '/reports', '/reports/sales-by-customer', '/reports/ar-ageing', '/reports/invoice-details', '/reports/payments-made',
    '/reports/journal-report', '/sales/invoices', '/sales/invoices/4', '/purchases/bills', '/accountant/journals', '/accountant/reversed-vouchers',
    '/accountant/chart-of-accounts', '/approvals', '/projects', '/settings', '/documents', '/sales/customers/12', '/purchases/vendors/7',
    '/sales/collections', '/sales/reminders']) {
    assert.equal(isCompanyWideScreen(p), false, p);
  }
  for (const r of OWN_REPORTS) assert.equal(isCompanyWideScreen(`/reports/${r}`), false, r);
  // The shell shows the plain-words message with a slot the tests read; the sidebar and Reports centre filter by the same list.
  assert.match(readFileSync('components/layout/company-wide-guard.tsx', 'utf8'), /data-slot="company-wide-message"/);
  assert.match(readFileSync('components/layout/sidebar.tsx', 'utf8'), /isCompanyWideScreen/);
  assert.match(readFileSync('app/(app)/reports/page.tsx', 'utf8'), /isCompanyWideScreen/);
  assert.match(readFileSync('app/(app)/dashboard/page.tsx', 'utf8'), /seesAll === false\) return <OwnHome/);
});

test("the duplicate-bill check still warns a restricted person, without another person's bill number, date or amount", async () => {
  const { findBillDuplicates } = await import('../../lib/server/services/bill-duplicates');
  await withBook(async (b) => {
    const ask = () => findBillDuplicates(b.trx, b.orgId, { vendorId: b.vendor, vendorInvoiceNo: `S-${b.bob}` });
    const admin = await ask();
    assert.ok(admin.exact && admin.exact.totalPaise === 250_00 && admin.exact.internalNo !== "another person's entry", 'an admin sees the twin');
    await withOwnerScope(b.alice, async () => {
      const a = await ask();
      assert.ok(a.exact, 'the warning stands');
      assert.equal(a.exact!.internalNo, "another person's entry");
      assert.equal(a.exact!.totalPaise, 0);
      assert.equal(a.exact!.href, '');
      assert.equal(a.exact!.date, '');
    });
    await withOwnerScope(b.bob, async () => {
      assert.notEqual((await ask()).exact!.internalNo, "another person's entry", 'his own bill is named');
    });
  });
});
