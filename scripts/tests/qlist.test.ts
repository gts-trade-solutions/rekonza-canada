// The client's query list ("rekonza quaries list.docx", 2026-11-30), items 6 and 7.
//
//   6. "Customer and vendor name not reflected in P&L Ledger": every row of a
//      document with a party says whose it is, in the plain General Ledger, the
//      customised (filtered) one, and Account Transactions customised.
//   7. "need to show ledgers wise in headers name": the ledger's own name heads
//      the report as in Zoho's Transaction Summary, the running balance written
//      Dr or Cr, with Zoho's TRANSACTION# and REFERENCE#.
//
// Items 1, 2/4, 3 and 5 have their own files (qlist-item1/2/3/5.test.ts).
//
// Reads the demo book in the test database; writes nothing.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/qlist.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { db } from '../../lib/server/db';
import { generalLedger, documentRefs } from '../../lib/server/reports/statements';
import { customReport } from '../../lib/server/reports/custom-report';
import { ddmmyyyy, drCr, drCrText, ledgerHeaderLines, summaryRow, transactionSummaryRows, transactionType } from '../../lib/ledger/transaction-summary';

/** The demo book's sales account with invoices on it, and the customers on those invoices. */
async function salesLedger() {
  const { rows } = await sql<{ org_id: number; account_id: number; n: number }>`
    SELECT jl.org_id, jl.account_id, COUNT(*) AS n
      FROM journal_lines jl JOIN journal_entries e ON e.id = jl.entry_id JOIN accounts a ON a.id = jl.account_id
     WHERE e.source_type = 'invoice' AND a.type = 'income' AND jl.contact_id IS NULL
     GROUP BY jl.org_id, jl.account_id ORDER BY n DESC LIMIT 1`.execute(db);
  assert.ok(rows[0], 'the demo book has invoices posted to an income account');
  const { org_id: orgId, account_id: accountId } = rows[0];
  const { rows: who } = await sql<{ id: number }>`
    SELECT DISTINCT i.customer_id AS id FROM invoices i WHERE i.org_id = ${orgId} AND i.journal_entry_id IS NOT NULL LIMIT 5`.execute(db);
  return { orgId, accountId, contactIds: who.map((w) => Number(w.id)) };
}

const FROM = '2000-01-01';
const TO = '2099-12-31';

test('item 6: the plain General Ledger names the customer on every invoice row of a sales account', async () => {
  const { orgId, accountId } = await salesLedger();
  const gl = await generalLedger(db, orgId, accountId, FROM, TO);
  const invoices = gl.lines.filter((l) => l.sourceType === 'invoice');
  assert.ok(invoices.length > 0);
  for (const l of invoices) assert.ok(l.contactName, `entry #${l.entryNo} (${l.description}) has no customer`);
});

test('item 6: the customised General Ledger, filtered by customer, names the customer on every row', async () => {
  const { orgId, accountId, contactIds } = await salesLedger();
  const r = await customReport(db, orgId, { report: 'general-ledger', from: FROM, to: TO, accountId: String(accountId), filter: { contactIds } });
  const lines = r.lines ?? [];
  assert.ok(lines.length > 0, 'the filtered ledger has rows');
  for (const l of lines) if (l.sourceType === 'invoice') assert.ok(l.contact, `entry #${l.entryNo} shows no customer`);
});

test('item 6: Account Transactions, customised by customer, names the party on every document row', async () => {
  const { orgId, contactIds } = await salesLedger();
  const r = await customReport(db, orgId, { report: 'account-transactions', from: FROM, to: TO, filter: { contactIds } });
  const lines = (r.lines ?? []).filter((l) => l.sourceType === 'invoice' || l.sourceType === 'payment_received');
  assert.ok(lines.length > 0);
  for (const l of lines) assert.ok(l.contact, `entry #${l.entryNo} ${l.account ?? ''} shows no party`);
});

