// The Canada checklist's stage 5 (migration 146): the approval matrix, contract
// management, asset maintenance schedules, franchise accounting and CRM.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/stage5.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { createBill, postBill } from '../../lib/server/services/purchases';
import { createInvoice } from '../../lib/server/services/sales';
import { createBankAccount } from '../../lib/server/services/banking';
import { addAsset, ensureAssetClasses, listAssetClasses } from '../../lib/server/services/fixed-assets';
import { approvalProgress, approve, pendingApprovals, reject, saveRule } from '../../lib/server/services/approvals';
import {
  activateContract, contractDetail, expireContracts, linkDocument, listContracts, renewContract, saveContract, terminateContract,
} from '../../lib/server/services/contracts';
import { logService, maintenanceHistory, maintenanceSchedule, recordReading, savePlan } from '../../lib/server/services/asset-maintenance';
import { listAgreements, reportSales, reportingPeriods, saveAgreement } from '../../lib/server/services/franchise';
import { moveDeal, pipeline, saveDeal, syncFromCrm, winDeal } from '../../lib/server/services/crm';
import { revenueSchedules } from '../../lib/server/services/revenue-recognition';

interface Fx { trx: Trx; orgId: number; branch: number; acc: Record<string, number>; bank: number; bankLedger: number; customer: number; vendor: number; admin: number; maker: number; checker: number; director: number }

