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
    assert.match(src(p), /assertOwned(Row|Document)?\(/, `${p} checks the creator of the record it acts on`);
  }
});

// ── Reports, journals, approvals, time / projects / claims ──
