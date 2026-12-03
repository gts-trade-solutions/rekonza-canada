// The Canada checklist's stage 6 (migration 147): PIPEDA, FINTRAC, the audit
// trail review, marketplace sales tax, CPA-005 EFT files and single sign-on.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/stage6.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { createInvoice } from '../../lib/server/services/sales';
import { createBankAccount } from '../../lib/server/services/banking';
import { receivePayment } from '../../lib/server/services/payments';
import { cpa005File, julian, RECORD_LENGTH, type Cpa005Originator } from '../../lib/eft/cpa005';
import { largeCashDays, largeCashRegister, recordReport, deleteReport, structuringHints, type CashReceipt } from '../../lib/server/services/fintrac';
import { detect, pseudonymize, restoreNames, localTime, type AuditRow } from '../../lib/server/analytics/audit-review';
import {
  assessBreach, commissionerReport, deleteBreach, extendRequest, fiscalYearEnd, getPrivacySettings, listBreaches, logBreach, logRequest,
  markBreach, retainedUntil, setPrivacySettings,
} from '../../lib/server/services/privacy';
import { finishSignIn, issuerProblem, passwordRefused, saveSsoConfig, startSignIn, tokenEmail, verifyIdToken } from '../../lib/server/auth/oidc';
import { gstHstReturn, pstReturns } from '../../lib/server/reports/canada-sales-tax';

const cents = (v: string | number) => Math.round(Number(v) * 100);

// ── CPA-005 ──────────────────────────────────────────────────────────────────

const originator: Cpa005Originator = { clientNumber: '0123456789', processingCentre: '00320', shortName: 'MAPLE LEAF', longName: 'Maple Leaf Auto Parts Inc.', transactionCode: '460', currency: 'CAD' };

test('CPA-005: records of 1464 characters, six credits to a C record, and the totals in the trailer', () => {
  const credits = Array.from({ length: 7 }, (_, i) => ({
    amountCents: 1000_00 + i, payDate: '2026-12-04', routing: '000312345', account: `5551234${i}`, payeeName: `Supplier ${i} Ltée`,
    customerNumber: `PB-2026-0001/${i}`, sundry: `BILL-${i}`,
  }));
  const f = cpa005File(originator, { fileNumber: 12, created: '2026-12-02' }, credits);
  const records = f.text.split('\r\n').filter(Boolean);
  assert.equal(f.text.endsWith('\r\n'), true);
  assert.deepEqual(records.map((r) => r[0]), ['A', 'C', 'C', 'Z']);
  for (const r of records) assert.equal(r.length, RECORD_LENGTH);
  const [a, c1, c2, z] = records;
  assert.equal(a.slice(1, 10), '000000001');
  assert.equal(a.slice(10, 20), '0123456789');
  assert.equal(a.slice(20, 24), '0012');
  assert.equal(a.slice(24, 30), '026336', '2 December 2026 is day 336');
  assert.equal(a.slice(30, 35), '00320');
  assert.equal(a.slice(55, 58), 'CAD');
  // The first credit's segment.
  assert.equal(c1.slice(1, 10), '000000002');
  assert.equal(c1.slice(24, 27), '460');
  assert.equal(c1.slice(27, 37), '0000100000');
  assert.equal(c1.slice(37, 43), julian('2026-12-04'));
  assert.equal(c1.slice(43, 52), '000312345');
  assert.equal(c1.slice(52, 64), '55512340    ', 'the account is left-justified, space-filled');
  assert.equal(c1.slice(64, 89), '0'.repeat(25));
  assert.equal(c1.slice(89, 104), 'MAPLE LEAF     ');
  assert.equal(c1.slice(104, 134).trim(), 'Supplier 0 Ltee', 'accents dropped to plain ASCII');
  assert.equal(c1.slice(134, 164).trim(), 'Maple Leaf Auto Parts Inc.');
  assert.equal(c1.slice(174, 193).trim(), 'PB-2026-0001/0');
  assert.equal(c1.slice(214, 229).trim(), 'BILL-0');
  // The seventh credit is alone on the second C record; its other five segments are blank.
  assert.equal(c2.slice(24, 27), '460');
  assert.equal(c2.slice(264).trim(), '');
  assert.equal(z.slice(1, 10), '000000004');
  assert.equal(z.slice(24, 46), '0'.repeat(22));
  assert.equal(Number(z.slice(46, 60)), credits.reduce((t, c) => t + c.amountCents, 0));
  assert.equal(z.slice(60, 68), '00000007');
  assert.equal(z.slice(68), '0'.repeat(RECORD_LENGTH - 68));
});

