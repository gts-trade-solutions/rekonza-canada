// Whose records a person sees inside their company (lib/server/own-records.ts):
// an admin, or someone an admin let see all, sees every record; anyone else
// sees what they created; another person's record is "not found", as another
// company's is; the company-wide screens are refused to restricted users.

import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../../lib/server/db';
import { assertOwned, canSee, isCompanyWide, ownedBy, ownerScope, seesAllRecords, withOwnerScope, OWN_REPORTS } from '../../lib/server/own-records';
import { addUser, listUsers, updateUser } from '../../lib/server/services/users';
import { wipeOrganizations } from '../../lib/server/seed/wipe';

let orgId = 0;
let alice = 0;
let bob = 0;

test.before(async () => {
  const o = await db.insertInto('organizations').values({ name: `Own Records Test ${Date.now()}`, fiscal_year_start_month: 4, base_currency: 'INR' } as never).executeTakeFirstOrThrow();
  orgId = Number(o.insertId);
  await db.insertInto('branches').values({ org_id: orgId, name: 'Head office', state_code: '33', is_primary: 1 } as never).execute();
  await db.transaction().execute(async (trx) => {
    alice = (await addUser(trx, orgId, { name: 'Alice Sales', email: `alice-${orgId}@example.test`, role: 'sales' })).id;
    bob = (await addUser(trx, orgId, { name: 'Bob Sales', email: `bob-${orgId}@example.test`, role: 'sales' })).id;
  });
  // A document each, as each would raise it.
  for (const [who, no] of [[alice, 'OWN-A'], [bob, 'OWN-B']] as const) {
    await db.insertInto('files').values({ org_id: orgId, filename: `${no}.pdf`, content_type: 'application/pdf', size_bytes: 1, storage_key: `test/${no}-${orgId}`, uploaded_by_user_id: who } as never).execute();
  }
});

test.after(async () => {
  if (orgId) await wipeOrganizations(db, [orgId]);
  await db.destroy();
});

const filesSeen = () => ownedBy(db.selectFrom('files').select('filename').where('org_id', '=', orgId), 'uploaded_by_user_id').orderBy('filename').execute();

test('who sees all: an admin always; anyone else only when ticked', () => {
  assert.equal(seesAllRecords({ role: 'admin' }), true);
  assert.equal(seesAllRecords({ role: 'admin', seesAll: false }), true, 'an admin sees all whatever the tick says');
  assert.equal(seesAllRecords({ role: 'accountant' }), false);
  assert.equal(seesAllRecords({ role: 'accountant', seesAll: true }), true);
});

test('a restricted person lists only what they created; someone who sees all lists everything', async () => {
  assert.equal(ownerScope(), null, 'outside a request (scripts, tests, the scheduler) nothing is narrowed');
  assert.deepEqual((await filesSeen()).map((f) => f.filename), ['OWN-A.pdf', 'OWN-B.pdf']);
  await withOwnerScope(alice, async () => {
    assert.deepEqual((await filesSeen()).map((f) => f.filename), ['OWN-A.pdf'], 'Alice sees her own upload only');
  });
  await withOwnerScope(bob, async () => {
    assert.deepEqual((await filesSeen()).map((f) => f.filename), ['OWN-B.pdf']);
  });
  await withOwnerScope(null, async () => {
    assert.equal((await filesSeen()).length, 2, 'an admin (scope null) sees both');
  });
});

test("another person's record is 'not found', as another company's is; the approver's exception lets it through", async () => {
  await withOwnerScope(alice, async () => {
    assert.doesNotThrow(() => assertOwned(alice));
    assert.throws(() => assertOwned(bob, { what: 'invoice' }), (e: { status?: number; message: string }) => e.status === 404 && /That invoice was not found/.test(e.message));
    assert.throws(() => assertOwned(null), /not found/, 'a record with no creator is not theirs either');
    assert.doesNotThrow(() => assertOwned(bob, { unless: true }), 'an approver opening a document waiting for them');
    assert.equal(canSee(alice), true);
    assert.equal(canSee(bob), false);
  });
  assert.doesNotThrow(() => assertOwned(bob), 'outside a restricted request everything is visible');
});

test('the company-wide screens are refused to restricted users; their own documents are not', () => {
  const q = (s = '') => new URLSearchParams(s);
  for (const p of ['/api/gst/returns', '/api/banking/accounts', '/api/payroll/runs', '/api/audit', '/api/audit/export', '/api/integration-check', '/api/reports/consolidated', '/api/odata/invoices', '/api/fixed-assets']) {
    assert.equal(isCompanyWide(p, q()), true, p);
  }
  assert.equal(isCompanyWide('/api/reports', q('report=balance-sheet&to=2026-11-30')), true, 'the balance sheet adds up everyone');
  assert.equal(isCompanyWide('/api/reports', q('report=general-ledger')), true);
  assert.equal(isCompanyWide('/api/export', q('module=all')), true, 'the whole book at once');
  for (const p of ['/api/invoices', '/api/bills', '/api/payments', '/api/expenses', '/api/journal', '/api/files', '/api/contacts', '/api/items', '/api/accounts', '/api/settings']) {
    assert.equal(isCompanyWide(p, q()), false, p);
  }
  // A report opens for a restricted user only once it reads their own documents (OWN_REPORTS).
  for (const r of OWN_REPORTS) assert.equal(isCompanyWide('/api/reports', q(`report=${r}`)), false, r);
});

test('Settings → Users: the admin turns "Sees all records" on and off, and the list says so', async () => {
  const seen = async () => (await listUsers(db, orgId)).find((u) => u.id === String(alice))!.seesAll;
  assert.equal(await seen(), false, 'a new user sees only their own');
  await db.transaction().execute((trx) => updateUser(trx, orgId, alice, { seesAll: true }));
  assert.equal(await seen(), true);
  const r = await db.transaction().execute((trx) => updateUser(trx, orgId, alice, { seesAll: false }));
  assert.equal(await seen(), false);
  assert.equal(r.before.seesAllRecords, true, 'the change is kept for the audit trail, before → after');
  assert.equal((r.after as { seesAllRecords?: boolean }).seesAllRecords, false);
});

test('someone with no home branch ("Primary" in Settings → Users) acts in the primary branch, not in none', async () => {
  const { allowedBranchIds } = await import('../../lib/server/auth/branches');
  const primary = (await db.selectFrom('branches').select('id').where('org_id', '=', orgId).where('is_primary', '=', 1).executeTakeFirstOrThrow()).id;
  const allowed = await allowedBranchIds({ userId: alice, orgId, role: 'accountant', homeBranchId: null });
  assert.deepEqual([...allowed], [primary]);
});