test('item 7: every invoice row carries its TRANSACTION# (the invoice number) and a payment its own number', async () => {
  const { orgId, accountId } = await salesLedger();
  const gl = await generalLedger(db, orgId, accountId, FROM, TO);
  const inv = gl.lines.find((l) => l.sourceType === 'invoice' && l.sourceId)!;
  const own = await db.selectFrom('invoices').select(['number', 'order_number']).where('id', '=', Number(inv.sourceId)).executeTakeFirstOrThrow();
  assert.equal(inv.docNumber, own.number);
  assert.equal(inv.reference, own.order_number || null);
  // A journal with no document has neither.
  const refs = await documentRefs(db, orgId, [{ sourceType: 'manual', sourceId: 1 }, { sourceType: 'invoice', sourceId: Number(inv.sourceId) }]);
  assert.equal(refs.get('manual:1'), undefined);
  assert.equal(refs.get(`invoice:${inv.sourceId}`)?.docNumber, own.number);
  const pay = await db.selectFrom('payments').select(['id', 'number', 'reference', 'kind']).where('org_id', '=', orgId).executeTakeFirst();
  if (pay) {
    const t = pay.kind === 'received' ? 'payment_received' : 'payment_made';
    const got = (await documentRefs(db, orgId, [{ sourceType: t, sourceId: pay.id }])).get(`${t}:${pay.id}`);
    assert.equal(got?.docNumber, pay.number);
    assert.equal(got?.reference, pay.reference || null);
  }
});

test('item 7: the header block reads as Zoho prints it, and the running balance is Dr or Cr by the account', () => {
  const h = ledgerHeaderLines({ accountName: 'EPR Credit Sales', from: '2026-11-01', to: '2026-11-30' });
  assert.deepEqual(h, { report: 'General Ledger', basis: 'Basis : Accrual', ledger: 'EPR Credit Sales', period: 'From 01/11/2026 To 30/11/2026' });
  assert.equal(ddmmyyyy('2026-11-04'), '04/11/2026');
  // Income runs credit-normal: a positive balance is Cr; an asset's is Dr; a negative one the other side.
  assert.equal(drCrText(45000000, 'income'), '4,50,000.00 Cr');
  assert.equal(drCrText(900000, 'asset'), '9,000.00 Dr');
  assert.equal(drCrText(-900000, 'asset'), '9,000.00 Cr');
  assert.equal(drCrText(-100, 'liability'), '1.00 Dr');
  assert.deepEqual(drCr(0, 'income'), { paise: 0, side: '' });
  assert.equal(transactionType('payment_received'), 'Customer Payment');
  assert.equal(transactionType('stock_adjustment'), 'Stock adjustment');
});

test('item 7: the export starts with the company, the report, the basis, the ledger name and the period; a PDF gets the table alone', () => {
  const gl = {
    account: { name: 'EPR Credit Sales', type: 'income' }, from: '2026-11-01', to: '2026-11-30', openingPaise: 0, closingPaise: 45000000,
    lines: [{ entryNo: 7, date: '2026-11-04', description: 'Invoice 26273188', memo: null, sourceType: 'invoice', debitPaise: 0, creditPaise: 45000000, runningPaise: 45000000, contactName: 'HINDUSTAN COCA-COLA BEVERAGES PVT LTD.', docNumber: '26273188', reference: '4500494864' }],
  };
  const rows = transactionSummaryRows(gl, 'Hindustan SWM Solutions Private Limited');
  assert.deepEqual(rows.slice(0, 5).map((r) => r[0]), ['Hindustan SWM Solutions Private Limited', 'General Ledger', 'Basis : Accrual', 'EPR Credit Sales', 'From 01/11/2026 To 30/11/2026']);
  assert.deepEqual(rows[6], ['Date', 'Account', 'Transaction details', 'Transaction type', 'Transaction#', 'Reference#', 'Debit', 'Credit', 'Amount']);
  assert.deepEqual(rows[8], ['04/11/2026', 'EPR Credit Sales', 'HINDUSTAN COCA-COLA BEVERAGES PVT LTD.', 'Invoice', '26273188', '4500494864', '', '450000.00', '4,50,000.00 Cr']);
  assert.equal(rows.at(-1)?.[8], '4,50,000.00 Cr');
  const pdf = transactionSummaryRows(gl, 'X', false);
  assert.equal(pdf[0][0], 'Date');
  // A journal with no document shows its entry number as the transaction#.
  assert.equal(summaryRow({ ...gl.lines[0], docNumber: null, reference: null, contactName: null }, gl.account).number, '#7');
});

test.after(async () => { await db.destroy(); });