test('CPA-005: a test file, the routing line, and what is refused', () => {
  const credit = { amountCents: 500_00, payDate: '2026-12-04', routing: '000312345', account: '1234567', payeeName: 'Bay Street Supplies', customerNumber: 'X', sundry: '' };
  const t = cpa005File(originator, { fileNumber: 0, created: '2026-12-02', test: true, routingLine: true }, [credit]);
  const lines = t.text.split('\r\n');
  assert.equal(lines[0], '$$AA01CPA1464[TEST[NL$$');
  assert.equal(lines[1].slice(20, 24), 'TEST');
  assert.throws(() => cpa005File(originator, { fileNumber: 1, created: '2026-12-02' }, [{ ...credit, routing: 'HDFC0001234' }]), /institution and 5-digit transit/);
  assert.throws(() => cpa005File(originator, { fileNumber: 1, created: '2026-12-02' }, [{ ...credit, account: '1234567890123' }]), /1 to 12 letters/);
  assert.throws(() => cpa005File({ ...originator, processingCentre: '' }, { fileNumber: 1, created: '2026-12-02' }, [credit]), /processing centre/);
  assert.equal(julian('2024-12-31'), '024366', 'a leap year has 366 days');
});

// ── FINTRAC ──────────────────────────────────────────────────────────────────

const receipt = (id: number, contactId: string, date: string, dollars: number): CashReceipt => ({ id: String(id), number: `PR-${id}`, date, contactId, contact: `Payer ${contactId}`, amountPaise: Math.round(dollars * 100) });

test('FINTRAC: a day of $10,000 or more in cash from one payer is reported within 15 days', () => {
  const days = largeCashDays([
    receipt(1, 'a', '2026-11-02', 10_000), receipt(2, 'b', '2026-11-03', 6_000), receipt(3, 'b', '2026-11-03', 4_500),
    receipt(4, 'c', '2026-11-04', 9_999.99), receipt(5, 'b', '2026-11-04', 4_000), receipt(6, 'b', '2026-11-05', 7_000),
  ], '2026-11-18');
  assert.deepEqual(days.map((d) => [d.contactId, d.date, d.amountPaise, d.single]), [['b', '2026-11-03', 10_500_00, false], ['a', '2026-11-02', 10_000_00, true]]);
  assert.equal(days[1].dueBy, '2026-11-17');
  assert.equal(days[1].overdue, true, 'due 17 November, and it is the 18th');
  assert.equal(days[0].overdue, false, 'due 18 November: still in time today');
});

test('FINTRAC: cash kept just under the threshold, again and again, is pointed out', () => {
  const hints = structuringHints([
    receipt(1, 'x', '2026-10-01', 9_500), receipt(2, 'x', '2026-10-04', 9_800), receipt(3, 'x', '2026-10-06', 9_100),
    receipt(4, 'y', '2026-10-01', 9_500), receipt(5, 'y', '2026-10-20', 9_500),
    receipt(6, 'z', '2026-10-02', 9_000), receipt(7, 'z', '2026-10-02', 2_000),
  ]);
  assert.equal(hints.length, 1, 'y is three weeks apart; z reaches $10,000 in the day and is reportable instead');
  assert.deepEqual([hints[0].contactId, hints[0].count, hints[0].from, hints[0].to], ['x', 3, '2026-10-01', '2026-10-06']);
});

// ── The audit trail review ───────────────────────────────────────────────────

let rid = 0;
const row = (user: number, name: string, at: string, action: string, targetType: string | null, targetId: string | null, detail: string | null = null, ip: string | null = null): AuditRow =>
  ({ id: ++rid, at: new Date(at), action, targetType, targetId, targetLabel: null, userId: user, user: name, detail, ip });

