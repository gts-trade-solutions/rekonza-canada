// The second Canada checklist's sample use cases (2026-12-03): what the first
// audit found missing, built and checked here one by one.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/group9.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { createBankAccount } from '../../lib/server/services/banking';
import { createBill } from '../../lib/server/services/purchases';
import { suggestAccount } from '../../lib/server/ai/account-suggest';
import { draftBillFromCapture } from '../../lib/server/ai/bill-draft';

test.after(() => db.destroy());

export interface Fx { trx: Trx; orgId: number; branchId: number; adminId: number; bank: number; acc: Record<string, number>; stamp: string }

export async function company(fn: (f: Fx) => Promise<void>, province = 'ON') {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'Checklist Two Ltd', email: `g9-${stamp}@example.ca`, country: 'CA', gstRegistrationType: 'regular', filingFrequency: 'quarterly' },
        branch: { name: 'Toronto', stateCode: province, gstin: `${stamp.slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Admin', email: `g9-admin-${stamp}@example.ca`, password: 'Maple@2026Test' },
      });
      const admin = await trx.selectFrom('users').select('id').where('org_id', '=', created.orgId).executeTakeFirstOrThrow();
      const bank = await createBankAccount(trx, created.orgId, null, { kind: 'bank', name: 'Chequing' });
      await fn({ trx, orgId: created.orgId, branchId: Object.values(created.branches)[0], adminId: admin.id, bank: bank.id, acc: (await accountIds(trx, created.orgId)) as Record<string, number>, stamp });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const vendor = async (f: Fx, name: string, extra: Record<string, unknown> = {}) => Number((await f.trx.insertInto('contacts').values({
  org_id: f.orgId, kind: 'vendor', display_name: name, state_code: 'ON', gst_treatment: 'registered', currency: 'CAD', ...extra,
} as never).executeTakeFirstOrThrow()).insertId);
const accountNamed = async (f: Fx, re: RegExp) => (await f.trx.selectFrom('accounts').select(['id', 'code', 'name']).where('org_id', '=', f.orgId).execute()).find((a) => re.test(a.name))!;

test('AI coding: an office supplies line goes to Office Supplies; a supplier\'s history and past descriptions are learned', async () => {
  await company(async (f) => {
    const office = await accountNamed(f, /^office supplies$/i);
    const phone = await accountNamed(f, /telephone/i);
    const legal = await accountNamed(f, /professional/i);
    // Words.
    const k = await suggestAccount(f.trx, f.orgId, { description: 'Office supplies — paper and toner' });
    assert.deepEqual([k?.accountId, k?.source], [office.id, 'keyword']);
    // A supplier's history wins over words.
    const bell = await vendor(f, 'Bell Canada');
    for (const [no, cents, date] of [['B-1', 80_00, '2026-09-01'], ['B-2', 86_50, '2026-10-01']] as const) {
      await createBill(f.trx, f.orgId, null, { branchId: f.branchId, vendorId: bell, vendorInvoiceNo: no, date, dueDate: '2026-10-31', lines: [{ description: 'Monthly service', qty: 1, ratePaise: cents, gstRatePct: 13, accountId: phone.id }] } as never);
    }
    const h = await suggestAccount(f.trx, f.orgId, { vendorId: bell, description: 'Office supplies' });
    assert.deepEqual([h?.accountId, h?.source], [phone.id, 'history']);
    assert.match(h!.why, /2 times/);
    // The same unusual words coded before, by another supplier.
    const lab = await vendor(f, 'Calibration Lab');
    await createBill(f.trx, f.orgId, null, { branchId: f.branchId, vendorId: lab, vendorInvoiceNo: 'C-1', date: '2026-10-02', dueDate: '2026-10-31', lines: [{ description: 'Torque wrench calibration', qty: 1, ratePaise: 150_00, gstRatePct: 13, accountId: legal.id }] } as never);
    const d = await suggestAccount(f.trx, f.orgId, { description: 'Calibration of torque wrench set' });
    assert.deepEqual([d?.accountId, d?.source], [legal.id, 'description']);
    assert.equal(await suggestAccount(f.trx, f.orgId, { description: 'zzz qqq' }), null);
  });
});

test('OCR: a supplier\'s PDF read into a draft bill in payables, supplier added, lines coded, GST/HST split by province', async () => {
  await company(async (f) => {
    const office = await accountNamed(f, /^office supplies$/i);
    const read = {
      vendor: null,
      bill: {
        vendorName: 'Staples Canada ULC', vendorGstin: '123456782RT0001', invoiceNumber: 'INV-1025', invoiceDate: '2026-11-18', dueDate: '2026-12-18',
        lines: [{ description: 'Office supplies: copy paper', hsnSac: null, qty: 10, ratePaise: 8_50, gstRatePct: 13 }, { description: 'Toner cartridge', hsnSac: null, qty: 1, ratePaise: 120_00, gstRatePct: 7 }],
        taxablePaise: 205_00, taxPaise: 26_65, totalPaise: 231_65,
      },
    };
    const d = await draftBillFromCapture(f.trx, f.orgId, f.adminId, read);
    assert.equal(d.vendorCreated, true);
    assert.ok(d.notes.some((n) => /Staples Canada ULC was not a supplier yet/.test(n)));
    assert.ok(d.notes.some((n) => /Line 2: 7% is not charged in ON; the bill uses 13%/.test(n)));
    const bill = await f.trx.selectFrom('bills').select(['status', 'vendor_invoice_no', 'vendor_id', 'igst', 'cgst', 'journal_entry_id']).where('id', '=', d.billId).executeTakeFirstOrThrow();
    assert.deepEqual([bill.status, bill.vendor_invoice_no, bill.journal_entry_id], ['draft', 'INV-1025', null], 'a draft: nothing posted until a person checks it');
    assert.equal(Number(bill.igst), 26.65, 'Ontario: the 13% is HST');
    const lines = await f.trx.selectFrom('bill_lines').select(['account_id']).where('bill_id', '=', d.billId).orderBy('id').execute();
    assert.deepEqual(lines.map((l) => l.account_id), [office.id, office.id], 'both lines coded to Office Supplies');
    const v = await f.trx.selectFrom('contacts').select(['gstin', 'state_code']).where('id', '=', d.vendorId).executeTakeFirstOrThrow();
    assert.deepEqual([v.gstin, v.state_code], ['123456782RT0001', 'ON']);
    // The same invoice number from the same supplier again is the duplicate it is.
    await assert.rejects(draftBillFromCapture(f.trx, f.orgId, f.adminId, { ...read, vendor: { id: String(d.vendorId) } }), /INV-1025|already|duplicate/i);
  });
});
