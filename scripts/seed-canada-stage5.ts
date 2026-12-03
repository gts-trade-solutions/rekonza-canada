// Give the Canadian demo company (scripts/seed-canada.ts) the stage-5 records
// (migration 146):
//
//   approval matrix  bills of $25,000 and above need an accountant, then an
//                    admin; a $32,000 racking bill waits at step 1
//   contracts        a fleet-maintenance contract with Toronto Garage (with
//                    its invoices under it, renewing yearly, 60 days' notice)
//                    and a racking installation agreement with Northern Build
//   maintenance      plans on the van (oil every 10,000 km; safety inspection
//                    yearly) and the racking (inspection every 6 months), a
//                    service done and meter readings
//   franchise        an Ottawa franchisee from January 2026: 5% royalty, 2%
//                    marketing fund, $40,000 initial fee over five years,
//                    sales reported for January to June
//   CRM              deals across the stages, one won into a quote, one lost,
//                    and one synced from "hubspot"
//
// Each royalty invoice is dated the day its sales were reported, early the next
// month, so June's falls in July: its HST is in the third-quarter GST/HST
// return the stage-1 browser test checks (scripts/e2e/canada.mjs works it out).
// The initial fee is recognized month by month up to 30 November 2026.
//
//   npx tsx --conditions=react-server --env-file=.env.local scripts/seed-canada-stage5.ts

import { db, transaction } from '../lib/server/db';
import { withOrgMoney } from '../lib/server/money-context';
import { accountIds, CODE } from '../lib/server/ledger/chart-of-accounts';
import { saveRule } from '../lib/server/services/approvals';
import { createBill } from '../lib/server/services/purchases';
import { activateContract, linkDocument, saveContract } from '../lib/server/services/contracts';
import { logService, recordReading, savePlan } from '../lib/server/services/asset-maintenance';
import { reportSales, saveAgreement } from '../lib/server/services/franchise';
import { moveDeal, saveDeal, syncFromCrm, winDeal } from '../lib/server/services/crm';
import { recognizeRevenue } from '../lib/server/services/revenue-recognition';

const COMPANY = 'Maple Leaf Auto Parts Inc.';

