// The client's query list, item 3: "Service Invoice Number not auto filled".
// A new document's form shows the number its series will give it, read without
// taking it (services/numbering.ts peekNextNumber, GET /api/numbering/next).
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/qlist-item3.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db, type Trx } from '../../lib/server/db';
import { installChartOfAccounts, accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { NEXT_NUMBER_KINDS, peekNextNumber } from '../../lib/server/services/numbering';
import { createInvoice } from '../../lib/server/services/sales';
import { createRetainer } from '../../lib/server/services/sales-documents';
import { receivePayment } from '../../lib/server/services/payments';
import { saveVoucherType } from '../../lib/server/services/voucher-types';

interface Book { trx: Trx; orgId: number; branchId: number; branch2: number; customer: number; bankId: number }

async function withBook(fn: (b: Book) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const orgId = Number((await trx.insertInto('organizations').values({ name: 'Next Number Co' }).executeTakeFirstOrThrow()).insertId);
      const branchId = Number((await trx.insertInto('branches').values({ org_id: orgId, name: 'Chennai', state_code: '33', is_primary: 1 }).executeTakeFirstOrThrow()).insertId);
      const branch2 = Number((await trx.insertInto('branches').values({ org_id: orgId, name: 'Madurai', state_code: '33', is_primary: 0 }).executeTakeFirstOrThrow()).insertId);
      await installChartOfAccounts(trx, orgId);
      const acc = await accountIds(trx, orgId) as Record<string, number>;
      const bankId = Number((await trx.insertInto('bank_accounts').values({ org_id: orgId, kind: 'bank', name: 'Current', ledger_account_id: acc[CODE.BANK_DEFAULT], opening_balance: '0.0000' }).executeTakeFirstOrThrow()).insertId);
      const customer = Number((await trx.insertInto('contacts').values({
        org_id: orgId, kind: 'customer', display_name: 'Buyer', state_code: '33', gst_treatment: 'unregistered',
      } as never).executeTakeFirstOrThrow()).insertId);
      await fn({ trx, orgId, branchId, branch2, customer, bankId });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const DATE = '2026-11-30';

test('a service invoice: the number shown is the number the save assigns, and showing it takes nothing', async () => {
  await withBook(async (b) => {
    const first = await peekNextNumber(b.trx, b.orgId, { kind: 'retainer', branchId: b.branchId, date: DATE });
    assert.equal(first.number, 'RET/26-27/0001');
    assert.equal(first.editable, false, 'the retainer API numbers by its series only');
    // Asked twice, the counter has not moved.
    assert.equal((await peekNextNumber(b.trx, b.orgId, { kind: 'retainer', branchId: b.branchId, date: DATE })).number, 'RET/26-27/0001');
    const made = await createRetainer(b.trx, b.orgId, null, { branchId: b.branchId, customerId: b.customer, date: DATE, description: 'Advance for the audit', amountPaise: 500000 });
    assert.equal(made.number, first.number);
    assert.equal((await peekNextNumber(b.trx, b.orgId, { kind: 'retainer', branchId: b.branchId, date: DATE })).number, 'RET/26-27/0002');
  });
});

test('a payment received: the Payment # shown is the one recorded', async () => {
  await withBook(async (b) => {
    const shown = await peekNextNumber(b.trx, b.orgId, { kind: 'payment-received', branchId: b.branchId, date: DATE });
    assert.equal(shown.number, 'RCPT/26-27/0001');
    const paid = await receivePayment(b.trx, b.orgId, null, { branchId: b.branchId, contactId: b.customer, date: DATE, mode: 'neft', amountPaise: 100000, bankAccountId: b.bankId });
    assert.equal(paid.number, shown.number);
    assert.equal((await peekNextNumber(b.trx, b.orgId, { kind: 'payment-received', branchId: b.branchId, date: DATE })).number, 'RCPT/26-27/0002');
    // Payments made are a series of their own.
    assert.equal((await peekNextNumber(b.trx, b.orgId, { kind: 'payment-made', branchId: b.branchId, date: DATE })).number, 'PAY/26-27/0001');
  });
});

test('an invoice: per branch, per voucher type and per financial year; the number may be typed', async () => {
  await withBook(async (b) => {
    const shown = await peekNextNumber(b.trx, b.orgId, { kind: 'invoice', branchId: b.branchId, date: DATE });
    assert.equal(shown.number, 'INV/26-27/0001');
    assert.equal(shown.editable, true, 'a tax invoice accepts a typed number');
    const inv = await createInvoice(b.trx, b.orgId, null, {
      branchId: b.branchId, customerId: b.customer, date: DATE, dueDate: DATE, status: 'sent',
      lines: [{ description: 'Service', qty: 1, ratePaise: 100000, gstRatePct: 18, hsnSac: '998311' }],
    } as never);
    assert.equal(inv.number, shown.number);
    assert.equal((await peekNextNumber(b.trx, b.orgId, { kind: 'invoice', branchId: b.branchId, date: DATE })).number, 'INV/26-27/0002');
    // The second branch keeps its own series; next year starts at one.
    assert.equal((await peekNextNumber(b.trx, b.orgId, { kind: 'invoice', branchId: b.branch2, date: DATE })).number, 'INV/26-27/0001');
    assert.equal((await peekNextNumber(b.trx, b.orgId, { kind: 'invoice', branchId: b.branchId, date: '2027-04-02' })).number, 'INV/27-28/0001');
    // A voucher type has its own prefix and count.
    const vt = await saveVoucherType(b.trx, b.orgId, { docType: 'INV', code: 'EXP', name: 'Export invoice', prefix: 'EXPO' });
    assert.equal((await peekNextNumber(b.trx, b.orgId, { kind: 'invoice', branchId: b.branchId, date: DATE, voucherTypeId: vt })).number, 'EXPO/26-27/0001');
  });
});

test('every numbered kind answers, and none of them moves a counter', async () => {
  await withBook(async (b) => {
    const counters = async () => JSON.stringify([
      await b.trx.selectFrom('number_series').selectAll().where('org_id', '=', b.orgId).orderBy('id').execute(),
      await b.trx.selectFrom('sequences').selectAll().where('org_id', '=', b.orgId).orderBy('name').execute(),
    ]);
    const before = await counters();
    for (const kind of Object.keys(NEXT_NUMBER_KINDS) as (keyof typeof NEXT_NUMBER_KINDS)[]) {
      const n = await peekNextNumber(b.trx, b.orgId, { kind, branchId: b.branchId, date: DATE });
      assert.ok(n.number && /\d/.test(n.number), `${kind}: ${n.number}`);
      if (kind === 'journal') assert.match(n.number, /^#\d+$/);
      else assert.match(n.number, /^[A-Z]+\/26-27\/\d{4}$/, kind);
      assert.equal(n.editable, kind === 'invoice' || kind === 'debit-note', `${kind} editable`);
    }
    assert.equal(await counters(), before, 'peeking changed no counter');
  });
});

test.after(() => db.destroy());
