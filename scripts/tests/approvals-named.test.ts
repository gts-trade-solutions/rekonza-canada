// The approval matrix by job, person and department (migration 159): a
// $12,000 bill routes Department Head → Finance Manager → CFO before it posts,
// each told under the bell when it is their turn, nobody out of order, and an
// admin kept out of a chain that does not name them.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/approvals-named.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { addUser } from '../../lib/server/services/users';
import { saveCostCentre } from '../../lib/server/services/cost-centres';
import { approve, approvalProgress, listRules, pendingApprovals, reject, saveRule } from '../../lib/server/services/approvals';
import { createBill, postBill } from '../../lib/server/services/purchases';
import type { RoleName } from '../../lib/types';

test.after(() => db.destroy());

interface Fx { trx: Trx; orgId: number; branchId: number; adminId: number; stamp: string }

async function company(fn: (f: Fx) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'Approvals Test Ltd', email: `appr-${stamp}@example.ca`, country: 'CA', gstRegistrationType: 'regular' },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: `${stamp.slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Admin', email: `appr-admin-${stamp}@example.ca`, password: 'Maple@2026Test' },
      });
      const admin = await trx.selectFrom('users').select('id').where('org_id', '=', created.orgId).executeTakeFirstOrThrow();
      await fn({ trx, orgId: created.orgId, branchId: Object.values(created.branches)[0], adminId: admin.id, stamp });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const customRole = async (f: Fx, name: string) => Number((await f.trx.insertInto('custom_roles').values({
  org_id: f.orgId, name, base_role: 'accountant', permissions: JSON.stringify({}),
} as never).executeTakeFirstOrThrow()).insertId);
const person = async (f: Fx, name: string, role: RoleName, customRoleId?: number) =>
  (await addUser(f.trx, f.orgId, { name, email: `${name.toLowerCase().replace(/\s/g, '.')}-${f.stamp}@example.ca`, role, customRoleId: customRoleId ?? null })).id;
const vendor = async (f: Fx) => Number((await f.trx.insertInto('contacts').values({
  org_id: f.orgId, kind: 'vendor', display_name: 'Big Supplier', state_code: 'ON', gst_treatment: 'registered', currency: 'CAD',
} as never).executeTakeFirstOrThrow()).insertId);
const bell = async (f: Fx, userId: number) => (await f.trx.selectFrom('notifications').select(['title', 'body']).where('user_id', '=', userId).orderBy('id').execute()).map((n) => `${n.title} | ${n.body}`);

test('a $12,000 bill: Department Head → Finance Manager → CFO, each in turn, then it posts', async () => {
  await company(async (f) => {
    const fm = await customRole(f, 'Finance Manager');
    const cfoRole = await customRole(f, 'CFO');
    const clerk = await person(f, 'Clara Clerk', 'staff');
    const head = await person(f, 'Hugo Head', 'staff');
    const finance = await person(f, 'Fiona Finance', 'accountant', fm);
    const cfo = await person(f, 'Carl Cfo', 'accountant', cfoRole);
    const ops = await saveCostCentre(f.trx, f.orgId, { code: 'OPS', name: 'Operations', category: 'Department', headUserId: head });

    await assert.rejects(saveRule(f.trx, f.orgId, { documentType: 'bill', thresholdPaise: 0, approverRole: 'admin', isActive: true, approvers: [{ kind: 'user', userId: finance }, { kind: 'user', userId: finance }] }), /two steps/);
    await saveRule(f.trx, f.orgId, {
      documentType: 'bill', thresholdPaise: 10_000_00, approverRole: 'accountant', isActive: true, adminMayApprove: false,
      approvers: [{ kind: 'cost_centre_head' }, { kind: 'custom_role', customRoleId: fm }, { kind: 'custom_role', customRoleId: cfoRole }],
    });
    const [rule] = await listRules(f.trx, f.orgId);
    assert.deepEqual(rule.approvers.map((a) => a.label), ["the head of the document's department", 'the Finance Manager', 'the CFO']);
    assert.equal(rule.adminMayApprove, false);

    const supplier = await vendor(f);
    const b = await createBill(f.trx, f.orgId, clerk, {
      branchId: f.branchId, vendorId: supplier, vendorInvoiceNo: 'INV-12000', date: '2026-11-20', dueDate: '2026-12-20', costCentreId: ops,
      lines: [{ description: 'Equipment', qty: 1, ratePaise: 10_619_47, gstRatePct: 13 }], holdForApproval: true,
    } as never);
    assert.equal(b.heldForApproval, true, 'routed automatically, not refused');
    assert.equal(b.journalEntryId, null, 'nothing posted yet');
    assert.deepEqual(await bell(f, head), ['BILL/2026/0001 waits for your approval | Step 1 of 3: Hugo Head (head of Operations).'.replace('BILL/2026/0001', b.internalNo)]);
    assert.equal((await bell(f, finance)).length, 0, 'the Finance Manager is not told before their turn');

    const act = (userId: number, role: RoleName) => approve(f.trx, f.orgId, { userId, role }, 'bill', b.id, postBill);
    await assert.rejects(act(finance, 'accountant'), /step 1 of 3: it needs approval by Hugo Head \(head of Operations\)/);
    await assert.rejects(act(f.adminId, 'admin'), /needs approval by Hugo Head/, 'an admin is kept out of a chain that does not name them');
    assert.deepEqual(await act(head, 'staff'), { pending: true, step: 1, of: 3, nextRole: 'accountant' });
    assert.equal((await bell(f, finance)).length, 1, 'the Finance Manager is told now');
    await assert.rejects(act(cfo, 'accountant'), /step 2 of 3: it needs approval by the Finance Manager/);
    await assert.rejects(act(head, 'staff'), /approved an earlier step/);
    assert.equal((await act(finance, 'accountant')).pending, true);
    const list = await pendingApprovals(f.trx, f.orgId);
    assert.equal(list[0].approverLabel, 'the CFO');
    assert.equal(list[0].step, 3);
    const done = await act(cfo, 'accountant');
    assert.equal(done.pending, false);
    const posted = await f.trx.selectFrom('bills').select(['status', 'approval_status', 'journal_entry_id']).where('id', '=', b.id).executeTakeFirstOrThrow();
    assert.equal(posted.approval_status, 'approved');
    assert.ok(posted.journal_entry_id, 'posted at the last step');
  });
});

test('no department head: the step falls to an admin; a step only the named person may send back', async () => {
  await company(async (f) => {
    const clerk = await person(f, 'Clara Clerk', 'staff');
    const boss = await person(f, 'Bea Boss', 'accountant');
    await saveRule(f.trx, f.orgId, { documentType: 'bill', thresholdPaise: 0, approverRole: 'accountant', isActive: true, adminMayApprove: false, approvers: [{ kind: 'cost_centre_head' }, { kind: 'user', userId: boss }] });
    const supplier = await vendor(f);
    const b = await createBill(f.trx, f.orgId, clerk, {
      branchId: f.branchId, vendorId: supplier, vendorInvoiceNo: 'X-1', date: '2026-11-20', dueDate: '2026-12-20',
      lines: [{ description: 'Paper', qty: 1, ratePaise: 100_00, gstRatePct: 13 }], holdForApproval: true,
    } as never);
    const p = await approvalProgress(f.trx, f.orgId, 'bill', b.id, b.totalPaise);
    assert.equal(p?.approver.label, 'an admin (the document has no department head)');
    assert.ok((await bell(f, f.adminId)).length === 1, 'the admins are told');
    await assert.rejects(reject(f.trx, f.orgId, { userId: boss, role: 'accountant' }, 'bill', b.id, 'Not needed'), /Only an admin/);
    assert.equal((await approve(f.trx, f.orgId, { userId: f.adminId, role: 'admin' }, 'bill', b.id, postBill)).pending, true);
    await assert.rejects(approve(f.trx, f.orgId, { userId: clerk, role: 'staff' }, 'bill', b.id, postBill), /submitted/);
    assert.equal((await approve(f.trx, f.orgId, { userId: boss, role: 'accountant' }, 'bill', b.id, postBill)).pending, false);
  });
});