test('audit review: night work, mass voids, made-then-undone, self-approval, privileged changes and failed sign-ins', () => {
  const tz = 'America/Toronto';
  // 03:00 UTC on a Tuesday is 22:00 the Monday before in Toronto (EST, UTC-5).
  assert.deepEqual(localTime(new Date('2026-12-01T03:00:00Z'), tz), { day: '2026-11-30', hour: 22, weekend: false });
  const rows: AuditRow[] = [
    // Priya: three invoices voided at night, one made and voided within the hour.
    row(2, 'Priya', '2026-11-11T04:10:00Z', 'create', 'invoice', '501'),
    row(2, 'Priya', '2026-11-11T04:20:00Z', 'void', 'invoice', '501'),
    row(2, 'Priya', '2026-11-11T04:25:00Z', 'create', 'invoice', '502'),
    row(2, 'Priya', '2026-11-11T04:30:00Z', 'void', 'invoice', '502'),
    row(2, 'Priya', '2026-11-11T04:35:00Z', 'create', 'invoice', '503'),
    row(2, 'Priya', '2026-11-11T04:40:00Z', 'delete', 'invoice', '503'),
    row(2, 'Priya', '2026-11-11T04:45:00Z', 'void', 'payment', '77'),
    row(2, 'Priya', '2026-11-11T04:50:00Z', 'void', 'payment', '78'),
    // Dev: approves his own bill; changes a user's role.
    row(3, 'Dev', '2026-11-12T15:00:00Z', 'create', 'bill', '900'),
    row(3, 'Dev', '2026-11-12T15:05:00Z', 'approve', 'bill', '900'),
    row(3, 'Dev', '2026-11-12T15:10:00Z', 'update', 'user', '44', 'Role changed to admin'),
    // Someone guessing Sam's password.
    ...Array.from({ length: 6 }, (_, i) => row(4, 'Sam', `2026-11-13T14:0${i}:00Z`, 'login', 'session', '4', `Failed sign-in (attempt ${i + 1})`)),
    // Ordinary daytime work.
    row(5, 'Lee', '2026-11-12T15:00:00Z', 'create', 'invoice', '600'),
  ];
  const f = detect(rows, tz);
  const kinds = f.map((x) => `${x.kind}:${x.user}:${x.severity}`);
  assert.ok(kinds.includes('off_hours:Priya:high'), kinds.join(', '));
  assert.ok(kinds.includes('undo_heavy:Priya:high'));
  assert.ok(kinds.includes('create_undo:Priya:medium'));
  assert.ok(kinds.includes('self_approval:Dev:medium'));
  assert.ok(kinds.includes('privileged:Dev:low'));
  assert.ok(kinds.includes('failed_signins:Sam:high'));
  assert.ok(!kinds.some((k) => k.includes(':Lee:')), 'daytime work raises nothing');
  assert.equal(f[0].severity, 'high', 'most serious first');
});

test('audit review: the AI is sent no names, and the names come back in its answer', () => {
  const findings = detect(Array.from({ length: 13 }, (_, i) => [
    row(100 + i, `Person ${i}`, '2026-11-14T15:00:00Z', 'create', 'bill', `b${i}`),
    row(100 + i, `Person ${i}`, '2026-11-14T15:05:00Z', 'approve', 'bill', `b${i}`),
  ]).flat(), 'America/Toronto');
  const { text, names } = pseudonymize(findings);
  assert.equal(findings.length, 13);
  assert.ok(!/Person \d/.test(text), 'no names in what is sent');
  assert.ok(text.includes('User 13'));
  assert.equal(restoreNames('User 1 and User 12 and User 13.', names), 'Person 0 and Person 11 and Person 12.');
});

// ── OIDC ─────────────────────────────────────────────────────────────────────

interface Idp { url: string; close: () => Promise<void>; token: (claims: Record<string, unknown>, opts?: { alg?: string; key?: KeyObject; kid?: string }) => string; codes: Map<string, Record<string, unknown>> }

