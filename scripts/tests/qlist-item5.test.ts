// Client queries list, item 5: the "Uncategorised" tab of Payments Made and
// Payments Received (lib/server/services/uncategorised-payments.ts).
//
// The tab lists banking's unmatched statement lines of one direction across
// every bank and cash account, with banking's best match; "Record as payment"
// saves a payment and matches the line to it through banking's own matchLine,
// in one transaction, posting the payment's one entry and nothing more.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/qlist-item5.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db, type Trx } from '../../lib/server/db';
import { installChartOfAccounts, accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { makePayment, receivePayment } from '../../lib/server/services/payments';
import { importStatement, unmatchTransaction } from '../../lib/server/services/banking';
import { categoriseAs } from '../../lib/server/services/bank-match';
import { setExcluded } from '../../lib/server/services/bank-bulk';
import { assertLineFitsPayment, matchLineToNewPayment, uncategorisedLines } from '../../lib/server/services/uncategorised-payments';
import { ApiError } from '../../lib/server/http';
import { toPaiseFromSql } from '../../lib/server/money-sql';
import { isCompanyWide, seesAllRecords } from '../../lib/server/own-records';

test.after(() => db.destroy());

interface Fixture { trx: Trx; orgId: number; branchId: number; customerId: number; vendorId: number; bankId: number; cashId: number; acc: Record<string, number> }

async function withFixture(fn: (f: Fixture) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const orgId = Number((await trx.insertInto('organizations').values({ name: 'Uncategorised Tab Co' }).executeTakeFirstOrThrow()).insertId);
      const branchId = Number((await trx.insertInto('branches').values({ org_id: orgId, name: 'HQ', state_code: '33', is_primary: 1 }).executeTakeFirstOrThrow()).insertId);
      await installChartOfAccounts(trx, orgId);
      const acc = await accountIds(trx, orgId);
      const mk = async (v: Record<string, unknown>) => Number((await trx.insertInto('contacts').values(v as never).executeTakeFirstOrThrow()).insertId);
      const customerId = await mk({ org_id: orgId, kind: 'customer', display_name: 'Bonita Skin Care', gst_treatment: 'registered', state_code: '33' });
      const vendorId = await mk({ org_id: orgId, kind: 'vendor', display_name: 'Seoulful Supplies', gst_treatment: 'registered', state_code: '33' });
      const bankId = Number((await trx.insertInto('bank_accounts').values({
        org_id: orgId, kind: 'bank', name: 'ICICI Current', ledger_account_id: acc[CODE.BANK_DEFAULT], opening_balance: '0.0000', is_primary: 1,
      }).executeTakeFirstOrThrow()).insertId);
      const cashId = Number((await trx.insertInto('bank_accounts').values({
        org_id: orgId, kind: 'cash', name: 'Cash in Hand', ledger_account_id: acc[CODE.CASH], opening_balance: '0.0000',
      }).executeTakeFirstOrThrow()).insertId);
      await fn({ trx, orgId, branchId, customerId, vendorId, bankId, cashId, acc });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const lines = async (f: Fixture) => f.trx.selectFrom('bank_transactions').select(['id', 'narration', 'status', 'matched_type', 'matched_id']).where('org_id', '=', f.orgId).orderBy('id').execute();
const byNarration = async (f: Fixture, n: string) => (await lines(f)).find((l) => l.narration === n)!;
const entryCount = async (f: Fixture) => Number((await f.trx.selectFrom('journal_entries').select((eb) => eb.fn.countAll<string>().as('n')).where('org_id', '=', f.orgId).executeTakeFirstOrThrow()).n);
const balanceOf = async (f: Fixture, accountId: number) => {
  const r = await f.trx.selectFrom('journal_lines as l').innerJoin('journal_entries as e', 'e.id', 'l.entry_id')
    .select((eb) => eb.fn.sum<string>(eb.ref('l.debit')).as('d')).select((eb) => eb.fn.sum<string>(eb.ref('l.credit')).as('c'))
    .where('e.org_id', '=', f.orgId).where('l.account_id', '=', accountId).executeTakeFirst();
  return toPaiseFromSql(r?.d ?? '0') - toPaiseFromSql(r?.c ?? '0');
};
const pay = (f: Fixture, kind: 'made' | 'received', amountPaise: number, bankAccountId = f.bankId, date = '2026-11-10') => {
  const input = { branchId: f.branchId, contactId: kind === 'made' ? f.vendorId : f.customerId, date, mode: 'neft' as const, amountPaise, bankAccountId, reference: 'UTR123', allocations: [] };
  return kind === 'made' ? makePayment(f.trx, f.orgId, null, input) : receivePayment(f.trx, f.orgId, null, input);
};

test('Payments Made lists only money out still uncategorised, across bank and cash; Payments Received only money in', async () => {
  await withFixture(async (f) => {
    await importStatement(f.trx, f.orgId, null, f.bankId, 'nov.csv', [
      { date: '2026-11-10', narration: 'NEFT DR SEOULFUL SUPPLIES', withdrawalPaise: 250_000 },
      { date: '2026-11-11', narration: 'RENT NOV', withdrawalPaise: 85_000 },
      { date: '2026-11-12', narration: 'NEFT CR BONITA', depositPaise: 700_000 },
      { date: '2026-11-13', narration: 'SPAM DUPLICATE', withdrawalPaise: 1_000 },
    ]);
    await importStatement(f.trx, f.orgId, null, f.cashId, 'cash.csv', [{ date: '2026-11-14', narration: 'CASH PAID TO PORTER', withdrawalPaise: 5_000 }]);
    // Rent is categorised in Banking, and the duplicate excluded: neither is uncategorised any more.
    const rent = await byNarration(f, 'RENT NOV');
    await categoriseAs(f.trx, f.orgId, null, rent.id, { category: 'expense', accountId: f.acc[CODE.RENT] ?? f.acc[CODE.PURCHASES] });
    await setExcluded(f.trx, f.orgId, [(await byNarration(f, 'SPAM DUPLICATE')).id], true, 'duplicate');

    const out = await uncategorisedLines(f.trx, f.orgId, 'out');
    assert.deepEqual(out.lines.map((l) => l.narration), ['CASH PAID TO PORTER', 'NEFT DR SEOULFUL SUPPLIES'], 'newest first, bank and cash');
    assert.equal(out.count, 2);
    assert.equal(out.totalPaise, 255_000);
    assert.ok(out.lines.every((l) => l.direction === 'out'));
    assert.equal(out.lines.find((l) => l.narration.startsWith('CASH'))!.bankName, 'Cash in Hand');

    const inn = await uncategorisedLines(f.trx, f.orgId, 'in');
    assert.deepEqual(inn.lines.map((l) => [l.narration, l.amountPaise]), [['NEFT CR BONITA', 700_000]]);
    assert.equal(inn.count, 1);
  });
});

test('a recorded payment of the same amount through the same account is offered as the best match', async () => {
  await withFixture(async (f) => {
    // The statement first (an import matches payments already entered by itself), then the payment.
    await importStatement(f.trx, f.orgId, null, f.bankId, 'nov.csv', [{ date: '2026-11-10', narration: 'NEFT DR SEOULFUL SUPPLIES UTR123', withdrawalPaise: 250_000 }]);
    const p = await pay(f, 'made', 250_000);
    const out = await uncategorisedLines(f.trx, f.orgId, 'out');
    assert.equal(out.lines.length, 1);
    assert.equal(out.lines[0].best[0]?.type, 'payment');
    assert.equal(out.lines[0].best[0]?.id, String(p.id));
    assert.equal(out.lines[0].best[0]?.number, p.number);
  });
});

test('Record as payment: the payment posts one entry and the bank line is matched to it, not posted again', async () => {
  await withFixture(async (f) => {
    await importStatement(f.trx, f.orgId, null, f.bankId, 'nov.csv', [{ date: '2026-11-10', narration: 'NEFT DR SEOULFUL SUPPLIES', withdrawalPaise: 250_000 }]);
    const line = await byNarration(f, 'NEFT DR SEOULFUL SUPPLIES');
    const before = await entryCount(f);
    await assertLineFitsPayment(f.trx, f.orgId, line.id, { kind: 'made', bankAccountId: f.bankId });
    const p = await pay(f, 'made', 250_000);
    await matchLineToNewPayment(f.trx, f.orgId, null, line.id, p.id, p.number);

    const after = await byNarration(f, 'NEFT DR SEOULFUL SUPPLIES');
    assert.equal(after.status, 'matched');
    assert.equal(after.matched_type, 'payment');
    assert.equal(Number(after.matched_id), p.id);
    assert.equal(await entryCount(f) - before, 1, 'only the payment’s own entry');
    assert.equal(await balanceOf(f, f.acc[CODE.BANK_DEFAULT]), -250_000, 'the bank moved once');
    const link = await f.trx.selectFrom('bank_transaction_links').selectAll().where('bank_transaction_id', '=', line.id).execute();
    assert.equal(link.length, 1);
    assert.equal(link[0].target_type, 'payment');
    assert.equal(Number(link[0].created_by_match), 0, 'the payment was recorded on the form, so unmatching lets it go rather than voiding it');
    assert.equal((await uncategorisedLines(f.trx, f.orgId, 'out')).count, 0, 'the line leaves the tab');

    // Unmatching in Banking puts the line back on the tab and keeps the payment.
    await unmatchTransaction(f.trx, f.orgId, null, line.id);
    assert.equal((await uncategorisedLines(f.trx, f.orgId, 'out')).count, 1);
    const still = await f.trx.selectFrom('payments').select('status').where('id', '=', p.id).executeTakeFirstOrThrow();
    assert.notEqual(still.status, 'void');
  });
});

test('Record as payment, money in: a receipt matched to a deposit', async () => {
  await withFixture(async (f) => {
    await importStatement(f.trx, f.orgId, null, f.bankId, 'nov.csv', [{ date: '2026-11-12', narration: 'NEFT CR BONITA', depositPaise: 700_000 }]);
    const line = await byNarration(f, 'NEFT CR BONITA');
    await assertLineFitsPayment(f.trx, f.orgId, line.id, { kind: 'received', bankAccountId: f.bankId });
    const p = await pay(f, 'received', 700_000, f.bankId, '2026-11-12');
    await matchLineToNewPayment(f.trx, f.orgId, null, line.id, p.id, p.number);
    assert.equal((await byNarration(f, 'NEFT CR BONITA')).status, 'matched');
    assert.equal(await balanceOf(f, f.acc[CODE.BANK_DEFAULT]), 700_000);
    assert.equal((await uncategorisedLines(f.trx, f.orgId, 'in')).count, 0);
  });
});

test('a bank line that does not fit the payment is refused before anything is saved', async () => {
  await withFixture(async (f) => {
    await importStatement(f.trx, f.orgId, null, f.bankId, 'nov.csv', [
      { date: '2026-11-10', narration: 'NEFT DR SEOULFUL SUPPLIES', withdrawalPaise: 250_000 },
      { date: '2026-11-12', narration: 'NEFT CR BONITA', depositPaise: 700_000 },
    ]);
    const out = await byNarration(f, 'NEFT DR SEOULFUL SUPPLIES');
    const inn = await byNarration(f, 'NEFT CR BONITA');
    await assert.rejects(assertLineFitsPayment(f.trx, f.orgId, inn.id, { kind: 'made', bankAccountId: f.bankId }), /money in, so it cannot be a payment made/);
    await assert.rejects(assertLineFitsPayment(f.trx, f.orgId, out.id, { kind: 'received', bankAccountId: f.bankId }), /money out, so it cannot be a payment received/);
    await assert.rejects(assertLineFitsPayment(f.trx, f.orgId, out.id, { kind: 'made', bankAccountId: f.cashId }), /on ICICI Current: record the payment through ICICI Current/);
    await assert.rejects(assertLineFitsPayment(f.trx, f.orgId, 99_999_999, { kind: 'made', bankAccountId: f.bankId }), /does not exist/);
    await categoriseAs(f.trx, f.orgId, null, out.id, { category: 'vendor_advance', contactId: f.vendorId });
    await assert.rejects(assertLineFitsPayment(f.trx, f.orgId, out.id, { kind: 'made', bankAccountId: f.bankId }), (e: unknown) => e instanceof ApiError && e.status === 409);
  });
});

test('a payment of another amount is not matched: the save is refused in plain words', async () => {
  await withFixture(async (f) => {
    await importStatement(f.trx, f.orgId, null, f.bankId, 'nov.csv', [{ date: '2026-11-10', narration: 'NEFT DR SEOULFUL SUPPLIES', withdrawalPaise: 250_000 }]);
    const line = await byNarration(f, 'NEFT DR SEOULFUL SUPPLIES');
    const p = await pay(f, 'made', 240_000);
    await assert.rejects(matchLineToNewPayment(f.trx, f.orgId, null, line.id, p.id, p.number),
      (e: unknown) => e instanceof ApiError && e.code === 'amount_mismatch' && /bank line is 2500\.00/.test(e.message));
    assert.equal((await byNarration(f, 'NEFT DR SEOULFUL SUPPLIES')).status, 'unmatched');
  });
});

test('the lines are banking’s, so someone who sees only their own records is refused them', () => {
  assert.equal(isCompanyWide('/api/banking/uncategorised', new URLSearchParams('direction=out')), true);
  assert.equal(seesAllRecords({ role: 'sales', seesAll: false }), false, 'a salesperson does not get the tab');
  assert.equal(seesAllRecords({ role: 'accountant', seesAll: true }), true, 'an accountant who sees all does');
  assert.equal(seesAllRecords({ role: 'admin' }), true);
});
