// Electronic document retention (migration 151): how long a file is kept from
// its record's date, legal holds, and disposing of what is past its time
// (lib/server/files/retention.ts).
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/retention.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { DiskStore, setFileStore } from '../../lib/server/files/store';
import { attachFile } from '../../lib/server/files/attachments';
import { createInvoice } from '../../lib/server/services/sales';
import { disposeFiles, getRetentionPolicy, keptUntil, retentionReview, retentionRows, setLegalHold, setRetentionPolicy } from '../../lib/server/files/retention';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
let dir = '';
test.before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'rekonza-retention-')); setFileStore(new DiskStore(dir)); });
test.after(async () => { await rm(dir, { recursive: true, force: true }); await db.destroy(); });

interface Fx { trx: Trx; orgId: number; branchId: number; customer: number }

async function company(country: 'IN' | 'CA', fn: (f: Fx) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const created = await bootstrap(trx, {
        minimal: true,
        org: country === 'CA'
          ? { name: 'Retention Ltd', email: `ret-${stamp}@example.ca`, country: 'CA', gstRegistrationType: 'regular' }
          : { name: 'Retention Pvt Ltd', email: `ret-${stamp}@example.in` },
        branch: country === 'CA'
          ? { name: 'Toronto', stateCode: 'ON', gstin: `${stamp.slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' }
          : { name: 'Chennai', stateCode: '33', gstin: null, city: 'Chennai', pincode: '600001' },
        admin: { name: 'Admin', email: `ret-admin-${stamp}@example.com`, password: 'Maple@2026Test' },
      });
      const customer = Number((await trx.insertInto('contacts').values({
        org_id: created.orgId, kind: 'customer', display_name: 'Old Customer', state_code: country === 'CA' ? 'ON' : '33', gst_treatment: country === 'CA' ? 'registered' : 'unregistered', currency: country === 'CA' ? 'CAD' : 'INR',
      }).executeTakeFirstOrThrow()).insertId);
      await fn({ trx, orgId: created.orgId, branchId: Object.values(created.branches)[0], customer });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

test('kept until: so many years after the end of the fiscal year', () => {
  assert.equal(keptUntil('2018-05-10', 6, 1), '2024-12-31', 'a calendar year: six years after 31 December 2018');
  assert.equal(keptUntil('2018-05-10', 8, 4), '2027-03-31', 'India: eight years after 31 March 2019');
  assert.equal(keptUntil('2018-02-10', 8, 4), '2026-03-31');
});

test('a Canadian company: the floor is six years; an old invoice\'s scan is past its time, a legal hold keeps it, disposal records it', async () => {
  await company('CA', async (f) => {
    const policy = await getRetentionPolicy(f.trx, f.orgId);
    assert.equal(policy.legalMinimum, 6);
    assert.equal(policy.years.sales, 6);
    await assert.rejects(setRetentionPolicy(f.trx, f.orgId, null, { years: { ...policy.years, sales: 5 }, holdAll: { on: false, reason: null } }), /at least 6 years/);
    await assert.rejects(setRetentionPolicy(f.trx, f.orgId, null, { years: policy.years, holdAll: { on: true, reason: '' } }), /Say why/);
    await setRetentionPolicy(f.trx, f.orgId, null, { years: { ...policy.years, library: 10, inbox: 2 }, holdAll: { on: false, reason: null } });
    assert.equal((await getRetentionPolicy(f.trx, f.orgId)).years.library, 10);

    const old = await createInvoice(f.trx, f.orgId, null, { branchId: f.branchId, customerId: f.customer, date: '2018-05-10', dueDate: '2018-06-10', status: 'approved', lines: [{ description: 'Old sale', qty: 1, ratePaise: 100_00 }] });
    const recent = await createInvoice(f.trx, f.orgId, null, { branchId: f.branchId, customerId: f.customer, date: '2026-05-10', dueDate: '2026-06-10', status: 'approved', lines: [{ description: 'New sale', qty: 1, ratePaise: 100_00 }] });
    const oldScan = await attachFile(f.trx, f.orgId, null, { type: 'invoice', targetId: old.id, filename: 'old-scan.pdf', bytes: PDF });
    const newScan = await attachFile(f.trx, f.orgId, null, { type: 'invoice', targetId: recent.id, filename: 'new-scan.pdf', bytes: PDF });
    const logo = await attachFile(f.trx, f.orgId, null, { type: 'organization', targetId: f.orgId, filename: 'logo.pdf', bytes: PDF });
    const rows = await retentionRows(f.trx, f.orgId, '2026-12-02');
    const by = (id: string) => rows.find((r) => r.id === id)!;
    assert.deepEqual([by(oldScan.id).cls, by(oldScan.id).documentDate, by(oldScan.id).keptUntil, by(oldScan.id).eligible], ['sales', '2018-05-10', '2024-12-31', true]);
    assert.deepEqual([by(newScan.id).keptUntil, by(newScan.id).eligible], ['2032-12-31', false]);
    assert.deepEqual([by(logo.id).cls, by(logo.id).keptUntil, by(logo.id).eligible], ['masters', null, false], 'the company\'s own files stay while the record does');

    // A legal hold keeps it past its time.
    await assert.rejects(setLegalHold(f.trx, f.orgId, null, [Number(oldScan.id)], true, ''), /Say why/);
    await setLegalHold(f.trx, f.orgId, null, [Number(oldScan.id)], true, 'CRA audit of 2018');
    await assert.rejects(disposeFiles(f.trx, f.orgId, null, [Number(oldScan.id)], '2026-12-02'), /legal hold/);
    const review = await retentionReview(f.trx, f.orgId, '2026-12-02');
    assert.equal(review.held.length, 1);
    assert.equal(review.eligible.length, 0);
    await setLegalHold(f.trx, f.orgId, null, [Number(oldScan.id)], false);

    // Holding everything stops disposal too.
    await setRetentionPolicy(f.trx, f.orgId, null, { years: (await getRetentionPolicy(f.trx, f.orgId)).years, holdAll: { on: true, reason: 'Dispute with a supplier' } });
    await assert.rejects(disposeFiles(f.trx, f.orgId, null, [Number(oldScan.id)], '2026-12-02'), /Everything is held/);
    await setRetentionPolicy(f.trx, f.orgId, null, { years: (await getRetentionPolicy(f.trx, f.orgId)).years, holdAll: { on: false, reason: null } });

    // A file still in time is refused; the old one goes, and its record stays.
    await assert.rejects(disposeFiles(f.trx, f.orgId, null, [Number(newScan.id)], '2026-12-02'), /kept until 2032-12-31/);
    const gone = await disposeFiles(f.trx, f.orgId, null, [Number(oldScan.id)], '2026-12-02');
    assert.equal(gone.disposed, 1);
    assert.equal(gone.keys.length, 1);
    const after = await retentionReview(f.trx, f.orgId, '2026-12-02');
    assert.equal(after.eligible.length, 0);
    assert.deepEqual([after.disposals[0].filename, after.disposals[0].keptUntil, after.disposals[0].cls], ['old-scan.pdf', '2024-12-31', 'sales']);
    const file = await f.trx.selectFrom('files').select('deleted_at').where('id', '=', Number(oldScan.id)).executeTakeFirstOrThrow();
    assert.ok(file.deleted_at, 'marked deleted');
    // The bytes are the caller's to remove after the commit; they are still there now.
    await stat(path.join(dir, gone.keys[0]));
  });
});

test('an Indian company keeps eight years from 31 March', async () => {
  await company('IN', async (f) => {
    const policy = await getRetentionPolicy(f.trx, f.orgId);
    assert.equal(policy.legalMinimum, 8);
    const inv = await createInvoice(f.trx, f.orgId, null, { branchId: f.branchId, customerId: f.customer, date: '2017-05-10', dueDate: '2017-06-10', status: 'approved', lines: [{ description: 'Old sale', qty: 1, ratePaise: 100_00, gstRatePct: 0 }] });
    const scan = await attachFile(f.trx, f.orgId, null, { type: 'invoice', targetId: inv.id, filename: 'scan.pdf', bytes: PDF });
    const row = (await retentionRows(f.trx, f.orgId, '2026-12-02')).find((r) => r.id === scan.id)!;
    assert.equal(row.keptUntil, '2026-03-31', 'eight years after 31 March 2018');
    assert.equal(row.eligible, true);
  });
});