/** A provider on this machine: discovery, keys, and a token endpoint answering the codes it is told. */
async function mockIdp(): Promise<Idp> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
  const codes = new Map<string, Record<string, unknown>>();
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const token = (claims: Record<string, unknown>, opts: { alg?: string; key?: KeyObject; kid?: string } = {}) => {
    const head = b64({ alg: opts.alg ?? 'RS256', kid: opts.kid ?? 'k1', typ: 'JWT' });
    const body = b64(claims);
    const sig = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), opts.key ?? privateKey).toString('base64url');
    return `${head}.${body}.${sig}`;
  };
  let base = '';
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', base);
    const json = (o: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/.well-known/openid-configuration') return json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, jwks_uri: `${base}/jwks`, token_endpoint_auth_methods_supported: ['client_secret_basic'] });
    if (u.pathname === '/jwks') return json({ keys: [jwk] });
    if (u.pathname === '/token' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const form = new URLSearchParams(raw);
        const auth = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString();
        if (auth !== 'test-client:test-secret') return json({ error: 'invalid_client' }, 401);
        const claims = codes.get(form.get('code') ?? '');
        if (!claims || !form.get('code_verifier')) return json({ error: 'invalid_grant' }, 400);
        codes.delete(form.get('code')!);
        json({ id_token: token(claims), token_type: 'Bearer' });
      });
      return;
    }
    json({ error: 'not_found' }, 404);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url: base, token, codes, close: () => new Promise((r) => server.close(() => r())) };
}

test('OIDC: an ID token is accepted only when signed by the provider, for us, in date, with our nonce', async () => {
  const idp = await mockIdp();
  try {
    const now = Math.floor(Date.now() / 1000);
    const good = { iss: idp.url, aud: 'test-client', sub: 'u1', exp: now + 300, iat: now, nonce: 'n1', email: 'Ann@Example.ca', email_verified: true };
    const expect = { issuer: idp.url, clientId: 'test-client', nonce: 'n1', jwksUri: `${idp.url}/jwks` };
    const claims = await verifyIdToken(idp.token(good), expect);
    assert.equal(tokenEmail(claims), 'ann@example.ca');
    await assert.rejects(verifyIdToken(idp.token({ ...good, nonce: 'other' }), expect), /does not answer this sign-in/);
    await assert.rejects(verifyIdToken(idp.token({ ...good, aud: 'someone-else' }), expect), /another application/);
    await assert.rejects(verifyIdToken(idp.token({ ...good, exp: now - 600 }), expect), /expired/);
    await assert.rejects(verifyIdToken(idp.token({ ...good, iss: 'https://evil.example' }), expect), /another issuer/);
    const forged = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    await assert.rejects(verifyIdToken(idp.token(good, { key: forged }), expect), /signature does not check out/);
    await assert.rejects(verifyIdToken(idp.token(good, { alg: 'none' }), expect), /only RS256/);
    const t = idp.token(good).split('.');
    await assert.rejects(verifyIdToken(`${t[0]}.${Buffer.from(JSON.stringify({ ...good, email: 'boss@example.ca' })).toString('base64url')}.${t[2]}`, expect), /signature/);
    assert.throws(() => tokenEmail({ ...claims, email_verified: false }), /not verified/);
    assert.equal(issuerProblem('http://login.example.com'), 'The issuer must be an https address (http only for a provider on this machine, for testing).');
    assert.equal(issuerProblem('http://127.0.0.1:9999'), null);
  } finally { await idp.close(); }
});

// ── In a Canadian company ────────────────────────────────────────────────────

interface Fx { trx: Trx; orgId: number; on: number; acc: Record<string, number>; admin: number; adminEmail: string; bank: number; cash: number }