async function main() {
  const org = await db.selectFrom('organizations').select(['id']).where('name', '=', COMPANY).where('country', '=', 'CA').executeTakeFirst();
  if (!org) throw new Error(`${COMPANY} is not here: run scripts/seed-canada.ts first.`);
  const orgId = Number(org.id);
  if (await db.selectFrom('contracts').select('id').where('org_id', '=', orgId).executeTakeFirst()) {
    console.log(`${COMPANY} already has its stage-5 records; nothing to do.`);
    return;
  }
  await withOrgMoney(orgId, () => transaction(async (trx) => {
    const branch = await trx.selectFrom('branches').select(['id']).where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirstOrThrow();
    const admin = await trx.selectFrom('users').select('id').where('org_id', '=', orgId).where('role', '=', 'admin').orderBy('id').executeTakeFirstOrThrow();
    const acc = await accountIds(trx, orgId);
    const customer = async (name: string) => (await trx.selectFrom('contacts').select('id').where('org_id', '=', orgId).where('display_name', 'like', `${name}%`).where('kind', 'in', ['customer', 'both']).executeTakeFirstOrThrow()).id;
    const vendor = async (name: string) => (await trx.selectFrom('contacts').select('id').where('org_id', '=', orgId).where('display_name', 'like', `${name}%`).where('kind', 'in', ['vendor', 'both']).executeTakeFirstOrThrow()).id;

    // ── Approval matrix ──
    await saveRule(trx, orgId, { documentType: 'bill', thresholdPaise: 25_000_00, approverRole: 'accountant', steps: ['admin'], isActive: true });
    const racking = await vendor('Northern Build');
    await createBill(trx, orgId, admin.id, {
      branchId: branch.id, vendorId: racking, vendorInvoiceNo: 'NRS-2041', date: '2026-11-28', dueDate: '2026-12-28', holdForApproval: true,
      lines: [{ description: 'Mezzanine racking system, warehouse bay 3', accountId: acc[CODE.FIXED_ASSETS], qty: 1, ratePaise: 32_000_00, itcEligibility: 'capital_goods' }],
      notes: 'Quoted 14 November; install in January.',
    });

    // ── Contracts ──
    const garage = await customer('Toronto Garage');
    const fleet = await saveContract(trx, orgId, admin.id, {
      title: 'Fleet maintenance programme, 2026', kind: 'customer', partyId: garage, branchId: branch.id, startDate: '2026-01-01', endDate: '2026-12-31',
      valuePaise: 25_000_00, billing: 'monthly', autoRenew: true, renewalMonths: 12, noticeDays: 60,
      terms: 'Brake, suspension and exhaust parts for the fleet at the contract price list; monthly billing; 60 days\' notice to end.',
    });
    await activateContract(trx, orgId, admin.id, fleet.id);
    const invoices = await trx.selectFrom('invoices').select('id').where('org_id', '=', orgId).where('customer_id', '=', garage).where('status', '<>', 'void').orderBy('invoice_date').limit(4).execute();
    for (const i of invoices) await linkDocument(trx, orgId, admin.id, fleet.id, 'invoice', i.id);
    const supply = await saveContract(trx, orgId, admin.id, {
      title: 'Racking installation agreement', kind: 'vendor', partyId: racking, branchId: branch.id, startDate: '2026-07-01', endDate: '2027-06-30',
      valuePaise: 60_000_00, billing: 'milestones', autoRenew: false, noticeDays: 30, terms: 'Supply and installation of warehouse racking at the agreed rates per bay.',
    });
    await activateContract(trx, orgId, admin.id, supply.id);
    const bills = await trx.selectFrom('bills').select('id').where('org_id', '=', orgId).where('vendor_id', '=', racking).where('status', 'not in', ['void', 'draft']).execute();
    for (const b of bills) await linkDocument(trx, orgId, admin.id, supply.id, 'bill', b.id);

    // ── Asset maintenance ──
    const asset = async (name: string) => (await trx.selectFrom('fixed_assets').select('id').where('org_id', '=', orgId).where('name', 'like', `${name}%`).executeTakeFirstOrThrow()).id;
    const van = await asset('Ford Transit');
    const rack = await asset('Warehouse pallet racking');
    const garageVendor = await trx.selectFrom('contacts').select('id').where('org_id', '=', orgId).where('kind', 'in', ['vendor', 'both']).orderBy('id').executeTakeFirstOrThrow();
    const oil = await savePlan(trx, orgId, { assetId: van, task: 'Oil and filter change', intervalValue: 10_000, intervalUnit: 'km', lastReading: 0, vendorId: garageVendor.id, estimatedCostPaise: 140_00 });
    await savePlan(trx, orgId, { assetId: van, task: 'Annual safety inspection', intervalValue: 12, intervalUnit: 'months', lastDoneOn: '2026-07-20', estimatedCostPaise: 180_00 });
    await savePlan(trx, orgId, { assetId: rack, task: 'Racking safety inspection', intervalValue: 6, intervalUnit: 'months', lastDoneOn: '2026-07-10', notes: 'Load signage and upright damage; CSA A344.' });
    await recordReading(trx, orgId, admin.id, van, '2026-09-01', 4_120);
    await logService(trx, orgId, admin.id, { assetId: van, planId: oil, doneOn: '2026-10-14', description: 'Oil and filter change, tyre rotation', reading: 9_870, costPaise: 165_00, vendorId: garageVendor.id });
    await recordReading(trx, orgId, admin.id, van, '2026-11-30', 18_950);

    // ── Franchise ──
    const franchisee = Number((await trx.insertInto('contacts').values({
      org_id: orgId, kind: 'customer', display_name: 'Maple Leaf Auto Parts Ottawa (franchise)', legal_name: '2834710 Ontario Inc.', state_code: 'ON', gst_treatment: 'registered',
      gstin: '812345670RT0001', currency: 'CAD', billing_address: '1500 Bank Street', billing_city: 'Ottawa', billing_pincode: 'K1H7Z2', billing_country: 'Canada', payment_terms: 'net_15',
      email: 'ottawa@mapleleafauto.example.ca',
    }).executeTakeFirstOrThrow()).insertId);
    const agreement = await saveAgreement(trx, orgId, admin.id, {
      franchiseeId: franchisee, branchId: branch.id, unitName: 'Ottawa store', territory: 'Ottawa and Gatineau', startDate: '2026-01-01', endDate: '2030-12-31',
      royaltyPct: 5, marketingPct: 2, minimumRoyaltyPaise: 1_500_00, frequency: 'monthly', initialFeePaise: 40_000_00,
    });
    const sales = [38_400_00, 41_200_00, 47_900_00, 52_300_00, 49_800_00, 55_100_00];
    for (const [i, s] of sales.entries()) {
      const m = String(i + 1).padStart(2, '0');
      await reportSales(trx, orgId, admin.id, { agreementId: agreement.id, periodStart: `2026-${m}-01`, grossSalesPaise: s, reportedOn: `2026-${String(i + 2).padStart(2, '0')}-05` });
    }
    const fee = await trx.selectFrom('franchise_agreements').select('revenue_schedule_id').where('id', '=', agreement.id).executeTakeFirstOrThrow();
    if (fee.revenue_schedule_id) await recognizeRevenue(trx, orgId, admin.id, '2026-11-30', Number(fee.revenue_schedule_id));

    // ── CRM ──
    const laval = await customer('Garage Laval');
    await saveDeal(trx, orgId, admin.id, { title: 'Fleet brake overhaul, 12 vans', contactId: garage, amountPaise: 12_600_00, stage: 'proposal', expectedClose: '2026-12-15', notes: 'Quote sent 20 November; waiting on their fleet manager.' });
    await saveDeal(trx, orgId, admin.id, { title: 'Winter tyre programme', contactId: laval, amountPaise: 8_450_00, stage: 'negotiation', expectedClose: '2026-12-05' });
    await saveDeal(trx, orgId, admin.id, { title: 'Parts supply for a new body shop', amountPaise: 30_000_00, stage: 'lead', expectedClose: '2027-02-28', notes: 'Walk-in enquiry; no company details yet.' });
    const won = await saveDeal(trx, orgId, admin.id, { title: 'Ceramic pad sets, 150 units', contactId: garage, amountPaise: 9_750_00, stage: 'negotiation', expectedClose: '2026-11-20' });
    await winDeal(trx, orgId, admin.id, won, branch.id, '2026-11-18');
    const lost = await saveDeal(trx, orgId, admin.id, { title: 'Lift equipment resale', contactId: laval, amountPaise: 22_000_00, stage: 'proposal', expectedClose: '2026-10-31' });
    await moveDeal(trx, orgId, lost, 'lost', 'Bought from the manufacturer directly');
    await syncFromCrm(trx, orgId, admin.id, 'hubspot',
      [{ ref: '10342', name: 'Lakeshore Auto Collision', email: 'parts@lakeshorecollision.example.ca', stateCode: 'ON', city: 'Oakville', postalCode: 'L6H 1A1' }],
      [{ ref: 'D-7781', title: 'Body shop consumables, annual', contactRef: '10342', amountPaise: 18_000_00, stage: 'qualified', expectedClose: '2027-01-31' }]);

    console.log(`${COMPANY}: the approval matrix with a bill at step 1, 2 contracts, 3 maintenance plans, an Ottawa franchisee (fee on ${agreement.initialFeeInvoice}, 6 months reported), 6 deals.`);
  }));
}

main().then(() => db.destroy()).catch(async (e) => { console.error(e); await db.destroy(); process.exit(1); });
