// CPA-005 debits and returns, pre-authorized debit collections, a supplier
// batch settled from the bank's returns file, and marketplaces that collect
// what each province's law requires (migrations 157, 158).
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/eft-pad.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { cpa005File, readReturns, RECORD_LENGTH, type Cpa005Originator } from '../../lib/eft/cpa005';
import { resolveMarketplace } from '../../lib/tax/canada';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { seal } from '../../lib/server/crypto/fields';
import { createBankAccount } from '../../lib/server/services/banking';
import { createInvoice } from '../../lib/server/services/sales';
import { createBill } from '../../lib/server/services/purchases';
import { applyBankReply, batchUploadFile, cpa005ReplyGrid, createBatch, setEftSettings, submitBatch } from '../../lib/server/services/payment-batches';
import { cancelPadBatch, createPadBatch, listPadBatches, padCandidates, padFile, settlePadBatch } from '../../lib/server/services/pad-collections';

test.after(() => db.destroy());

const originator: Cpa005Originator = { clientNumber: '0123456789', processingCentre: '00320', shortName: 'MAPLE LEAF', longName: 'Maple Leaf Auto Parts', transactionCode: '460', debitTransactionCode: '700', currency: 'CAD' };
const item = (name: string, cents: number, ref: string) => ({ amountCents: cents, payDate: '2026-12-10', routing: '000312345', account: '1234567', payeeName: name, customerNumber: ref, sundry: 'INV-1' });

/** The bank's returns file: only the named items, each in an E (credit) or F (debit) record with a reason code in its last field. */
function returnsOf(file: string, refs: Record<string, string>): string {
  const lines = file.split('\r\n').filter(Boolean).filter((l) => !l.startsWith('$$'));
  const out = [lines[0]];
  for (const line of lines.filter((l) => /^[CD]/.test(l))) {
    for (let k = 0; k < 6; k++) {
      const seg = line.slice(24 + k * 240, 24 + (k + 1) * 240);
      const code = refs[seg.slice(150, 169).trim()];
      if (!code) continue;
      const head = (line[0] === 'C' ? 'E' : 'F') + String(out.length + 1).padStart(9, '0') + line.slice(10, 24);
      out.push(head + seg.slice(0, 229) + code.padEnd(11, ' ') + ' '.repeat(240 * 5));
    }
  }
  out.push('Z' + String(out.length + 1).padStart(9, '0') + lines[0].slice(10, 24) + '0'.repeat(1464 - 24));
  return out.join('\r\n') + '\r\n';
}

test('CPA-005: debits in D records, their total in the trailer, and a returns file read back', () => {
  const f = cpa005File(originator, { fileNumber: 7, created: '2026-12-03' }, [item('Supplier', 500_00, 'PB/1')], [item('Customer A', 113_00, 'PAD/1'), item('Customer B', 226_00, 'PAD/2')]);
  const recs = f.text.trimEnd().split('\r\n');
  assert.deepEqual(recs.map((r) => r[0]), ['A', 'C', 'D', 'Z']);
  assert.ok(recs.every((r) => r.length === RECORD_LENGTH));
  assert.equal(recs[2].slice(24, 27), '700', 'the PAD transaction code');
  const z = recs[3];
  assert.equal(z.slice(24, 38), '00000000033900', 'total debits in cents');
  assert.equal(z.slice(38, 46), '00000002');
  assert.equal(z.slice(46, 60), '00000000050000', 'total credits');
  assert.throws(() => cpa005File({ ...originator, debitTransactionCode: undefined }, { fileNumber: 1, created: '2026-12-03' }, [], [item('X', 100, 'R')]), /PAD transaction code/);

  const back = readReturns(returnsOf(f.text, { 'PAD/2': '901', 'PB/1': '905' }));
  assert.equal(back.problem, null);
  const returned = back.items.filter((x) => x.returned);
  assert.deepEqual(returned.map((x) => [x.type, x.crossReference, x.amountCents, x.reasonCode, x.reason]), [
    ['E', 'PB/1', 500_00, '905', 'Account closed'], ['F', 'PAD/2', 226_00, '901', 'Not sufficient funds'],
  ], 'only the items returned, with their reasons');
  assert.equal(readReturns('hello').problem?.startsWith('This is not a CPA-005 file'), true);
});

test('marketplaces by law: PST collected by the marketplace in BC, SK and MB from their dates; never the HST or QST', () => {
  assert.equal(resolveMarketplace('by_law', 'BC', '2026-11-10'), 'provincial');
  assert.equal(resolveMarketplace('by_law', 'BC', '2022-06-30'), null);
  assert.equal(resolveMarketplace('by_law', 'SK', '2020-01-01'), 'provincial');
  assert.equal(resolveMarketplace('by_law', 'MB', '2021-11-30'), null);
  assert.equal(resolveMarketplace('by_law', 'MB', '2021-12-01'), 'provincial');
  assert.equal(resolveMarketplace('by_law', 'QC', '2026-11-10'), null);
  assert.equal(resolveMarketplace('by_law', 'ON', '2026-11-10'), null);
  assert.equal(resolveMarketplace('all', 'ON', '2026-11-10'), 'all');
  assert.equal(resolveMarketplace(null, 'BC', '2026-11-10'), null);
});

