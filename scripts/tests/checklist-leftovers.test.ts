// The Canada checklist's leftovers (2026-12-07, migrations 161–169): the
// company's clock and the weekend journal rule; Canadian payroll and
// remittances in the cash forecast; renewal and maintenance notices and the
// month-end work; equal-monthly revenue; the CRM's approved stage and won
// deals as invoices; FINTRAC KYC and suspicious transactions; purchase
// requisitions; mileage claims; contact details sealed at rest; not-for-profit
// funds and donation receipts; marketplace settlements; statements by branch;
// the OpenAPI document.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/checklist-leftovers.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { postEntry } from '../../lib/server/ledger/posting';
import { createInvoice } from '../../lib/server/services/sales';
import { createBankAccount } from '../../lib/server/services/banking';
import { ApiError } from '../../lib/server/http';
import { defaultTimezone, isValidTimezone, localParts, weekdayOf } from '../../lib/server/services/company-time';
import { anomalies } from '../../lib/server/analytics/risk';
import { cashForecast } from '../../lib/server/reports/cash-forecast';
import { createCaEmployee, postCaRun, prepareCaRun } from '../../lib/server/payroll/canada-payroll';
import { activateContract, noticeContracts, renewContract, saveContract } from '../../lib/server/services/contracts';
import { addAsset, ensureAssetClasses, listAssetClasses } from '../../lib/server/services/fixed-assets';
import { noticeMaintenance, recordReading, savePlan } from '../../lib/server/services/asset-maintenance';
import { setPolicies } from '../../lib/server/services/org-settings';
import { runDailyWork } from '../../lib/server/services/scheduler';
import { revenueLinesBy, revenueLinesMonthly } from '../../lib/revenue/schedule';
import { createRevenueSchedule, revenueSchedules } from '../../lib/server/services/revenue-recognition';
import { moveDeal, pipeline, saveDeal, winDeal } from '../../lib/server/services/crm';
import { decideSuspicious, listKyc, listSuspicious, logSuspicious, payersWithoutKyc, recordKyc } from '../../lib/server/services/fintrac';
import { convertRequisition, deleteRequisition, listRequisitions, requisitionDetail, reviewRequisition, saveRequisition, submitRequisition } from '../../lib/server/services/purchase-requisitions';
import { assertPurchaseOrderIssuable, convertPoToBill, createPurchaseOrder, openPurchaseOrder } from '../../lib/server/services/purchase-documents';
import { approve, pendingApprovals, saveRule } from '../../lib/server/services/approvals';
import { updatePurchaseOrder } from '../../lib/server/services/purchase-changes';
import { craKmRateCents, craMileage } from '../../lib/payroll/canada-mileage';
import { employeeForUser, listClaims, ownClaim, reviewClaim, saveClaim, withdrawOwnClaim } from '../../lib/server/payroll/claims';
import { eraseContact, getPrivacySettings, setPrivacySettings } from '../../lib/server/services/privacy';
import { portalsFor } from '../../lib/server/services/portal-login';
import { emailHash, sealsContacts } from '../../lib/server/crypto/contact-fields';
import { applySectorTemplate, cancelReceipt, eligibleAmount, fundStatement, issueReceipt, listFunds, listReceipts, replaceReceipt } from '../../lib/server/services/npo';
import { setTags } from '../../lib/server/services/reporting-tags';
import { parseSettlement } from '../../lib/marketplace/settlement';
import { bookSettlement, previewSettlement } from '../../lib/server/services/marketplace-settlements';
import { statementsByBranch } from '../../lib/server/reports/by-branch';
import { profitAndLoss } from '../../lib/server/reports/statements';
import { openApiDocument } from '../../lib/server/openapi';

test.after(() => db.destroy());

interface Fx { trx: Trx; orgId: number; branch: number; acc: Record<string, number>; bank: number; bankLedger: number; customer: number; vendor: number; admin: number; maker: number; checker: number }

async function company(fn: (f: Fx) => Promise<void>, opts: { timezone?: string } = {}) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'Leftovers Ltd.', email: `lo-${Date.now()}@example.ca`, country: 'CA', gstRegistrationType: 'regular', provincialRegistrations: {}, filingFrequency: 'quarterly' },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: `${String(Date.now()).slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Admin', email: `lo-admin-${Date.now()}@example.ca`, password: 'Left@2026Overs' },
      });
      const orgId = created.orgId;
      if (opts.timezone) await trx.updateTable('organizations').set({ timezone: opts.timezone }).where('id', '=', orgId).execute();
      const branch = Object.values(created.branches)[0];
      const user = async (name: string, role: 'admin' | 'accountant' | 'staff') =>
        Number((await trx.insertInto('users').values({ org_id: orgId, name, email: `${name}-${orgId}@example.test`, role }).executeTakeFirstOrThrow()).insertId);
      const contact = async (kind: 'customer' | 'vendor', name: string) => Number((await trx.insertInto('contacts').values({
        org_id: orgId, kind, display_name: name, state_code: 'ON', gst_treatment: 'registered', currency: 'CAD', email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.ca`,
      }).executeTakeFirstOrThrow()).insertId);
      const bank = await createBankAccount(trx, orgId, null, { kind: 'bank', name: 'RBC Chequing' });
      await fn({
        trx, orgId, branch, acc: (await accountIds(trx, orgId)) as Record<string, number>, bank: bank.id, bankLedger: bank.ledgerAccountId,
        customer: await contact('customer', 'Northern Fleet'), vendor: await contact('vendor', 'Bay Street Supplies'),
        admin: Object.values(created.users)[0], maker: await user('maker', 'staff'), checker: await user('checker', 'accountant'),
      });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const invoice = (f: Fx, date: string, dollars: number, extra: Partial<Parameters<typeof createInvoice>[3]> = {}) => createInvoice(f.trx, f.orgId, f.admin, {
  branchId: f.branch, customerId: f.customer, date, dueDate: date, status: 'approved', lines: [{ description: 'Service plan', qty: 1, ratePaise: dollars * 100, gstRatePct: 13 }], ...extra,
});

