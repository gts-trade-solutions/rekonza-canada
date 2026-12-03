// SCIM 2.0 user provisioning (migration 156): a token shown once, users
// created, changed and switched off by the identity provider the way Entra ID
// and Okta send it, filters, and the limits (no admins, no duplicate emails).
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/scim.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import {
  createScimToken, createScimUser, deactivateScimUser, getScimUser, listScimUsers, parseFilter, patchScimUser, replaceScimUser,
  revokeScimToken, scimCaller, scimStatus, ScimError,
} from '../../lib/server/auth/scim';

test.after(() => db.destroy());

const BASE = 'https://books.example/api/scim/v2';

async function company(fn: (trx: Trx, orgId: number, adminId: number, stamp: string) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'Scim Test Ltd', email: `scim-${stamp}@example.ca`, country: 'CA', gstRegistrationType: 'regular' },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: `${stamp.slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Admin', email: `scim-admin-${stamp}@example.ca`, password: 'Maple@2026Test' },
      });
      const admin = await trx.selectFrom('users').select('id').where('org_id', '=', created.orgId).executeTakeFirstOrThrow();
      await fn(trx, created.orgId, admin.id, stamp);
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const bearer = (token: string) => new Request(`${BASE}/Users`, { headers: { authorization: `Bearer ${token}` } });

test('filters: userName, externalId and emails.value with eq; anything else refused', () => {
  assert.deepEqual(parseFilter('userName eq "Ann.Lee@Example.ca"'), { field: 'email', value: 'ann.lee@example.ca' });
  assert.deepEqual(parseFilter('externalId eq "a1b2-C3"'), { field: 'scim_external_id', value: 'a1b2-C3' });
  assert.deepEqual(parseFilter('emails[type eq "work"].value eq "x@y.ca"'), { field: 'email', value: 'x@y.ca' });
  assert.equal(parseFilter(null), null);
  assert.throws(() => parseFilter('name.familyName co "Lee"'), (e: unknown) => e instanceof ScimError && e.status === 400);
});

test('a token: shown once, kept hashed, replaced by the next, revoked', async () => {
  await company(async (trx, orgId, adminId) => {
    await assert.rejects(createScimToken(trx, orgId, adminId, 'admin' as never), /admin is made in the app/);
    const first = await createScimToken(trx, orgId, adminId, 'staff');
    assert.match(first, /^scim_[A-Za-z0-9_-]{40,}$/);
    const stored = await trx.selectFrom('scim_tokens').select(['token_hash', 'prefix']).where('org_id', '=', orgId).executeTakeFirstOrThrow();
    assert.notEqual(stored.token_hash, first, 'only its hash is kept');
    assert.deepEqual(await scimCaller(bearer(first), trx), { orgId, defaultRole: 'staff' });
    const second = await createScimToken(trx, orgId, adminId, 'viewer');
    assert.equal(await scimCaller(bearer(first), trx), null, 'the earlier token stopped');
    assert.deepEqual(await scimCaller(bearer(second), trx), { orgId, defaultRole: 'viewer' });
    assert.equal(await scimCaller(bearer('scim_not-a-real-token-at-all-000000'), trx), null);
    assert.equal(await scimCaller(new Request(BASE), trx), null);
    assert.equal((await scimStatus(trx, orgId)).token?.defaultRole, 'viewer');
    await revokeScimToken(trx, orgId);
    assert.equal(await scimCaller(bearer(second), trx), null);
    await assert.rejects(revokeScimToken(trx, orgId), /no provisioning token/);
  });
});

test('users: created, found, renamed, re-roled and switched off as Entra ID and Okta send it', async () => {
  await company(async (trx, orgId, adminId, stamp) => {
    const email = `ann.lee-${stamp}@example.ca`;
    const ann = await createScimUser(trx, orgId, 'viewer', {
      userName: email, externalId: 'entra-001', name: { givenName: 'Ann', familyName: 'Lee' }, active: true,
      emails: [{ value: email, type: 'work', primary: true }],
    }, BASE);
    assert.equal(ann.userName, email);
    assert.equal(ann.displayName, 'Ann Lee');
    assert.equal(ann.roles[0].value, 'viewer', 'the token\'s starting role');
    assert.equal(ann.externalId, 'entra-001');
    assert.equal(ann.meta.location, `${BASE}/Users/${ann.id}`);
    const row = await trx.selectFrom('users').select(['scim_managed', 'role', 'is_active']).where('id', '=', Number(ann.id)).executeTakeFirstOrThrow();
    assert.equal(row.scim_managed, 1);

    // The same email again, and an admin, are refused.
    await assert.rejects(createScimUser(trx, orgId, 'viewer', { userName: email }, BASE), (e: unknown) => e instanceof ScimError && e.status === 409 && e.scimType === 'uniqueness');
    await assert.rejects(createScimUser(trx, orgId, 'viewer', { userName: `boss-${stamp}@example.ca`, roles: [{ value: 'admin' }] }, BASE), /admin is made in the app/);
    await assert.rejects(createScimUser(trx, orgId, 'viewer', { displayName: 'No Email' }, BASE), /needs an email/);

    // Found by the filters providers use.
    const byName = await listScimUsers(trx, orgId, BASE, { filter: `userName eq "${email.toUpperCase()}"`, startIndex: 1, count: 10 });
    assert.equal(byName.totalResults, 1);
    assert.equal(byName.Resources[0].id, ann.id);
    assert.equal((await listScimUsers(trx, orgId, BASE, { filter: 'externalId eq "entra-001"', startIndex: 1, count: 10 })).totalResults, 1);
    assert.equal((await listScimUsers(trx, orgId, BASE, { filter: 'userName eq "nobody@example.ca"', startIndex: 1, count: 10 })).totalResults, 0);
    const all = await listScimUsers(trx, orgId, BASE, { filter: null, startIndex: 1, count: 1 });
    assert.equal(all.totalResults, 2, 'the admin and Ann');
    assert.equal(all.itemsPerPage, 1);

    // Entra ID: Replace with paths, capitalised, "False" as a string.
    let p = await patchScimUser(trx, orgId, ann.id, { Operations: [
      { op: 'Replace', path: 'name.familyName', value: 'Lee-Wong' },
      { op: 'Replace', path: 'emails[type eq "work"].value', value: `ann.wong-${stamp}@example.ca` },
      { op: 'Add', path: 'roles', value: [{ value: 'accountant' }] },
    ] }, BASE);
    assert.equal(p.displayName, 'Ann Lee-Wong');
    assert.equal(p.userName, `ann.wong-${stamp}@example.ca`);
    assert.equal(p.roles[0].value, 'accountant');
    p = await patchScimUser(trx, orgId, ann.id, { Operations: [{ op: 'Replace', path: 'active', value: 'False' }] }, BASE);
    assert.equal(p.active, false);
    const session = await trx.selectFrom('users').select('is_active').where('id', '=', Number(ann.id)).executeTakeFirstOrThrow();
    assert.equal(session.is_active, 0);
    // Okta: replace with a value object and no path.
    p = await patchScimUser(trx, orgId, ann.id, { Operations: [{ op: 'replace', value: { active: true, displayName: 'Ann L. Wong' } }] }, BASE);
    assert.equal(p.active, true);
    assert.equal(p.displayName, 'Ann L. Wong');
    await assert.rejects(patchScimUser(trx, orgId, ann.id, { Operations: [{ op: 'move', path: 'active', value: true }] }, BASE), /not supported/);
    await assert.rejects(patchScimUser(trx, orgId, ann.id, { Operations: [{ op: 'replace', path: 'roles', value: 'admin' }] }, BASE), /admin is made in the app/);

    // PUT replaces; a missing user is a SCIM 404.
    const put = await replaceScimUser(trx, orgId, ann.id, { userName: `ann.wong-${stamp}@example.ca`, displayName: 'Ann Wong', active: true, externalId: 'entra-001b' }, BASE);
    assert.equal(put.displayName, 'Ann Wong');
    assert.equal(put.externalId, 'entra-001b');
    await assert.rejects(getScimUser(trx, orgId, '999999999', BASE), (e: unknown) => e instanceof ScimError && e.status === 404);
    await assert.rejects(getScimUser(trx, orgId, 'abc', BASE), (e: unknown) => e instanceof ScimError && e.status === 404);

    // DELETE switches off; the only admin cannot be switched off by the provider.
    await deactivateScimUser(trx, orgId, ann.id);
    assert.equal((await getScimUser(trx, orgId, ann.id, BASE)).active, false);
    assert.ok(await trx.selectFrom('users').select('id').where('id', '=', Number(ann.id)).executeTakeFirst(), 'never deleted: the books keep who did what');
    await assert.rejects(deactivateScimUser(trx, orgId, String(adminId)), (e: unknown) => e instanceof ScimError && e.status === 409);
    // An admin's role is the app's: a provider's role change leaves it.
    const admin = await patchScimUser(trx, orgId, String(adminId), { Operations: [{ op: 'replace', path: 'roles', value: [{ value: 'viewer' }] }] }, BASE);
    assert.equal(admin.roles[0].value, 'admin');
  });
});