async function company(fn: (f: Fx) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const stamp = Date.now();
      const adminEmail = `s6-admin-${stamp}@s6test-${stamp}.ca`;
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'Stage Six Ltd.', email: `s6-${stamp}@example.ca`, country: 'CA', gstRegistrationType: 'regular', provincialRegistrations: { BC: 'PST-1234-5678' }, filingFrequency: 'quarterly' },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: `${String(stamp).slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Admin', email: adminEmail, password: 'Stage@2026Six' },
      });
      const bank = await createBankAccount(trx, created.orgId, null, { kind: 'bank', name: 'RBC Chequing' });
      const cash = await createBankAccount(trx, created.orgId, null, { kind: 'cash', name: 'Till' });
      await fn({ trx, orgId: created.orgId, on: Object.values(created.branches)[0], acc: (await accountIds(trx, created.orgId)) as Record<string, number>, admin: Object.values(created.users)[0], adminEmail, bank: bank.id, cash: cash.id });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const contact = (f: Fx, kind: 'customer' | 'vendor', name: string, state: string, extra: Record<string, unknown> = {}) =>
  f.trx.insertInto('contacts').values({ org_id: f.orgId, kind, display_name: name, state_code: state, gst_treatment: 'registered', currency: 'CAD', ...extra }).executeTakeFirstOrThrow().then((r) => Number(r.insertId));

test('PIPEDA: six years from a calendar year end, one extension of 30 days, and breaches kept 24 months', async () => {
  assert.equal(fiscalYearEnd('2026-05-10', 1), '2026-12-31');
  assert.equal(fiscalYearEnd('2026-05-10', 4), '2027-03-31');
  assert.equal(fiscalYearEnd('2026-02-10', 4), '2026-03-31');
  assert.equal(fiscalYearEnd('2026-08-10', 7), '2027-06-30');
  await company(async (f) => {
    const s = await getPrivacySettings(f.trx, f.orgId);
    assert.equal(s.retentionYears, 6);
    await assert.rejects(setPrivacySettings(f.trx, f.orgId, f.admin, { responseDays: 45 }), /PIPEDA gives 30 days/);
    const customer = await contact(f, 'customer', 'Toronto Garage', 'ON');
    await f.trx.insertInto('items').values({ org_id: f.orgId, kind: 'goods', name: 'Pads', uqc: 'NOS', sale_price: '100', purchase_price: '60', gst_rate_pct: 0, tax_pref: 'taxable', sale_account_id: f.acc[CODE.SALES], purchase_account_id: f.acc[CODE.PURCHASES] }).execute();
    await createInvoice(f.trx, f.orgId, null, { branchId: f.on, customerId: customer, date: '2026-05-10', dueDate: '2026-05-10', status: 'approved', lines: [{ description: 'Pads', qty: 1, ratePaise: 100_00 }] });
    assert.equal(await retainedUntil(f.trx, f.orgId, customer), '2032-12-31', 'six years after the end of 2026');

    const r = await logRequest(f.trx, f.orgId, f.admin, { subjectType: 'contact', subjectId: customer, subjectName: '', kind: 'access', receivedOn: '2026-11-20' });
    assert.equal(r.dueOn, '2026-12-20');
    const ext = await extendRequest(f.trx, f.orgId, r.id, { days: 30, reason: 'Records are archived offsite' }, '2026-12-01');
    assert.equal(ext.extendedTo, '2027-01-19');
    await assert.rejects(extendRequest(f.trx, f.orgId, r.id, { days: 10, reason: 'Again' }, '2026-12-01'), /one extension/);
    const late = await logRequest(f.trx, f.orgId, f.admin, { subjectType: 'other', subjectName: 'Jo', kind: 'access', receivedOn: '2026-10-01' });
    await assert.rejects(extendRequest(f.trx, f.orgId, late.id, { days: 30, reason: 'Late' }, '2026-12-01'), /before the first 30 days are up/);
    await assert.rejects(extendRequest(f.trx, f.orgId, r.id, { days: 31, reason: 'x' }), /1 to 30/);

    const b = await logBreach(f.trx, f.orgId, f.admin, { discoveredAt: '2026-11-25T14:00:00Z', description: 'Laptop stolen from a car', dataAffected: 'Customer names and phone numbers', peopleAffected: 40, measures: 'Disk encrypted; passwords reset' });
    await assert.rejects(markBreach(f.trx, f.orgId, b, 'board_informed'), /Privacy Commissioner/);
    await assessBreach(f.trx, f.orgId, b, { realRisk: true, assessment: 'Phone numbers with names: low sensitivity, but the disk key was on a sticky note' });
    await assert.rejects(deleteBreach(f.trx, f.orgId, b), /24 months/);
    await markBreach(f.trx, f.orgId, b, 'commissioner_reported');
    await assert.rejects(markBreach(f.trx, f.orgId, b, 'orgs_notified'), /Say which organizations/);
    await markBreach(f.trx, f.orgId, b, 'orgs_notified', { orgs: 'Toronto Police' });
    await assert.rejects(assessBreach(f.trx, f.orgId, b, { realRisk: false, assessment: 'changed mind' }), /stays as reported/);
    const [listed] = await listBreaches(f.trx, f.orgId);
    assert.equal(listed.keepUntil, '2028-11-25');
    assert.equal(listed.orgsNotified, 'Toronto Police');
    const report = await commissionerReport(f.trx, f.orgId, b);
    for (const k of ['(a) What happened: Laptop stolen', '(c) Personal information involved: Customer names', '(d) People affected: 40', '(e) Steps taken to reduce the risk of harm: Disk encrypted', '(g) Contact for questions', 'a real risk of significant harm']) {
      assert.ok(report.text.includes(k), k);
    }
  });
});

test('FINTRAC: the register from cash payments received, and a report kept five years', async () => {
  await company(async (f) => {
    const payer = await contact(f, 'customer', 'Cash Buyer Ltd', 'ON');
    const other = await contact(f, 'customer', 'Card Buyer Ltd', 'ON');
    const pay = (contactId: number, date: string, dollars: number, bankAccountId: number, mode: 'cash' | 'neft' = 'cash') =>
      receivePayment(f.trx, f.orgId, null, { branchId: f.on, contactId, date, mode, amountPaise: dollars * 100, bankAccountId });
    await pay(payer, '2026-11-03', 6_000, f.cash);
    await pay(payer, '2026-11-03', 4_000, f.bank, 'cash');
    await pay(other, '2026-11-03', 25_000, f.bank, 'neft');
    const reg = await largeCashRegister(f.trx, f.orgId, { from: '2026-11-01', to: '2026-11-30', today: '2026-11-10' });
    assert.equal(reg.rows.length, 1, 'a transfer is not cash');
    assert.equal(reg.rows[0].amountPaise, 10_000_00);
    assert.equal(reg.rows[0].dueBy, '2026-11-18');
    await assert.rejects(recordReport(f.trx, f.orgId, f.admin, { contactId: other, date: '2026-11-03', reportedOn: '2026-11-05', reference: 'X1' }), /nothing to report/);
    const r = await recordReport(f.trx, f.orgId, f.admin, { contactId: payer, date: '2026-11-03', reportedOn: '2026-11-20', reference: 'LCTR-0001' });
    assert.equal(r.late, true, 'made after the 15 days');
    const after = await largeCashRegister(f.trx, f.orgId, { from: '2026-11-01', to: '2026-11-30', today: '2026-11-25' });
    assert.equal(after.rows[0].report?.reference, 'LCTR-0001');
    assert.equal(after.rows[0].report?.keepUntil, '2031-11-20');
    assert.equal(after.rows[0].overdue, false);
    await f.trx.updateTable('fintrac_reports').set({ created_at: new Date(Date.now() - 3 * 86_400_000) }).where('id', '=', r.id).execute();
    await assert.rejects(deleteReport(f.trx, f.orgId, r.id), /kept at least 5 years/);
  });
});

test('marketplace: an invoice charges only what the marketplace does not collect, and the returns show it apart', async () => {
  await company(async (f) => {
    const item = Number((await f.trx.insertInto('items').values({ org_id: f.orgId, kind: 'goods', name: 'Pads', uqc: 'NOS', sale_price: '100', purchase_price: '60', gst_rate_pct: 0, tax_pref: 'taxable', sale_account_id: f.acc[CODE.SALES], purchase_account_id: f.acc[CODE.PURCHASES] }).executeTakeFirstOrThrow()).insertId);
    const plain = await contact(f, 'customer', 'Burnaby Auto', 'BC');
    const provincial = await contact(f, 'customer', 'Marketplace PST', 'BC', { ca_marketplace_collects: 'provincial' });
    const all = await contact(f, 'customer', 'Marketplace All', 'BC', { ca_marketplace_collects: 'all' });
    const ontario = await contact(f, 'customer', 'Marketplace ON', 'ON', { ca_marketplace_collects: 'provincial' });
    const inv = (customerId: number, lines: { itemId: number; qty: number; gstRatePct?: number }[]) =>
      createInvoice(f.trx, f.orgId, null, { branchId: f.on, customerId, date: '2026-11-10', dueDate: '2026-11-10', status: 'approved', lines });
    const read = (id: number) => f.trx.selectFrom('invoices').select(['cgst', 'sgst', 'igst', 'total', 'marketplace_collects', 'marketplace_tax']).where('id', '=', id).executeTakeFirstOrThrow();

    const a = await read((await inv(plain, [{ itemId: item, qty: 1 }])).id);
    assert.deepEqual([cents(a.cgst), cents(a.sgst), a.marketplace_collects, cents(a.marketplace_tax)], [5_00, 7_00, null, 0]);
    const b = await read((await inv(provincial, [{ itemId: item, qty: 1 }])).id);
    assert.deepEqual([cents(b.cgst), cents(b.sgst), cents(b.total), b.marketplace_collects, cents(b.marketplace_tax)], [5_00, 0, 105_00, 'provincial', 7_00]);
    const c = await read((await inv(all, [{ itemId: item, qty: 2 }])).id);
    assert.deepEqual([cents(c.cgst), cents(c.sgst), cents(c.total), c.marketplace_collects, cents(c.marketplace_tax)], [0, 0, 200_00, 'all', 24_00]);
    const d = await read((await inv(ontario, [{ itemId: item, qty: 1 }])).id);
    assert.deepEqual([cents(d.igst), cents(d.marketplace_tax)], [13_00, 0], 'the HST is the seller\'s, whoever collects the PST');
    await assert.rejects(inv(provincial, [{ itemId: item, qty: 1, gstRatePct: 12 }]), /charged at most 5%/);

    const ret = await gstHstReturn(f.trx, f.orgId, { from: '2026-10-01', to: '2026-12-31' });
    assert.equal(ret.marketplace.invoices, 3);
    assert.equal(ret.marketplace.collectedByMarketplace, 31_00);
    assert.deepEqual(ret.marketplace.byKind.map((k) => [k.kind, k.invoices, k.sales]), [['provincial', 2, 200_00], ['all', 1, 200_00]]);
    const bc = (await pstReturns(f.trx, f.orgId, { from: '2026-10-01', to: '2026-12-31' })).find((p) => p.province === 'BC')!;
    assert.equal(bc.collected, 7_00, 'only the plain sale\'s PST is the seller\'s');
    assert.equal(bc.marketplaceSales, 300_00);
    assert.equal(bc.marketplaceTax, 7_00 + 14_00, 'the provincial part of what the marketplaces collect');
  });
});

test('SSO: a sign-in started, answered by the provider, and the user found; the state is used once; passwords refused but to admins', async () => {
  const idp = await mockIdp();
  try {
    await company(async (f) => {
      const domain = f.adminEmail.split('@')[1];
      await assert.rejects(saveSsoConfig(f.trx, f.orgId, f.admin, { issuer: 'http://login.example.com', clientId: 'c', domains: [domain], enabled: true, enforce: false }), /https/);
      await saveSsoConfig(f.trx, f.orgId, f.admin, { issuer: idp.url, clientId: 'test-client', clientSecret: 'test-secret', domains: [domain], enabled: true, enforce: true });
      const staff = Number((await f.trx.insertInto('users').values({ org_id: f.orgId, name: 'Staff', email: `staff@${domain}`, role: 'staff' }).executeTakeFirstOrThrow()).insertId);
      assert.equal(await passwordRefused(f.trx, f.orgId, 'staff'), true);
      assert.equal(await passwordRefused(f.trx, f.orgId, 'admin'), false, 'an admin keeps a way in');

      const signIn = async (email: string) => {
        const { url } = await startSignIn(f.trx, { email, redirectUri: 'http://localhost:5101/api/auth/sso/callback' });
        const q = new URL(url).searchParams;
        assert.equal(q.get('code_challenge_method'), 'S256');
        assert.equal(q.get('client_id'), 'test-client');
        const code = `code-${Math.random()}`;
        const now = Math.floor(Date.now() / 1000);
        idp.codes.set(code, { iss: idp.url, aud: 'test-client', sub: email, exp: now + 300, iat: now, nonce: q.get('nonce'), email, email_verified: true });
        return { code, state: q.get('state')! };
      };
      const first = await signIn(`staff@${domain}`);
      const done = await finishSignIn(f.trx, first);
      assert.equal(done.user.id, staff);
      await assert.rejects(finishSignIn(f.trx, first), /already been used/);
      const stranger = await signIn(`nobody@${domain}`);
      await assert.rejects(finishSignIn(f.trx, stranger), /not a user of this company/);
      await assert.rejects(startSignIn(f.trx, { email: 'someone@no-sso-here.example', redirectUri: 'x' }), /not set up for no-sso-here.example/);
    });
  } finally { await idp.close(); }
});

test.after(async () => {
  await db.destroy();
});