// ── The company's clock ──────────────────────────────────────────────────────

test('the company clock: a default by province, and an instant read in the zone', () => {
  assert.equal(defaultTimezone('CA', 'BC'), 'America/Vancouver');
  assert.equal(defaultTimezone('CA', 'QC'), 'America/Toronto');
  assert.equal(defaultTimezone('CA', null), 'America/Toronto');
  assert.equal(defaultTimezone('IN', '33'), 'Asia/Kolkata');
  assert.ok(isValidTimezone('America/St_Johns') && !isValidTimezone('Mars/Olympus'));
  // 2026-12-06 03:30 UTC is Saturday 22:30 in Toronto (EST), Sunday 09:00 in Kolkata.
  const at = new Date('2026-12-06T03:30:00Z');
  assert.deepEqual(localParts(at, 'America/Toronto'), { date: '2026-12-05', hour: 22, minute: 30, weekday: 6 });
  assert.deepEqual(localParts(at, 'Asia/Kolkata'), { date: '2026-12-06', hour: 9, minute: 0, weekday: 0 });
  assert.equal(weekdayOf('2026-11-28'), 6, 'a Saturday');
});

test('a large manual journal dated on a weekend is an anomaly; a small weekday one is not', async () => {
  await company(async (f) => {
    const post = (date: string, dollars: number, memo: string) => postEntry(f.trx, { orgId: f.orgId, branchId: f.branch, date, memo, sourceType: 'manual', lines: [
      { accountId: f.acc[CODE.OFFICE], debit: dollars * 100 }, { accountId: f.acc[CODE.AP], credit: dollars * 100 },
    ] });
    await post('2026-11-28', 12_000, 'Saturday adjustment');
    await post('2026-11-25', 12_000, 'Wednesday adjustment');
    await post('2026-11-29', 200, 'Sunday stamps');
    const found = await anomalies(f.trx, f.orgId, '2026-11-01', '2026-11-30');
    const weekend = found.filter((a) => a.kind === 'weekend_journal');
    assert.equal(weekend.length, 1, JSON.stringify(found.map((a) => [a.kind, a.title])));
    assert.match(weekend[0].title, /Saturday adjustment/);
    assert.match(weekend[0].title, /Saturday/);
    assert.equal(weekend[0].severity, 'medium');
  }, { timezone: 'America/Toronto' });
});

// ── Cash forecast: Canadian payroll and remittances ─────────────────────────

test('the forecast carries the next pay runs at the last run’s net pay and the remittances on the 15th', async () => {
  await company(async (f) => {
    await createCaEmployee(f.trx, f.orgId, { branchId: f.branch, code: 'E1', name: 'Ann', dateOfJoining: '2026-01-01', sin: '046454286', payFrequency: 'biweekly', payType: 'salary', annualSalaryPaise: 52_000_00 });
    const { runId } = await prepareCaRun(f.trx, f.orgId, null, { frequency: 'biweekly', payDate: '2026-11-20', periodStart: '2026-11-01', periodEnd: '2026-11-14' });
    await postCaRun(f.trx, f.orgId, null, runId);
    const fc = await cashForecast(f.trx, f.orgId, { today: '2026-11-25', weeks: 8 });
    const items = fc.weeks.flatMap((w) => w.items);
    const pay = items.filter((i) => i.kind === 'payroll');
    assert.ok(pay.some((i) => i.date === '2026-11-25' && /not yet paid/.test(i.label)), 'the posted run is owed now');
    assert.ok(pay.some((i) => i.date === '2026-12-04') && pay.some((i) => i.date === '2026-12-18'), `every two weeks: ${pay.map((i) => i.date).join(', ')}`);
    const net = pay.find((i) => i.date === '2026-12-04')!.amountPaise;
    assert.ok(net < 0 && net > -2_000_00, `net pay, not gross: ${net}`);
    const rem = items.filter((i) => i.kind === 'remittance');
    assert.ok(rem.some((i) => i.date === '2026-12-15' && /CRA .* 2026-11/.test(i.label)), `November's remittance due 15 December: ${rem.map((i) => `${i.date} ${i.label}`).join(' | ')}`);
    assert.ok(rem.some((i) => i.date === '2027-01-15' && /2026-12/.test(i.label)), 'and December estimated at the same figure');
  });
});

// ── Notices and the month-end work ───────────────────────────────────────────

test('a contract entering its notice period is notified once, and again after a renewal', async () => {
  await company(async (f) => {
    const c = await saveContract(f.trx, f.orgId, f.admin, { title: 'Fleet service', kind: 'customer', partyId: f.customer, startDate: '2026-01-01', endDate: '2026-12-31', noticeDays: 60, ownerUserId: f.checker });
    await activateContract(f.trx, f.orgId, f.admin, c.id);
    assert.equal(await noticeContracts(f.trx, f.orgId, '2026-10-15'), 0, 'not yet in the notice period');
    assert.equal(await noticeContracts(f.trx, f.orgId, '2026-11-15'), 1, 'told once');
    assert.equal(await noticeContracts(f.trx, f.orgId, '2026-11-16'), 0, 'not again');
    const n = await f.trx.selectFrom('notifications').select(['user_id', 'kind', 'title']).where('org_id', '=', f.orgId).where('kind', '=', 'contract_notice').execute();
    assert.equal(n.length, 1); assert.equal(n[0].user_id, f.checker); assert.match(n[0].title, /ends 2026-12-31/);
    await renewContract(f.trx, f.orgId, f.admin, c.id, '2027-12-31');
    assert.equal(await noticeContracts(f.trx, f.orgId, '2027-11-15'), 1, 'the new end date is notified afresh');
  });
});

