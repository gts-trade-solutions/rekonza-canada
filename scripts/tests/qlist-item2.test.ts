// Query list items 2 and 4: the HSN/SAC box finds codes from GSTN's HSN/SAC
// master, not only the company's saved list, so a new company typing 9983 in
// a service's SAC box is offered 998311 and the rest, with the rate where the
// notification fixes one. The company's saved codes come first.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/qlist-item2.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db, type Trx } from '../../lib/server/db';
import { searchHsnMaster, lookupHsnMaster, MASTER_SOURCE } from '../../lib/tax/hsn-master';
import { searchHsnCodes } from '../../lib/server/services/hsn-search';
import { setPolicies } from '../../lib/server/services/org-settings';

async function rolledBack(fn: (trx: Trx) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => { await fn(trx); throw rollback; });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

test('the master is GSTN\'s, with its source and date recorded', () => {
  assert.match(MASTER_SOURCE.url, /gst\.gov\.in/);
  assert.equal(MASTER_SOURCE.fetched, '2026-11-30');
  assert.equal(lookupHsnMaster('8708')?.kind, 'hsn');
  assert.equal(lookupHsnMaster('998311')?.kind, 'sac');
  assert.equal(lookupHsnMaster('12345678'), null, 'a code that does not exist is not found');
});

test('a 4-digit code lists itself first, then the codes under it, shortest first', () => {
  const hits = searchHsnMaster('8708', { kind: 'goods', digits: 4, limit: 50 });
  assert.equal(hits[0].code, '8708');
  assert.ok(hits.length > 10);
  assert.ok(hits.every((h) => h.code.startsWith('8708') && h.kind === 'hsn'));
  const lengths = hits.map((h) => h.code.length);
  assert.deepEqual(lengths, [...lengths].sort((a, b) => a - b), 'heading, then sub-headings, then tariff items');
  assert.ok(hits.some((h) => h.code === '870830' && /BRAKES/i.test(h.description)));
});

test('6- and 8-digit codes are found, and a bare "OTHER" says what it is the other of', () => {
  assert.equal(searchHsnMaster('870830', { kind: 'goods' })[0].code, '870830');
  const eight = searchHsnMaster('87083000', { kind: 'goods' });
  assert.equal(eight.length, 1);
  assert.equal(eight[0].code, '87083000');
  const other = searchHsnMaster('87081090', { kind: 'goods' })[0];
  assert.match(other.description, /^Other — BUMPERS/i);
});

test('a service: 9983 offers the SAC codes under it, 998311 at 18%; goods are never offered', () => {
  const hits = searchHsnMaster('9983', { kind: 'service', digits: 4 });
  assert.equal(hits[0].code, '9983');
  assert.ok(hits.every((h) => h.kind === 'sac'));
  const consulting = hits.find((h) => h.code === '998311');
  assert.ok(consulting, '998311 is offered');
  assert.equal(consulting!.ratePct, 18);
  assert.equal(consulting!.rateNote, null);
  const heading = hits[0];
  assert.equal(heading.ratePct, null, 'a heading has no single rate');
  assert.match(heading.rateNote ?? '', /Check the rate/);
  assert.ok(searchHsnMaster('99', { kind: 'goods' }).every((h) => h.kind === 'hsn'), 'a goods search offers no SAC');
  assert.equal(searchHsnMaster('8708', { kind: 'service' }).length, 0, 'a service search offers no HSN');
});

test('goods carry no rate from the master: the person is told to check it', () => {
  const h = searchHsnMaster('870830', { kind: 'goods' })[0];
  assert.equal(h.ratePct, null);
  assert.match(h.rateNote ?? '', /Check the GST rate/);
});

test('the HSN digits setting decides the shortest code offered', () => {
  const six = searchHsnMaster('8708', { kind: 'goods', digits: 6, limit: 200 });
  assert.ok(six.length > 0);
  assert.ok(six.every((h) => h.code.length >= 6), 'a 6-digit business is not offered the 4-digit heading');
  const eight = searchHsnMaster('87', { kind: 'goods', digits: 8, limit: 200 });
  assert.ok(eight.length > 0 && eight.every((h) => h.code.length === 8), 'a shorter prefix still lists the 8-digit codes beneath it');
  const sac6 = searchHsnMaster('9983', { kind: 'service', digits: 8 });
  assert.ok(sac6.length > 0 && sac6.every((h) => h.code.length === 6), 'a SAC is at most 6 digits, so 8 asks for 6');
});

test('words search the descriptions; an unknown code finds nothing', () => {
  const brakes = searchHsnMaster('brakes', { kind: 'goods' });
  assert.ok(brakes.some((h) => h.code.startsWith('8708')));
  assert.ok(searchHsnMaster('management consulting', { kind: 'service' }).some((h) => h.code === '998311'));
  assert.equal(searchHsnMaster('00000', {}).length, 0);
  assert.equal(searchHsnMaster('', {}).length, 0);
});

test('the search a company sees: its saved codes first, with its own rate, then the master', async () => {
  await rolledBack(async (trx) => {
    const orgId = Number((await trx.insertInto('organizations').values({ name: 'HSN Search Co' }).executeTakeFirstOrThrow()).insertId);
    // A new company has no saved codes: the master alone answers.
    const fresh = await searchHsnCodes(trx, orgId, '9983', { kind: 'service' });
    assert.equal(fresh.digits, 4);
    assert.ok(fresh.hits.length > 5);
    assert.ok(fresh.hits.every((h) => h.source === 'master'));
    assert.equal(fresh.hits.find((h) => h.code === '998311')?.ratePct, 18);

    // A saved code leads and lends the company's rate; it is not listed twice.
    await trx.insertInto('hsn_codes').values({ org_id: orgId, code: '870830', kind: 'hsn', description: 'Brake pads and shoes', gst_rate_pct: 18, uqc: 'SET', is_active: 1 }).execute();
    const r = await searchHsnCodes(trx, orgId, '8708', { kind: 'goods' });
    assert.equal(r.hits[0].code, '8708', 'the exact code typed leads, whichever list it is on');
    assert.equal(r.hits[1].code, '870830');
    assert.equal(r.hits[1].source, 'company');
    assert.equal(r.hits[1].ratePct, 18);
    assert.equal(r.hits[1].uqc, 'SET');
    assert.equal(r.hits.filter((h) => h.code === '870830').length, 1);

    // An inactive saved code is not offered as the company's.
    await trx.updateTable('hsn_codes').set({ is_active: 0 }).where('org_id', '=', orgId).execute();
    const off = await searchHsnCodes(trx, orgId, '870830', { kind: 'goods' });
    assert.equal(off.hits[0].source, 'master');

    // The digits setting (Settings → Items) is the company's.
    await setPolicies(trx, orgId, null, { hsn: { digits: 8 } });
    const eight = await searchHsnCodes(trx, orgId, '8708', { kind: 'goods' });
    assert.equal(eight.digits, 8);
    assert.ok(eight.hits.every((h) => h.code.length === 8));
  });
});

test.after(() => db.destroy());