async function company(fn: (f: Fx) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'Stage Five Ltd.', email: `s5-${Date.now()}@example.ca`, country: 'CA', gstRegistrationType: 'regular', provincialRegistrations: {}, filingFrequency: 'quarterly' },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: `${String(Date.now()).slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Admin', email: `s5-admin-${Date.now()}@example.ca`, password: 'Stage@2026Five' },
      });
      const orgId = created.orgId;
      const branch = Object.values(created.branches)[0];
      const user = async (name: string, role: 'admin' | 'accountant' | 'staff') =>
        Number((await trx.insertInto('users').values({ org_id: orgId, name, email: `${name}-${orgId}@example.test`, role }).executeTakeFirstOrThrow()).insertId);
      const contact = async (kind: 'customer' | 'vendor', name: string) => Number((await trx.insertInto('contacts').values({
        org_id: orgId, kind, display_name: name, state_code: 'ON', gst_treatment: 'registered', currency: 'CAD',
      }).executeTakeFirstOrThrow()).insertId);
      const bank = await createBankAccount(trx, orgId, null, { kind: 'bank', name: 'TD Chequing' });
      const bankRow = await trx.selectFrom('bank_accounts').select('ledger_account_id').where('id', '=', bank.id).executeTakeFirstOrThrow();
      await fn({
        trx, orgId, branch, acc: (await accountIds(trx, orgId)) as Record<string, number>, bank: bank.id, bankLedger: bankRow.ledger_account_id,
        customer: await contact('customer', 'Northern Fleet Services'), vendor: await contact('vendor', 'Bay Street Supplies'),
        admin: Object.values(created.users)[0], maker: await user('maker', 'staff'), checker: await user('checker', 'accountant'), director: await user('director', 'admin'),
      });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const bill = (f: Fx, dollars: number, no: string) => createBill(f.trx, f.orgId, f.maker, {
  branchId: f.branch, vendorId: f.vendor, vendorInvoiceNo: no, date: '2026-11-05', dueDate: '2026-12-05', holdForApproval: true,
  lines: [{ description: 'Racking', accountId: f.acc[CODE.PURCHASES], qty: 1, ratePaise: dollars * 100, gstRatePct: 13 }],
});

test('the approval matrix: two steps, by two different people, and the bill posts at the last', async () => {
  await company(async (f) => {
    await saveRule(f.trx, f.orgId, { documentType: 'bill', thresholdPaise: 1_000_00, approverRole: 'accountant', steps: ['admin'], isActive: true });
    const b = await bill(f, 5_000, 'BS-1');
    assert.equal(b.heldForApproval, true);
    const pending = await pendingApprovals(f.trx, f.orgId);
    assert.equal(pending[0].step, 1); assert.equal(pending[0].of, 2); assert.equal(pending[0].approverRole, 'accountant');
    await assert.rejects(approve(f.trx, f.orgId, { userId: f.maker, role: 'staff' }, 'bill', b.id, postBill), /Someone else/);
    // Step 1 needs an accountant: a staff member who is not the maker cannot take it (an admin may take any step).
    const other = Number((await f.trx.insertInto('users').values({ org_id: f.orgId, name: 'other', email: `other-${f.orgId}@example.test`, role: 'staff' }).executeTakeFirstOrThrow()).insertId);
    await assert.rejects(approve(f.trx, f.orgId, { userId: other, role: 'staff' }, 'bill', b.id, postBill), /step 1 of 2: it needs approval by an accountant/);
    const one = await approve(f.trx, f.orgId, { userId: f.checker, role: 'accountant' }, 'bill', b.id, postBill, 'Prices checked');
    assert.equal(one.pending, true); assert.equal(one.nextRole, 'admin');
    const after = await f.trx.selectFrom('bills').select(['approval_status', 'journal_entry_id']).where('id', '=', b.id).executeTakeFirstOrThrow();
    assert.equal(after.approval_status, 'pending', 'still waiting, for the admin');
    assert.equal(after.journal_entry_id, null, 'nothing posted yet');
    const p = await approvalProgress(f.trx, f.orgId, 'bill', b.id, 5_650_00);
    assert.equal(p?.step, 2); assert.deepEqual(p?.approvedBy, [f.checker]);
    await assert.rejects(approve(f.trx, f.orgId, { userId: f.checker, role: 'accountant' }, 'bill', b.id, postBill), /approved an earlier step/);
    await assert.rejects(reject(f.trx, f.orgId, { userId: f.checker, role: 'accountant' }, 'bill', b.id, 'no'), /Only an admin can send/);
    const two = await approve(f.trx, f.orgId, { userId: f.director, role: 'admin' }, 'bill', b.id, postBill);
    assert.equal(two.pending, false);
    const done = await f.trx.selectFrom('bills').select(['approval_status', 'journal_entry_id']).where('id', '=', b.id).executeTakeFirstOrThrow();
    assert.equal(done.approval_status, 'approved');
    assert.ok(done.journal_entry_id, 'posted at the last step');
    // Sent back at step 2 and submitted again: the steps start over.
    const c = await bill(f, 2_000, 'BS-2');
    await approve(f.trx, f.orgId, { userId: f.checker, role: 'accountant' }, 'bill', c.id, postBill);
    await reject(f.trx, f.orgId, { userId: f.director, role: 'admin' }, 'bill', c.id, 'Wrong account');
    const again = await approvalProgress(f.trx, f.orgId, 'bill', c.id, 2_260_00);
    assert.equal(again?.step, 1, 'a rejection clears the steps taken');
  });
});

test('a contract: its documents, what is left of its value, its notice, renewal and expiry', async () => {
  await company(async (f) => {
    const c = await saveContract(f.trx, f.orgId, f.admin, {
      title: 'Fleet maintenance, 2026', kind: 'customer', partyId: f.customer, startDate: '2026-01-01', endDate: '2026-12-31', valuePaise: 10_000_00,
      billing: 'monthly', autoRenew: true, renewalMonths: 12, noticeDays: 60,
    });
    // Outside a request the year label is India's (money-context.ts); in the app a Canadian company's reads CON/2026/0001.
    assert.match(c.number, /^CON\/[\d-]+\/0001$/);
    await activateContract(f.trx, f.orgId, f.admin, c.id);
    const inv = await createInvoice(f.trx, f.orgId, f.admin, { branchId: f.branch, customerId: f.customer, date: '2026-03-01', dueDate: '2026-03-31', status: 'approved', lines: [{ description: 'March service', qty: 1, ratePaise: 1_500_00 }] });
    await linkDocument(f.trx, f.orgId, f.admin, c.id, 'invoice', inv.id);
    await assert.rejects(linkDocument(f.trx, f.orgId, f.admin, c.id, 'invoice', inv.id), /already under contract/);
    const someoneElse = Number((await f.trx.insertInto('contacts').values({ org_id: f.orgId, kind: 'customer', display_name: 'Someone Else', state_code: 'ON', gst_treatment: 'registered', currency: 'CAD' }).executeTakeFirstOrThrow()).insertId);
    const other = await createInvoice(f.trx, f.orgId, f.admin, { branchId: f.branch, customerId: someoneElse, date: '2026-03-02', dueDate: '2026-03-31', status: 'approved', lines: [{ description: 'x', qty: 1, ratePaise: 100_00 }] });
    await assert.rejects(linkDocument(f.trx, f.orgId, f.admin, c.id, 'invoice', other.id), /another party/);
    const list = await listContracts(f.trx, f.orgId, '2026-11-15');
    const mine = list.find((x) => x.id === String(c.id))!;
    assert.equal(mine.usedPaise, 1_695_00, 'the invoice with its HST');
    assert.equal(mine.leftPaise, 10_000_00 - 1_695_00);
    assert.equal(mine.noticeDue, true, 'within 60 days of the end');
    assert.equal(mine.daysLeft, 46);
    const d = await contractDetail(f.trx, f.orgId, c.id);
    assert.equal(d.documents.length, 1);
    assert.deepEqual(d.events.map((e) => e.event), ['created', 'activated']);
    // Past its end: it renews on its own, a year on.
    const r = await expireContracts(f.trx, f.orgId, '2027-01-05');
    assert.deepEqual(r.renewed, [c.number]);
    assert.equal((await contractDetail(f.trx, f.orgId, c.id)).endDate, '2027-12-31');
    await renewContract(f.trx, f.orgId, f.admin, c.id, '2028-06-30', 12_000_00);
    await terminateContract(f.trx, f.orgId, f.admin, c.id, '2027-03-31', 'Customer sold the fleet');
    assert.equal((await contractDetail(f.trx, f.orgId, c.id)).status, 'terminated');
    // One that does not renew expires.
    const v = await saveContract(f.trx, f.orgId, f.admin, { title: 'Cleaning', kind: 'vendor', partyId: f.vendor, startDate: '2026-01-01', endDate: '2026-06-30' });
    await activateContract(f.trx, f.orgId, f.admin, v.id);
    assert.deepEqual((await expireContracts(f.trx, f.orgId, '2026-07-01')).expired, [v.number]);
  });
});

test('asset maintenance: plans by time and by use, services done, readings and what is due', async () => {
  await company(async (f) => {
    await ensureAssetClasses(f.trx, f.orgId);
    const cls = (await listAssetClasses(f.trx, f.orgId))[0];
    const van = await addAsset(f.trx, f.orgId, f.admin, { branchId: f.branch, classId: Number(cls.id), name: 'Delivery van', acquiredOn: '2026-01-15', putToUseOn: '2026-01-15', costPaise: 40_000_00, source: { kind: 'paid', fromAccountId: f.bankLedger } });
    const inspection = await savePlan(f.trx, f.orgId, { assetId: van.id, task: 'Safety inspection', intervalValue: 6, intervalUnit: 'months' });
    const oil = await savePlan(f.trx, f.orgId, { assetId: van.id, task: 'Oil change', intervalValue: 10_000, intervalUnit: 'km', lastReading: 0 });
    let s = await maintenanceSchedule(f.trx, f.orgId, '2026-07-20');
    assert.equal(s.find((x) => x.id === String(inspection))!.nextDueOn, '2026-07-15', 'six months from the asset');
    assert.equal(s.find((x) => x.id === String(inspection))!.state, 'due');
    assert.equal(s.find((x) => x.id === String(oil))!.state, 'unknown', 'no reading yet');
    await recordReading(f.trx, f.orgId, f.admin, van.id, '2026-07-01', 9_200);
    await assert.rejects(recordReading(f.trx, f.orgId, f.admin, van.id, '2026-07-10', 9_000), /cannot be lower/);
    s = await maintenanceSchedule(f.trx, f.orgId, '2026-07-20');
    assert.equal(s.find((x) => x.id === String(oil))!.state, 'soon', '800 km left of 10,000');
    await assert.rejects(logService(f.trx, f.orgId, f.admin, { assetId: van.id, planId: oil, doneOn: '2026-07-25', description: 'Oil and filter' }), /give the meter reading/);
    await logService(f.trx, f.orgId, f.admin, { assetId: van.id, planId: oil, doneOn: '2026-07-25', description: 'Oil and filter', reading: 10_050, costPaise: 120_00 });
    await logService(f.trx, f.orgId, f.admin, { assetId: van.id, planId: inspection, doneOn: '2026-07-22', description: 'Annual safety', costPaise: 180_00 });
    s = await maintenanceSchedule(f.trx, f.orgId, '2026-08-01');
    assert.equal(s.find((x) => x.id === String(oil))!.nextDueReading, 20_050);
    assert.equal(s.find((x) => x.id === String(oil))!.state, 'ok');
    assert.equal(s.find((x) => x.id === String(inspection))!.nextDueOn, '2027-01-22');
    const h = await maintenanceHistory(f.trx, f.orgId, van.id);
    assert.equal(h.services.length, 2);
    assert.equal(h.totalCostPaise, 300_00);
    assert.equal(h.readings[0].reading, 10_050, 'the service reading is a meter reading too');
  });
});

test('a franchise agreement: the initial fee over the term, and royalties from each sales report', async () => {
  await company(async (f) => {
    const a = await saveAgreement(f.trx, f.orgId, f.admin, {
      franchiseeId: f.customer, branchId: f.branch, unitName: 'Mississauga store', startDate: '2026-01-01', endDate: '2030-12-31',
      royaltyPct: 6, marketingPct: 2, minimumRoyaltyPaise: 2_000_00, frequency: 'monthly', initialFeePaise: 30_000_00,
    });
    assert.ok(a.initialFeeInvoice);
    const rs = await revenueSchedules(f.trx, f.orgId, '2026-01-01');
    assert.equal(rs.schedules.length, 1);
    assert.equal(rs.schedules[0].months, 60, 'the fee is earned over the five years');
    assert.deepEqual(reportingPeriods('2026-01-15', '2026-06-30', 'quarterly', '2026-12-31').map((x) => `${x.start}..${x.end}`), ['2026-01-15..2026-03-31', '2026-04-01..2026-06-30']);
    const jan = await reportSales(f.trx, f.orgId, f.admin, { agreementId: a.id, periodStart: '2026-01-01', grossSalesPaise: 50_000_00, reportedOn: '2026-02-05' });
    assert.equal(jan.royaltyPaise, 3_000_00, '6% of $50,000');
    assert.equal(jan.marketingPaise, 1_000_00);
    const inv = await f.trx.selectFrom('invoices').select(['subtotal', 'igst', 'total']).where('number', '=', jan.invoice).where('org_id', '=', f.orgId).executeTakeFirstOrThrow();
    assert.equal(Math.round(Number(inv.subtotal) * 100), 4_000_00);
    assert.equal(Math.round(Number(inv.igst) * 100), 520_00, 'HST 13% on the royalty invoice, Ontario');
    const feb = await reportSales(f.trx, f.orgId, f.admin, { agreementId: a.id, periodStart: '2026-02-01', grossSalesPaise: 20_000_00, reportedOn: '2026-03-05' });
    assert.equal(feb.royaltyPaise, 2_000_00, 'the minimum royalty, above 6% of $20,000');
    await assert.rejects(reportSales(f.trx, f.orgId, f.admin, { agreementId: a.id, periodStart: '2026-02-01', grossSalesPaise: 1, reportedOn: '2026-03-06' }), /already reported/);
    await assert.rejects(reportSales(f.trx, f.orgId, f.admin, { agreementId: a.id, periodStart: '2026-02-15', grossSalesPaise: 1 }), /not the start of/);
    const list = await listAgreements(f.trx, f.orgId, '2026-05-10');
    assert.equal(list[0].unreported.map((x) => x.start).join(','), '2026-03-01,2026-04-01', 'March and April ended without a report');
    assert.equal(list[0].yearToDate.royaltyPaise, 5_000_00);
    assert.equal(list[0].outstandingPaise, 4_520_00 + 2_000_00 + 400_00 + 312_00, 'both royalty invoices unpaid, with HST');
  });
});

test('CRM: deals through their stages, a won deal becoming a quote, and a sync that updates rather than duplicates', async () => {
  await company(async (f) => {
    const d = await saveDeal(f.trx, f.orgId, f.admin, { title: 'Brake pads, 200 sets', contactId: f.customer, amountPaise: 12_000_00, expectedClose: '2026-11-30' });
    await moveDeal(f.trx, f.orgId, d, 'proposal');
    let pipe = await pipeline(f.trx, f.orgId, '2026-12-05');
    assert.equal(pipe.deals[0].probabilityPct, 50);
    assert.equal(pipe.deals[0].overdue, true, 'past its expected close');
    assert.equal(pipe.summary.weightedPaise, 6_000_00);
    await assert.rejects(moveDeal(f.trx, f.orgId, d, 'lost'), /Say why/);
    const won = await winDeal(f.trx, f.orgId, f.admin, d, f.branch, '2026-12-01');
    assert.match(won.number, /^EST\//);
    const est = await f.trx.selectFrom('estimates').select(['customer_id', 'subtotal']).where('id', '=', won.estimateId).executeTakeFirstOrThrow();
    assert.equal(est.customer_id, f.customer);
    assert.equal(Math.round(Number(est.subtotal) * 100), 12_000_00);
    await assert.rejects(moveDeal(f.trx, f.orgId, d, 'lead'), /stays won/);

    const once = await syncFromCrm(f.trx, f.orgId, f.admin, 'HubSpot', [{ ref: 'c-1', name: 'Lakeshore Auto', email: 'buy@lakeshore.example', stateCode: 'ON' }], [{ ref: 'd-1', title: 'Rotors', contactRef: 'c-1', amountPaise: 3_000_00, stage: 'qualified' }]);
    assert.deepEqual(once, { contacts: { created: 1, updated: 0 }, deals: { created: 1, updated: 0, skipped: 0 } });
    const twice = await syncFromCrm(f.trx, f.orgId, f.admin, 'HubSpot', [{ ref: 'c-1', name: 'Lakeshore Auto Ltd.', stateCode: 'ON' }], [{ ref: 'd-1', title: 'Rotors and pads', contactRef: 'c-1', amountPaise: 4_500_00, stage: 'negotiation' }]);
    assert.deepEqual(twice, { contacts: { created: 0, updated: 1 }, deals: { created: 0, updated: 1, skipped: 0 } });
    const lakeshore = await f.trx.selectFrom('contacts').select('display_name').where('org_id', '=', f.orgId).where('crm_source', '=', 'hubspot').where('crm_ref', '=', 'c-1').execute();
    assert.equal(lakeshore.length, 1, 'one contact, renamed');
    assert.equal(lakeshore[0].display_name, 'Lakeshore Auto Ltd.');
    pipe = await pipeline(f.trx, f.orgId, '2026-12-05');
    const rotors = pipe.deals.find((x) => x.externalRef === 'd-1')!;
    assert.equal(rotors.amountPaise, 4_500_00); assert.equal(rotors.stage, 'negotiation');
    assert.equal(pipe.summary.wonThisYear, 1);
  });
});

test.after(async () => {
  await db.destroy();
});