test('a maintenance task due soon, then due, is notified once each', async () => {
  await company(async (f) => {
    await ensureAssetClasses(f.trx, f.orgId);
    const cls = (await listAssetClasses(f.trx, f.orgId))[0];
    const van = await addAsset(f.trx, f.orgId, f.admin, { branchId: f.branch, classId: Number(cls.id), name: 'Delivery van', acquiredOn: '2026-01-15', putToUseOn: '2026-01-15', costPaise: 40_000_00, source: { kind: 'paid', fromAccountId: f.bankLedger } });
    await savePlan(f.trx, f.orgId, { assetId: van.id, task: 'Oil change', intervalValue: 10_000, intervalUnit: 'km', lastReading: 0 });
    await recordReading(f.trx, f.orgId, null, van.id, '2026-11-20', 9_600);
    assert.equal(await noticeMaintenance(f.trx, f.orgId, '2026-11-21'), 1, 'due soon');
    assert.equal(await noticeMaintenance(f.trx, f.orgId, '2026-11-22'), 0);
    await recordReading(f.trx, f.orgId, null, van.id, '2026-11-25', 10_050);
    assert.equal(await noticeMaintenance(f.trx, f.orgId, '2026-11-26'), 1, 'now due');
    const n = await f.trx.selectFrom('notifications').select('title').where('org_id', '=', f.orgId).where('kind', '=', 'maintenance_due').orderBy('id').execute();
    assert.deepEqual([...new Set(n.map((x) => x.title))], ['Delivery van: Oil change is due soon', 'Delivery van: Oil change is due']);
    assert.equal(n.length, 4, 'each of the two people who keep the assets, twice');
  });
});

test('revenue in equal monthly amounts, and the month-end switch recognizes what is due', () => company(async (f) => {
  const m = revenueLinesMonthly(1_200_00, '2026-01-15', '2026-12-14');
  assert.equal(m.length, 12);
  assert.ok(m.every((l) => l.amountCents === 100_00), m.map((l) => l.amountCents).join(','));
  const odd = revenueLinesMonthly(1_000_00, '2026-03-01', '2026-05-31');
  assert.deepEqual(odd.map((l) => l.amountCents), [333_33, 333_33, 333_34]);
  assert.equal(revenueLinesBy('days', 1_000_00, '2026-03-01', '2026-05-31').reduce((t, l) => t + l.amountCents, 0), 1_000_00);
  const inv = await invoice(f, '2026-09-01', 300);
  const line = await f.trx.selectFrom('invoice_lines').select('id').where('invoice_id', '=', inv.id).executeTakeFirstOrThrow();
  const s = await createRevenueSchedule(f.trx, f.orgId, f.admin, { invoiceLineId: line.id, startDate: '2026-09-01', endDate: '2026-11-30', method: 'months' });
  assert.equal(s.months, 3);
  await setPolicies(f.trx, f.orgId, null, { monthEnd: { recognizeRevenue: true, runLeases: false } });
  const r = await runDailyWork(f.trx, '2026-12-01', { trx: f.trx, orgId: f.orgId, again: true });
  assert.equal(r.revenue, 3, JSON.stringify(r));
  const after = await revenueSchedules(f.trx, f.orgId, '2026-12-01');
  assert.equal(after.schedules[0].method, 'months');
  assert.equal(after.schedules[0].posted, 3);
  assert.equal(after.schedules[0].recognizedPaise, 300_00);
  const again = await runDailyWork(f.trx, '2026-12-01', { trx: f.trx, orgId: f.orgId });
  assert.equal(again.revenue, 0, 'the day already ran');
}));

// ── CRM ──────────────────────────────────────────────────────────────────────

test('a deal moves to approved and is won as a draft invoice', () => company(async (f) => {
  const id = await saveDeal(f.trx, f.orgId, f.admin, { title: 'Fleet rotors', contactId: f.customer, amountPaise: 4_500_00, stage: 'negotiation' });
  await moveDeal(f.trx, f.orgId, id, 'approved');
  const won = await winDeal(f.trx, f.orgId, f.admin, id, f.branch, '2026-11-20', 'invoice');
  assert.equal(won.made, 'invoice'); assert.ok(won.invoiceId && won.number);
  const inv = await f.trx.selectFrom('invoices').select(['status', 'total', 'due_date']).where('id', '=', won.invoiceId!).executeTakeFirstOrThrow();
  assert.equal(inv.status, 'draft'); assert.equal(String(inv.due_date).slice(0, 10), '2026-12-20');
  const p = await pipeline(f.trx, f.orgId, '2026-11-21');
  const d = p.deals.find((x) => x.id === String(id))!;
  assert.equal(d.stage, 'won'); assert.equal(d.invoice?.number, won.number); assert.equal(d.estimate, null);
  assert.ok(p.stages.some((s) => s.value === 'approved' && s.probability === 90));
}));

// ── FINTRAC: KYC and suspicious transactions ─────────────────────────────────

test('an identity is verified against a document, and large-cash payers without one are pointed out', () => company(async (f) => {
  await assert.rejects(recordKyc(f.trx, f.orgId, f.admin, { contactId: f.customer, method: 'government_id', verifiedOn: '2026-11-20' }), /which identification document/);
  await assert.rejects(recordKyc(f.trx, f.orgId, f.admin, { contactId: f.customer, method: 'government_id', idType: 'passport', idNumber: 'AB123456', issuer: 'Canada', expiresOn: '2026-01-01', verifiedOn: '2026-11-20' }), /expired/);
  assert.deepEqual(payersWithoutKyc([{ contactId: String(f.customer), contact: 'Northern Fleet' }], []), [{ contactId: String(f.customer), contact: 'Northern Fleet' }]);
  const r = await recordKyc(f.trx, f.orgId, f.admin, { contactId: f.customer, method: 'government_id', idType: 'drivers_licence', idNumber: 'N1234-56789-01234', issuer: 'Ontario', expiresOn: '2029-05-01', verifiedOn: '2026-11-20', pep: true, relationship: 'Fleet parts' }, '2026-11-21');
  assert.equal(r.contact, 'Northern Fleet');
  const list = await listKyc(f.trx, f.orgId, '2026-11-21');
  assert.equal(list.length, 1); assert.equal(list[0].idLast4, '1234'); assert.equal(list[0].pep, true); assert.equal(list[0].expired, false);
  assert.deepEqual(payersWithoutKyc([{ contactId: String(f.customer), contact: 'Northern Fleet' }], list), []);
}));

