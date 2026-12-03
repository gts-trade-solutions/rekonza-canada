// A company on trial (migration 160): the session says how long is left;
// once the date passes, every write is refused with 'trial_ended' while
// reads, sign-out and one's own password stay open; the operator moves the
// date on and the gate opens again at once.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/trial.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../../lib/server/db';
import { ApiError } from '../../lib/server/http';
import { assertTrialOpen, forgetTrial, trialState, trialUntil } from '../../lib/server/trial';

test.after(() => db.destroy());

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const daysFromNow = (n: number) => ymd(new Date(Date.now() + n * 86_400_000));

test('the state the screens see: days left, and over once the day has passed', () => {
  assert.equal(trialState(null), null, 'not on trial');
  const soon = trialState(daysFromNow(10))!;
  assert.deepEqual([soon.daysLeft, soon.ended], [10, false]);
  const today = trialState(daysFromNow(0))!;
  assert.deepEqual([today.daysLeft, today.ended], [0, false], 'the last day is still open');
  const over = trialState(daysFromNow(-1))!;
  assert.deepEqual([over.daysLeft, over.ended], [-1, true]);
});

test('the gate: writes refused once over, reads and sign-out never; the operator moving the date reopens it', async () => {
  const orgId = Number((await db.insertInto('organizations').values({ name: `Trial gate test ${Date.now()}`, trial_until: daysFromNow(-3) }).executeTakeFirstOrThrow()).insertId);
  try {
    forgetTrial(orgId);
    assert.equal(await trialUntil(orgId), daysFromNow(-3));
    await assert.rejects(assertTrialOpen(orgId, 'POST', '/api/invoices'), (e: unknown) => e instanceof ApiError && e.status === 402 && e.code === 'trial_ended' && /read and export/.test(e.message));
    await assert.rejects(assertTrialOpen(orgId, 'PATCH', '/api/bills/1'), /trial ended/i);
    await assert.rejects(assertTrialOpen(orgId, 'DELETE', '/api/contacts/1'), /trial ended/i);
    await assertTrialOpen(orgId, 'GET', '/api/invoices');
    await assertTrialOpen(orgId, 'POST', '/api/auth/logout');
    await assertTrialOpen(orgId, 'POST', '/api/auth/change-password');
    await assertTrialOpen(orgId, 'PATCH', '/api/notifications');
    // Moved on by the operator: open again without waiting for the cache.
    await db.updateTable('organizations').set({ trial_until: daysFromNow(90) }).where('id', '=', orgId).execute();
    await assert.rejects(assertTrialOpen(orgId, 'POST', '/api/invoices'), /trial ended/i, 'still refused from the cache');
    forgetTrial(orgId);
    await assertTrialOpen(orgId, 'POST', '/api/invoices');
    // Lifted: not on trial at all.
    await db.updateTable('organizations').set({ trial_until: null }).where('id', '=', orgId).execute();
    forgetTrial(orgId);
    assert.equal(await trialUntil(orgId), null);
    await assertTrialOpen(orgId, 'POST', '/api/invoices');
  } finally {
    await db.deleteFrom('organizations').where('id', '=', orgId).execute();
  }
});