// ── In the books ────────────────────────────────────────────────────────────

interface Fx { trx: Trx; orgId: number; on: number; bank: number; acc: Record<string, number> }

async function company(fn: (f: Fx) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'Debits Test Ltd', email: `pad-${stamp}@example.ca`, country: 'CA', gstRegistrationType: 'regular', provincialRegistrations: { BC: 'PST-1234-5678' }, filingFrequency: 'quarterly' },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: `${stamp.slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Admin', email: `pad-admin-${stamp}@example.ca`, password: 'Maple@2026Test' },
      });
      const bank = await createBankAccount(trx, created.orgId, null, { kind: 'bank', name: 'RBC Chequing' });
      await setEftSettings(trx, created.orgId, bank.id, { clientNumber: '0123456789', processingCentre: '00320', shortName: 'DEBITS TEST', longName: 'Debits Test Ltd', transactionCode: '460' });
      await fn({ trx, orgId: created.orgId, on: Object.values(created.branches)[0], bank: bank.id, acc: (await accountIds(trx, created.orgId)) as Record<string, number> });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const contact = (f: Fx, kind: 'customer' | 'vendor', name: string, state: string, extra: Record<string, unknown> = {}) =>
  f.trx.insertInto('contacts').values({ org_id: f.orgId, kind, display_name: name, state_code: state, gst_treatment: 'registered', currency: 'CAD', ...extra } as never).executeTakeFirstOrThrow().then((r) => Number(r.insertId));
const banked = (account: string, extra: Record<string, unknown> = {}) => ({ bank_ifsc: '000312345', bank_account_no: seal(account), bank_account_name: null, ...extra });
const invoice = (f: Fx, customerId: number, dollars: number, date = '2026-11-20') =>
  createInvoice(f.trx, f.orgId, null, { branchId: f.on, customerId, date, dueDate: date, status: 'approved', lines: [{ description: 'Parts', qty: 1, ratePaise: dollars * 100 }] });
const plusDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

test('pre-authorized debits: chosen, filed, and settled from the bank\'s returns into receipts', async () => {
  await company(async (f) => {
    const acme = await contact(f, 'customer', 'Acme Garage', 'ON', { ca_pad_agreed_on: '2026-01-05', ca_pad_kind: 'business', ...banked('5550001') });
    const bob = await contact(f, 'customer', 'Bob Smith', 'ON', { ca_pad_agreed_on: '2026-02-01', ca_pad_kind: 'personal', ...banked('5550002') });
    const nopad = await contact(f, 'customer', 'Walk-in Ltd', 'ON', banked('5550003'));
    const i1 = await invoice(f, acme, 100);
    const i2 = await invoice(f, bob, 200);
    await invoice(f, nopad, 50);

    let c = await padCandidates(f.trx, f.orgId);
    assert.deepEqual(c.filter((x) => x.ready).map((x) => [x.customer, x.balancePaise]), [['Acme Garage', 113_00], ['Bob Smith', 226_00]], 'HST included: what is owed');
    assert.match(c.find((x) => x.customer === 'Walk-in Ltd')!.problem!, /No PAD agreement/);
    await assert.rejects(createPadBatch(f.trx, f.orgId, null, { bankAccountId: f.bank, collectOn: plusDays(3), invoiceIds: [Number(c.find((x) => x.customer === 'Walk-in Ltd')!.invoiceId)] }), /No PAD agreement/);

    const batch = await createPadBatch(f.trx, f.orgId, null, { bankAccountId: f.bank, collectOn: plusDays(3), invoiceIds: [i1.id, i2.id] });
    assert.equal(batch.totalPaise, 339_00);
    assert.ok(batch.warnings.some((w) => /Bob Smith has a personal PAD: tell them of the debit ten days before/.test(w)));
    c = await padCandidates(f.trx, f.orgId);
    assert.equal(c.filter((x) => x.ready).length, 0, 'invoices in a batch are not offered again');

    await assert.rejects(settlePadBatch(f.trx, f.orgId, null, batch.id, { collectedOn: plusDays(3) }), /file has not been made/);
    const test = await padFile(f.trx, f.orgId, batch.id, { test: true });
    assert.match(test.fileName, /-TEST\.txt$/);
    const file = await padFile(f.trx, f.orgId, batch.id);
    assert.match(file.fileName, /-cpa005-debits-0001\.txt$/);
    assert.equal(file.debits, 2);
    const recs = file.text.trimEnd().split('\r\n');
    assert.deepEqual(recs.map((r) => r[0]), ['A', 'D', 'Z']);
    assert.equal(recs[1].slice(24, 27), '700', 'Business PAD unless the bank account says otherwise');
    const again = await padFile(f.trx, f.orgId, batch.id);
    assert.match(again.fileName, /-0001\.txt$/, 'the same file number when made again');

    // Bob's debit came back: not sufficient funds.
    const bobRef = `${batch.number}/`;
    const bobLine = (await listPadBatches(f.trx, f.orgId))[0].lines.find((l) => l.customer === 'Bob Smith')!;
    const returns = returnsOf(file.text, { [`${bobRef}${bobLine.id}`.slice(0, 19)]: '901' });
    const r = await settlePadBatch(f.trx, f.orgId, null, batch.id, { collectedOn: plusDays(4), returnsText: returns });
    assert.equal(r.collected.length, 1);
    assert.deepEqual(r.returned.map((x) => [x.customer, x.reason]), [['Bob Smith', 'Not sufficient funds']]);
    const paid = await f.trx.selectFrom('invoices').select(['id', 'status', 'amount_paid']).where('id', 'in', [i1.id, i2.id]).orderBy('id').execute();
    assert.deepEqual(paid.map((x) => [x.status, Number(x.amount_paid)]), [['paid', 113], ['approved', 0]]);
    const list = await listPadBatches(f.trx, f.orgId);
    assert.equal(list[0].status, 'settled');
    assert.equal(list[0].returnedPaise, 226_00);
    // The returned invoice can be collected again; a settled batch cannot be cancelled.
    assert.deepEqual((await padCandidates(f.trx, f.orgId)).filter((x) => x.ready).map((x) => x.customer), ['Bob Smith']);
    await assert.rejects(cancelPadBatch(f.trx, f.orgId, batch.id), /settled/);
  });
});

test('a supplier batch settled from a CPA-005 returns file: the returned transfer failed, the rest paid', async () => {
  await company(async (f) => {
    const parts = await contact(f, 'vendor', 'Parts Co', 'ON', banked('7770001', { bank_account_name: 'Parts Co' }));
    const tyres = await contact(f, 'vendor', 'Tyre Co', 'ON', banked('7770002', { bank_account_name: 'Tyre Co' }));
    const bill = (vendorId: number, no: string) => createBill(f.trx, f.orgId, null, {
      branchId: f.on, vendorId, vendorInvoiceNo: no, date: '2026-11-15', dueDate: '2026-11-30', lines: [{ description: 'Stock', qty: 1, ratePaise: 1_000_00, gstRatePct: 13 }],
    } as never);
    const b1 = await bill(parts, 'P-1');
    const b2 = await bill(tyres, 'T-1');
    const batch = await createBatch(f.trx, f.orgId, null, { branchId: f.on, bankAccountId: f.bank, payDate: '2026-12-10', lines: [{ billId: b1.id, amountPaise: 1_130_00 }, { billId: b2.id, amountPaise: 1_130_00 }] });
    await submitBatch(f.trx, f.orgId, null, batch.id);
    const file = await batchUploadFile(f.trx, f.orgId, batch.id, 'cpa005');
    const tyreRef = `${batch.number}/${tyres}`.slice(0, 19);
    const grid = await cpa005ReplyGrid(f.trx, f.orgId, batch.id, returnsOf(file.text, { [tyreRef]: '905' }));
    const r = await applyBankReply(f.trx, f.orgId, null, batch.id, grid);
    assert.equal(r.paid.length, 1);
    assert.deepEqual(r.failed.map((x) => [x.beneficiary, x.reason]), [['Tyre Co', 'Account closed']]);
    const partsRef = `${batch.number}/${parts}`.slice(0, 19);
    const other = 'Q'.repeat(partsRef.length);
    const stray = returnsOf(file.text.split('7770001').join('9990009').split(partsRef).join(other), { [other]: '901' });
    await assert.rejects(cpa005ReplyGrid(f.trx, f.orgId, batch.id, stray), /not in/);
  });
});

test('a marketplace that follows the law: in BC it collects the PST; in Ontario the seller charges the HST', async () => {
  await company(async (f) => {
    const market = await contact(f, 'customer', 'PartsHub', 'BC', { ca_marketplace_collects: 'by_law' });
    const bc = await invoice(f, market, 100, '2026-11-10');
    const row = await f.trx.selectFrom('invoices').select(['cgst', 'sgst', 'igst', 'marketplace_collects', 'marketplace_tax']).where('id', '=', bc.id).executeTakeFirstOrThrow();
    assert.deepEqual([Number(row.cgst), Number(row.sgst), row.marketplace_collects, Number(row.marketplace_tax)], [5, 0, 'provincial', 7], 'GST charged; the marketplace collects the 7% PST');
    const before = await invoice(f, market, 100, '2022-06-01');
    const old = await f.trx.selectFrom('invoices').select(['cgst', 'sgst', 'marketplace_collects']).where('id', '=', before.id).executeTakeFirstOrThrow();
    assert.deepEqual([Number(old.cgst), Number(old.sgst), old.marketplace_collects], [5, 7, null], 'before 1 July 2022 the seller charged the PST');
    await f.trx.updateTable('contacts').set({ state_code: 'ON' }).where('id', '=', market).execute();
    const on = await invoice(f, market, 100, '2026-11-10');
    const onRow = await f.trx.selectFrom('invoices').select(['igst', 'marketplace_collects']).where('id', '=', on.id).executeTakeFirstOrThrow();
    assert.deepEqual([Number(onRow.igst), onRow.marketplace_collects], [13, null]);
  });
});