test('a suspicious transaction is logged with its grounds and decided once', () => company(async (f) => {
  await assert.rejects(logSuspicious(f.trx, f.orgId, f.admin, { txnDate: '2026-11-24', description: 'Cash in two lots', grounds: 'odd' }), /grounds/);
  const { id } = await logSuspicious(f.trx, f.orgId, f.admin, { contactId: f.customer, txnDate: '2026-11-24', amountPaise: 11_000_00, description: 'Cash in two lots the same day', grounds: 'Two cash receipts of $6,000 and $5,000 an hour apart, said to be for parts never ordered.' });
  await assert.rejects(decideSuspicious(f.trx, f.orgId, f.admin, id, { status: 'not_reported', note: '' }), /why/);
  await decideSuspicious(f.trx, f.orgId, f.admin, id, { status: 'reported', reportedOn: '2026-11-25', reference: 'STR-77', note: null });
  await assert.rejects(decideSuspicious(f.trx, f.orgId, f.admin, id, { status: 'not_reported', note: 'changed my mind' }), /already been decided/);
  const [row] = await listSuspicious(f.trx, f.orgId);
  assert.equal(row.status, 'reported'); assert.equal(row.reference, 'STR-77'); assert.equal(row.keepUntil.slice(0, 4), String(new Date().getUTCFullYear() + 5));
}));

// ── Purchase requisitions ────────────────────────────────────────────────────

test('a requisition is asked, submitted, approved by someone else, and becomes a purchase order', () => company(async (f) => {
  const r = await saveRequisition(f.trx, f.orgId, f.maker, { branchId: f.branch, purpose: 'Racking for the new bay', neededBy: '2026-12-15', lines: [{ description: 'Pallet racking', qty: 2, estimatedRatePaise: 1_500_00 }, { description: 'Anchors', qty: 40, estimatedRatePaise: 2_50 }] });
  assert.match(r.number, /^PR\/2026\/0001$/);
  const detail = await requisitionDetail(f.trx, f.orgId, r.id);
  assert.equal(detail.estimatedPaise, 3_100_00); assert.equal(detail.lines.length, 2);
  await assert.rejects(reviewRequisition(f.trx, f.orgId, f.checker, r.id, { approve: true }), /only a submitted/);
  const s = await submitRequisition(f.trx, f.orgId, f.maker, r.id);
  assert.ok(s.told >= 1, 'an approver was told');
  await assert.rejects(reviewRequisition(f.trx, f.orgId, f.maker, r.id, { approve: true }), /does not approve their own/);
  await assert.rejects(reviewRequisition(f.trx, f.orgId, f.checker, r.id, { approve: false }), /why/);
  await reviewRequisition(f.trx, f.orgId, f.checker, r.id, { approve: true, note: 'Within budget' });
  await assert.rejects(convertRequisition(f.trx, f.orgId, f.checker, r.id, { date: '2026-11-21' }), /Choose the vendor/);
  const po = await convertRequisition(f.trx, f.orgId, f.checker, r.id, { vendorId: f.vendor, date: '2026-11-21' });
  assert.match(po.orderNumber, /^PO\//);
  const [row] = await listRequisitions(f.trx, f.orgId, { status: 'ordered' });
  assert.equal(row.order?.number, po.orderNumber);
  const lines = await f.trx.selectFrom('purchase_order_lines').select(['qty', 'rate']).where('purchase_order_id', '=', po.orderId).execute();
  assert.equal(lines.length, 2);
  await assert.rejects(deleteRequisition(f.trx, f.orgId, r.id), /Only a draft/);
  assert.equal((await listRequisitions(f.trx, f.orgId, { status: 'open' })).length, 0);
}));

// ── Purchase orders in the approval matrix ───────────────────────────────────

test('a purchase order over a rule is held for its approvers, issued at the last step, and an edit to its amount sends it back', () => company(async (f) => {
  await saveRule(f.trx, f.orgId, { documentType: 'purchase_order', thresholdPaise: 5_000_00, approverRole: 'accountant', steps: ['admin'], isActive: true });
  const po = (dollars: number) => createPurchaseOrder(f.trx, f.orgId, f.maker, { branchId: f.branch, vendorId: f.vendor, date: '2026-11-20', lines: [{ description: 'Racking', qty: 1, ratePaise: dollars * 100, gstRatePct: 13 }] });
  const small = await po(1_000);
  assert.equal(small.heldForApproval, undefined, 'under the rule: issued as before');
  assert.equal((await f.trx.selectFrom('purchase_orders').select('status').where('id', '=', small.id).executeTakeFirstOrThrow()).status, 'open');
  const big = await po(12_000);
  assert.equal(big.heldForApproval, true);
  const row = async () => f.trx.selectFrom('purchase_orders').select(['status', 'approval_status']).where('id', '=', big.id).executeTakeFirstOrThrow();
  assert.deepEqual(await row(), { status: 'draft', approval_status: 'pending' });
  assert.ok((await pendingApprovals(f.trx, f.orgId)).some((p) => p.documentType === 'purchase_order' && p.id === String(big.id) && p.step === 1 && p.of === 2));
  // Not issued by hand, nor billed, while it waits.
  await assert.rejects(assertPurchaseOrderIssuable(f.trx, f.orgId, big.id), /waiting for approval/);
  await assert.rejects(convertPoToBill(f.trx, f.orgId, f.maker, big.id, { vendorInvoiceNo: 'V-1', date: '2026-11-21', dueDate: '2026-12-21' }), /draft/);
  await assert.rejects(approve(f.trx, f.orgId, { userId: f.maker, role: 'staff' }, 'purchase_order', big.id, openPurchaseOrder), /Someone else/);
  const one = await approve(f.trx, f.orgId, { userId: f.checker, role: 'accountant' }, 'purchase_order', big.id, openPurchaseOrder);
  assert.equal(one.pending, true, 'the accountant’s step, then the admin’s');
  assert.equal((await row()).status, 'draft');
  const two = await approve(f.trx, f.orgId, { userId: f.admin, role: 'admin' }, 'purchase_order', big.id, openPurchaseOrder);
  assert.equal(two.pending, false);
  assert.deepEqual(await row(), { status: 'open', approval_status: 'approved' });
  // Changed to another amount, it goes back to its approvers; unchanged, it stays issued.
  const edit = (dollars: number) => updatePurchaseOrder(f.trx, f.orgId, f.maker, big.id, { branchId: f.branch, vendorId: f.vendor, date: '2026-11-20', lines: [{ description: 'Racking', qty: 1, ratePaise: dollars * 100, gstRatePct: 13 }] });
  await edit(12_000);
  assert.deepEqual(await row(), { status: 'open', approval_status: 'approved' });
  const again = await edit(15_000);
  assert.equal(again.heldForApproval, true);
  assert.deepEqual(await row(), { status: 'draft', approval_status: 'pending' });
  // An order a rule covers is not issued by hand while unapproved, even as a plain draft.
  const draft = await createPurchaseOrder(f.trx, f.orgId, f.maker, { branchId: f.branch, vendorId: f.vendor, date: '2026-11-20', status: 'draft', lines: [{ description: 'Shelving', qty: 1, ratePaise: 9_000_00, gstRatePct: 13 }] });
  await assert.rejects(assertPurchaseOrderIssuable(f.trx, f.orgId, draft.id), /need approval/);
}));

// ── Mileage claims ───────────────────────────────────────────────────────────

test('the CRA rate: 73¢ the first 5,000 km, 67¢ after, 4¢ more in the territories; a claim by the kilometre takes it', () => company(async (f) => {
  assert.equal(craKmRateCents(2026, 'ON', 0), 73); assert.equal(craKmRateCents(2026, 'ON', 5000), 67); assert.equal(craKmRateCents(2026, 'YT', 0), 77); assert.equal(craKmRateCents(2025, 'BC', 0), 72);
  assert.deepEqual(craMileage(6000, 2026, 'ON', 0), { amountCents: 432_000, rateCents: 72 });
  assert.equal(craMileage(100, 2026, 'NU', 0).amountCents, 7_700);
  const emp = await createCaEmployee(f.trx, f.orgId, { branchId: f.branch, code: 'E9', name: 'Driver', dateOfJoining: '2026-01-01', sin: '046454286', payFrequency: 'biweekly', payType: 'salary', annualSalaryPaise: 52_000_00 });
  const id = await saveClaim(f.trx, f.orgId, f.admin, { employeeId: emp, claimDate: '2026-11-20', category: 'Mileage and parking', amountPaise: 0, province: 'ON', distanceKm: 120 });
  const claim = (await listClaims(f.trx, f.orgId)).find((c) => c.id === String(id))!;
  assert.equal(claim.amountPaise, 87_60); assert.equal(claim.distanceKm, 120); assert.equal(claim.ratePerKm, 0.73); assert.equal(claim.gstPaise, 0);
  const own = await saveClaim(f.trx, f.orgId, f.admin, { employeeId: emp, claimDate: '2026-11-21', category: 'Mileage and parking', amountPaise: 0, province: 'ON', distanceKm: 10, ratePerKm: 0.5 });
  assert.equal((await listClaims(f.trx, f.orgId)).find((c) => c.id === String(own))!.amountPaise, 5_00, 'the company’s own rate when given');
}));

// ── Expense claims, self-service ─────────────────────────────────────────────

test('an employee finds their own record by sign-in email, submits and withdraws their own claim, and reaches no one else’s', () => company(async (f) => {
  const mine = await createCaEmployee(f.trx, f.orgId, { branchId: f.branch, code: 'S1', name: 'Self Server', dateOfJoining: '2026-01-01', sin: '046454286', payFrequency: 'biweekly', payType: 'salary', annualSalaryPaise: 52_000_00 });
  const other = await createCaEmployee(f.trx, f.orgId, { branchId: f.branch, code: 'S2', name: 'Someone Else', dateOfJoining: '2026-01-01', sin: '046454286', payFrequency: 'biweekly', payType: 'salary', annualSalaryPaise: 52_000_00 });
  await f.trx.updateTable('employees').set({ email: 'Self.Server@example.ca' }).where('id', '=', mine).execute();
  await f.trx.updateTable('employees').set({ email: 'someone@example.ca' }).where('id', '=', other).execute();
  const me = await employeeForUser(f.trx, f.orgId, 'self.server@EXAMPLE.ca');
  assert.equal(me?.id, mine, 'by email, case apart');
  assert.equal(await employeeForUser(f.trx, f.orgId, 'nobody@example.ca'), null);
  const own = await saveClaim(f.trx, f.orgId, f.maker, { employeeId: mine, claimDate: '2026-11-20', category: 'Travel', amountPaise: 45_00, province: 'ON' });
  const theirs = await saveClaim(f.trx, f.orgId, f.maker, { employeeId: other, claimDate: '2026-11-20', category: 'Travel', amountPaise: 30_00, province: 'ON' });
  assert.deepEqual(await ownClaim(f.trx, f.orgId, 'self.server@example.ca', own), { own: true, open: true, status: 'submitted' });
  assert.equal((await ownClaim(f.trx, f.orgId, 'self.server@example.ca', theirs)).own, false, 'another employee’s claim is not theirs');
  await assert.rejects(withdrawOwnClaim(f.trx, f.orgId, 'self.server@example.ca', theirs), /not found/);
  await reviewClaim(f.trx, f.orgId, f.checker, own, { approve: true });
  await assert.rejects(withdrawOwnClaim(f.trx, f.orgId, 'self.server@example.ca', own), /already decided/);
  const second = await saveClaim(f.trx, f.orgId, f.maker, { employeeId: mine, claimDate: '2026-11-21', category: 'Travel', amountPaise: 12_00, province: 'ON' });
  assert.equal((await withdrawOwnClaim(f.trx, f.orgId, 'self.server@example.ca', second)).amountPaise, 12_00);
  // Two employees with one email are no link at all.
  await f.trx.updateTable('employees').set({ email: 'self.server@example.ca' }).where('id', '=', other).execute();
  assert.equal(await employeeForUser(f.trx, f.orgId, 'self.server@example.ca'), null);
}));

// ── Contact details sealed at rest ───────────────────────────────────────────

test('with the privacy setting on, a contact’s email is sealed in the database, read in the clear, and found by its hash', async () => {
  const before = process.env.FIELD_ENCRYPTION_KEY;
  process.env.FIELD_ENCRYPTION_KEY = 'a'.repeat(64);
  try {
    await company(async (f) => {
      assert.equal(await sealsContacts(f.trx, f.orgId), false);
      await setPrivacySettings(f.trx, f.orgId, f.admin, { sealContacts: true });
      assert.equal((await getPrivacySettings(f.trx, f.orgId)).sealContacts, true);
      assert.equal(await sealsContacts(f.trx, f.orgId), true);
      const { rows } = await sql<{ email: string }>`SELECT email FROM contacts WHERE id = ${f.customer}`.execute(f.trx);
      assert.equal(rows[0].email, 'northern.fleet@example.ca', 'the plugin opens it on the way out, even from raw SQL');
      const { rows: raw } = await sql<{ sealed: number; h: string }>`SELECT email LIKE 'enc:v1:%' AS sealed, email_hash AS h FROM contacts WHERE id = ${f.customer}`.execute(f.trx);
      assert.equal(Number(raw[0].sealed), 1, 'sealed at rest');
      assert.equal(raw[0].h, emailHash('Northern.Fleet@example.ca'), 'the hash, case apart');
      const found = await f.trx.selectFrom('contacts').select('id').where('org_id', '=', f.orgId).where('email_hash', '=', emailHash('northern.fleet@example.ca')).executeTakeFirst();
      assert.equal(found?.id, f.customer);
      const read = await f.trx.selectFrom('contacts').select('email').where('id', '=', f.customer).executeTakeFirstOrThrow();
      assert.equal(read.email, 'northern.fleet@example.ca');
    });
  } finally {
    if (before === undefined) delete process.env.FIELD_ENCRYPTION_KEY; else process.env.FIELD_ENCRYPTION_KEY = before;
  }
});

test('sealed details fit their columns, a sealed contact person still signs in to the portal, and erasure takes the hash too', async () => {
  const before = process.env.FIELD_ENCRYPTION_KEY;
  process.env.FIELD_ENCRYPTION_KEY = 'b'.repeat(64);
  try {
    await company(async (f) => {
      // The longest values the forms allow, which sealed are far longer (migration 170).
      const long = { phone: '+1 (416) 555-0142 x9999', mobile: '+1 416 555 0199 ext 12', billing_address: `${'Unit 4, 1200 Bay Street, '.repeat(19)}Toronto`.slice(0, 500), billing_attention: 'A'.repeat(150), billing_street2: 'S'.repeat(255) };
      await f.trx.updateTable('contacts').set(long).where('id', '=', f.customer).execute();
      await f.trx.insertInto('contact_persons').values({ org_id: f.orgId, contact_id: f.customer, name: 'Amy Reyes', email: 'Amy.Reyes@NorthernFleet.example.ca', phone: '416 555 0177' }).execute();
      await f.trx.insertInto('portal_access').values({ org_id: f.orgId, contact_id: f.customer, side: 'customer', token_hash: `t-${Date.now()}`, expires_at: new Date(Date.now() + 86_400_000) }).execute();
      await setPrivacySettings(f.trx, f.orgId, f.admin, { sealContacts: true });
      const { rows } = await sql<{ phone: number; addr: number; person: number; ph: string | null }>`
        SELECT c.phone LIKE 'enc:v1:%' AS phone, c.billing_address LIKE 'enc:v1:%' AS addr, p.email LIKE 'enc:v1:%' AS person, p.email_hash AS ph
          FROM contacts c JOIN contact_persons p ON p.contact_id = c.id WHERE c.id = ${f.customer}`.execute(f.trx);
      assert.equal(Number(rows[0].phone), 1, 'the long phone was sealed and stored');
      assert.equal(Number(rows[0].addr), 1, 'the 500-character address too');
      assert.equal(Number(rows[0].person), 1, 'the contact person’s email is sealed');
      assert.equal(rows[0].ph, emailHash('amy.reyes@northernfleet.example.ca'));
      const back = await f.trx.selectFrom('contacts').select(['phone', 'billing_address', 'billing_attention']).where('id', '=', f.customer).executeTakeFirstOrThrow();
      assert.deepEqual(back, { phone: long.phone, billing_address: long.billing_address, billing_attention: long.billing_attention }, 'read back whole');
      // The portal finds the contact by its own sealed email, and by its person's.
      assert.deepEqual((await portalsFor(f.trx, 'northern.fleet@example.ca')).map((m) => m.contactId), [f.customer]);
      assert.deepEqual((await portalsFor(f.trx, 'AMY.REYES@northernfleet.example.ca')).map((m) => m.contactId), [f.customer]);
      assert.deepEqual(await portalsFor(f.trx, 'someone.else@example.ca'), []);
      // Erased, the old address finds nothing.
      await eraseContact(f.trx, f.orgId, f.customer, '2026-12-07');
      const gone = await f.trx.selectFrom('contacts').select(['email', 'email_hash', 'mobile']).where('id', '=', f.customer).executeTakeFirstOrThrow();
      assert.deepEqual(gone, { email: null, email_hash: null, mobile: null });
    });
  } finally {
    if (before === undefined) delete process.env.FIELD_ENCRYPTION_KEY; else process.env.FIELD_ENCRYPTION_KEY = before;
  }
});

// ── Not-for-profit ───────────────────────────────────────────────────────────

test('a church lays out its funds and accounts once; receipts need the registration number; gifts, advantages and replacements', () => company(async (f) => {
  await f.trx.updateTable('organizations').set({ sector: 'church' }).where('id', '=', f.orgId).execute();
  const first = await applySectorTemplate(f.trx, f.orgId, f.admin, 'church');
  assert.equal(first.funds, 5); assert.equal(first.accounts, 8);
  assert.deepEqual(await applySectorTemplate(f.trx, f.orgId, f.admin, 'church'), { accounts: 0, funds: 0 }, 'not twice');
  const funds = await listFunds(f.trx, f.orgId, '2026-12-31');
  const building = funds.find((x) => x.name === 'Building Fund')!;
  assert.equal(building.kind, 'restricted'); assert.ok(building.optionId);
  await assert.rejects(issueReceipt(f.trx, f.orgId, f.admin, { donorId: f.customer, receivedOn: '2026-11-20', kind: 'cash', amountPaise: 500_00 }), /registered charity/);
  await f.trx.updateTable('organizations').set({ charity_number: '123456789RR0001' }).where('id', '=', f.orgId).execute();
  assert.deepEqual(eligibleAmount(500_00, 120_00), { eligiblePaise: 380_00, problem: null });
  assert.deepEqual(eligibleAmount(500_00, 40_00), { eligiblePaise: 500_00, problem: null }, 'a nominal advantage is ignored');
  assert.match(eligibleAmount(500_00, 450_00).problem ?? '', /80%/);
  const r1 = await issueReceipt(f.trx, f.orgId, f.admin, { donorId: f.customer, receivedOn: '2026-11-20', issuedOn: '2026-11-21', kind: 'cash', amountPaise: 500_00, fundId: Number(building.id) });
  assert.equal(r1.number, 'DR/2026/0001'); assert.equal(r1.eligiblePaise, 500_00);
  await assert.rejects(issueReceipt(f.trx, f.orgId, f.admin, { donorId: f.customer, receivedOn: '2026-11-20', kind: 'in_kind', amountPaise: 900_00 }), /Describe the property/);
  const r2 = await issueReceipt(f.trx, f.orgId, f.admin, { donorId: f.customer, receivedOn: '2026-11-22', issuedOn: '2026-11-22', kind: 'cash', amountPaise: 500_00, advantagePaise: 120_00 });
  assert.equal(r2.number, 'DR/2026/0002'); assert.equal(r2.eligiblePaise, 380_00);
  const r3 = await replaceReceipt(f.trx, f.orgId, f.admin, r1.id, { donorId: f.customer, receivedOn: '2026-11-20', issuedOn: '2026-11-23', kind: 'cash', amountPaise: 550_00 });
  assert.equal(r3.number, 'DR/2026/0003'); assert.equal(r3.replaced, 'DR/2026/0001');
  await cancelReceipt(f.trx, f.orgId, r2.id, 'Issued to the wrong donor');
  await assert.rejects(cancelReceipt(f.trx, f.orgId, r2.id, 'again'), /already cancelled/);
  const list = await listReceipts(f.trx, f.orgId, 2026);
  assert.deepEqual(list.map((x) => [x.number, x.status, x.replaces]), [['DR/2026/0003', 'issued', 'DR/2026/0001'], ['DR/2026/0002', 'cancelled', null], ['DR/2026/0001', 'replaced', null]]);
  // An invoice on the building fund shows in its column of the statement.
  const inv = await invoice(f, '2026-11-25', 1_000);
  const tag = await f.trx.selectFrom('reporting_tags').select('id').where('org_id', '=', f.orgId).where('name', '=', 'Fund').executeTakeFirstOrThrow();
  await setTags(f.trx, f.orgId, 'invoice', inv.id, { [String(tag.id)]: building.optionId! });
  const st = await fundStatement(f.trx, f.orgId, '2026-11-01', '2026-11-30');
  assert.ok(st.columns.some((c) => c.id === building.id));
  assert.equal(st.totals.income[building.id], 1_000_00);
  assert.equal(st.totals.closing[building.id], 1_000_00);
  assert.equal(st.totals.income.total, 1_000_00);
}));

// ── Marketplace settlements ──────────────────────────────────────────────────

const AMAZON = [
  'settlement-id\tsettlement-start-date\tsettlement-end-date\ttransaction-type\torder-id\tsku\tamount-type\tamount-description\tamount\tposted-date',
  '123456\t2026-11-01\t2026-11-14\t\t\t\t\t\t2170.00\t',
  '123456\t\t\tOrder\t701-1\tBRK-100\tItemPrice\tPrincipal\t100.00\t2026-11-03',
  '123456\t\t\tOrder\t701-1\tBRK-100\tItemPrice\tTax\t13.00\t2026-11-03',
  '123456\t\t\tOrder\t701-1\tBRK-100\tItemWithheldTax\tMarketplaceFacilitatorTax-Principal\t-13.00\t2026-11-03',
  '123456\t\t\tOrder\t701-1\tBRK-100\tItemFees\tCommission\t-15.00\t2026-11-03',
  '123456\t\t\tOrder\t701-2\tFLT-7\tItemPrice\tPrincipal\t50.00\t2026-11-05',
  '123456\t\t\tOrder\t701-2\tFLT-7\tItemFees\tCommission\t-7.50\t2026-11-05',
  '123456\t\t\tRefund\t700-9\tFLT-7\tItemPrice\tPrincipal\t-50.00\t2026-11-06',
].join('\n');

test('a settlement report is read: Amazon’s flat file by order, or a plain sheet', () => {
  const a = parseSettlement(AMAZON);
  assert.equal(a.format, 'amazon'); assert.equal(a.settlementRef, '123456'); assert.equal(a.periodFrom, '2026-11-01');
  assert.deepEqual(a.orders.map((o) => [o.orderRef, o.date, o.grossCents, o.taxCents, o.feesCents]), [['701-1', '2026-11-03', 100_00, 0, 15_00], ['701-2', '2026-11-05', 50_00, 0, 7_50]]);
  assert.deepEqual(a.totals, { grossCents: 150_00, taxCents: 0, feesCents: 22_50, netCents: 127_50 });
  assert.ok(a.skipped.some((s) => s.kind === 'Refund' && s.count === 1));
  const s = parseSettlement('order,date,amount,tax,fees,province\nA1,30/11/2026,100.00,13.00,15.00,on\nA2,2026-11-29,20,0,-3,BC\n');
  assert.equal(s.format, 'sheet');
  assert.deepEqual(s.orders.map((o) => [o.orderRef, o.date, o.grossCents, o.taxCents, o.feesCents, o.province]), [['A2', '2026-11-29', 20_00, 0, 3_00, 'BC'], ['A1', '2026-11-30', 100_00, 13_00, 15_00, 'ON']]);
  assert.match(parseSettlement('foo,bar\n1,2').problems[0], /header must name/);
});

test('booking a settlement: an invoice per order, the fees, the net to the bank; a second time books nothing', () => company(async (f) => {
  await f.trx.updateTable('contacts').set({ ca_marketplace_collects: 'all', display_name: 'Amazon.ca' }).where('id', '=', f.customer).execute();
  const preview = await previewSettlement(f.trx, f.orgId, f.customer, AMAZON);
  assert.deepEqual(preview.alreadyBooked, []);
  const r = await bookSettlement(f.trx, f.orgId, f.admin, f.branch, { marketplaceId: f.customer, bankAccountId: f.bank, depositedOn: '2026-11-16', text: AMAZON, fileName: 'settlement.txt' });
  assert.equal(r.orders, 2); assert.equal(r.invoices.length, 2); assert.equal(r.grossPaise, 150_00, 'the marketplace collected all the tax, so the invoices carry none'); assert.equal(r.feesPaise, 22_50); assert.equal(r.netPaise, 127_50);
  assert.equal(r.differencePaise, 0);
  const inv = await f.trx.selectFrom('invoices').select(['status', 'amount_paid', 'total', 'order_number']).where('org_id', '=', f.orgId).orderBy('id').execute();
  assert.equal(inv.length, 2); assert.ok(inv.every((i) => i.status === 'paid' && Number(i.amount_paid) === Number(i.total)), JSON.stringify(inv));
  const bal = async (accountId: number) => Number((await f.trx.selectFrom('journal_lines').select((eb) => eb.fn.sum<string>(eb('debit', '-', eb.ref('credit'))).as('b')).where('account_id', '=', accountId).executeTakeFirstOrThrow()).b ?? 0);
  assert.equal(await bal(f.bankLedger), 127.5, 'the net landed in the bank');
  const clearing = await f.trx.selectFrom('bank_accounts').select('ledger_account_id').where('org_id', '=', f.orgId).where('kind', '=', 'wallet').executeTakeFirstOrThrow();
  assert.equal(await bal(clearing.ledger_account_id), 0, 'clearing is cleared');
  const again = await previewSettlement(f.trx, f.orgId, f.customer, AMAZON);
  assert.deepEqual(again.alreadyBooked.sort(), ['701-1', '701-2']);
  await assert.rejects(bookSettlement(f.trx, f.orgId, f.admin, f.branch, { marketplaceId: f.customer, bankAccountId: f.bank, depositedOn: '2026-11-17', text: AMAZON }), (e: unknown) => e instanceof ApiError && /already booked/.test(e.message));
}));

// ── Statements by branch, and the OpenAPI document ───────────────────────────

test('statements by branch: a column per branch whose total is the company’s profit and loss', () => company(async (f) => {
  await invoice(f, '2026-11-10', 1_000);
  const r = await statementsByBranch(f.trx, f.orgId, '2026-11-01', '2026-11-30');
  assert.equal(r.branches.length, 1);
  const pl = await profitAndLoss(f.trx, f.orgId, '2026-11-01', '2026-11-30');
  assert.equal(r.profitAndLoss.totalIncome.total, pl.totalIncome);
  assert.equal(r.profitAndLoss.totalIncome[r.branches[0].id], pl.totalIncome);
  assert.ok(r.balanceSheet.assets.some((a) => a.code === CODE.AR && a.total === 1_130_00));
}));

test('the OpenAPI document describes the routes, with the invoice body rendered from its own schema', () => {
  const doc = openApiDocument('https://books.example.ca') as { openapi: string; paths: Record<string, Record<string, { requestBody?: { content: Record<string, { schema: { $ref?: string } }> } }>>; components: { schemas: Record<string, { properties?: Record<string, unknown>; required?: string[] }> } };
  assert.equal(doc.openapi, '3.1.0');
  assert.ok(doc.paths['/api/invoices'].post.requestBody?.content['application/json'].schema.$ref?.endsWith('/Invoice'));
  const inv = doc.components.schemas.Invoice;
  assert.ok(inv.properties && 'lines' in inv.properties && 'customerId' in inv.properties, Object.keys(inv.properties ?? {}).join(','));
  assert.ok(inv.required?.includes('customerId'));
  for (const p of ['/api/contacts', '/api/bills', '/api/payments', '/api/reports', '/api/purchase-requisitions', '/api/npo', '/api/fintrac', '/api/marketplace-settlements', '/api/openapi']) assert.ok(doc.paths[p], p);
});

// ── The AI assistant on a demo book (lib/server/ai/config.ts) ────────────────

test('with no AI provider in production, the stand-in answers on a demo book and a real company is told it is not set up', async () => {
  const { aiMode, aiModeFor, activeModel } = await import('../../lib/server/ai/config');
  const saved = { env: process.env.APP_ENV, key: process.env.OPENAI_API_KEY, standin: process.env.AI_STANDIN };
  try {
    process.env.APP_ENV = 'production';
    delete process.env.OPENAI_API_KEY;
    delete process.env.AI_STANDIN;
    assert.equal(aiMode(), 'unconfigured');
    assert.equal(aiModeFor(true), 'standin', 'a demo book');
    assert.equal(aiModeFor(false), 'unconfigured', 'a real company');
    assert.equal(activeModel(true), 'stand-in');
    assert.equal(activeModel(false), 'none');
    process.env.OPENAI_API_KEY = 'sk-test';
    assert.equal(aiModeFor(true), 'openai', 'with a provider, everyone gets it');
    assert.equal(aiModeFor(false), 'openai');
  } finally {
    for (const [k, v] of [['APP_ENV', saved.env], ['OPENAI_API_KEY', saved.key], ['AI_STANDIN', saved.standin]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
