// Give the Canadian demo company (scripts/seed-canada.ts) the records of the
// checklist's last group (migrations 161–169), each part only once:
//
//   clock        the company works in Toronto's time (America/Toronto)
//   mileage      Emily Wong's 118 km to the Burnaby trade show and back, at
//                the CRA rate, waiting for approval
//   requisition  PR for pallet racking in the new bay, submitted by the
//                accountant, waiting for approval
//   FINTRAC      the Ottawa franchisee's identity verified against an Ontario
//                driver's licence (the $11,000 in cash of 24 November); the
//                two receipts logged as a suspicious transaction, under review
//
// Nothing here posts to the ledger or changes a return the earlier browser
// tests check. Marketplace settlements are not seeded: a booked one would
// add invoices to the quarter those tests add up.
//
//   npx tsx --conditions=react-server --env-file=.env.local scripts/seed-canada-leftovers.ts

import { db, transaction } from '../lib/server/db';
import { withOrgMoney } from '../lib/server/money-context';
import { saveClaim } from '../lib/server/payroll/claims';
import { saveRequisition, submitRequisition } from '../lib/server/services/purchase-requisitions';
import { logSuspicious, recordKyc } from '../lib/server/services/fintrac';

const COMPANY = 'Maple Leaf Auto Parts Inc.';

async function main() {
  const org = await db.selectFrom('organizations').select(['id', 'timezone']).where('name', '=', COMPANY).where('country', '=', 'CA').executeTakeFirst();
  if (!org) throw new Error(`${COMPANY} is not here: run scripts/seed-canada.ts first.`);
  const orgId = Number(org.id);
  await withOrgMoney(orgId, () => transaction(async (trx) => {
    const admin = await trx.selectFrom('users').select('id').where('org_id', '=', orgId).where('role', '=', 'admin').orderBy('id').executeTakeFirstOrThrow();
    const accountant = await trx.selectFrom('users').select('id').where('org_id', '=', orgId).where('role', '=', 'accountant').orderBy('id').executeTakeFirst();
    const branch = await trx.selectFrom('branches').select('id').where('org_id', '=', orgId).orderBy('is_primary', 'desc').executeTakeFirstOrThrow();
    const contact = async (name: string) => (await trx.selectFrom('contacts').select('id').where('org_id', '=', orgId).where('display_name', 'like', `${name}%`).executeTakeFirstOrThrow()).id;
    const employee = async (code: string) => (await trx.selectFrom('employees').select('id').where('org_id', '=', orgId).where('code', '=', code).executeTakeFirstOrThrow()).id;

    // ── The company's clock ──
    if (!org.timezone) {
      await trx.updateTable('organizations').set({ timezone: 'America/Toronto' }).where('id', '=', orgId).execute();
      console.log(`${COMPANY}: clock set to America/Toronto.`);
    }

    // ── A mileage claim ──
    if (!(await trx.selectFrom('reimbursement_claims').select('id').where('org_id', '=', orgId).where('distance_km', 'is not', null).executeTakeFirst())) {
      await saveClaim(trx, orgId, admin.id, {
        employeeId: await employee('MLA-04'), claimDate: '2026-11-28', category: 'Mileage and parking', description: 'Own car to the Burnaby trade show and back',
        amountPaise: 0, province: 'BC', distanceKm: 118,
      });
      console.log(`${COMPANY}: mileage claim added (118 km at the CRA rate).`);
    }

    // ── A purchase requisition waiting for approval ──
    if (!(await trx.selectFrom('purchase_requisitions').select('id').where('org_id', '=', orgId).executeTakeFirst())) {
      const vendor = await trx.selectFrom('contacts').select('id').where('org_id', '=', orgId).where('kind', 'in', ['vendor', 'both']).orderBy('id').executeTakeFirstOrThrow();
      const r = await saveRequisition(trx, orgId, accountant?.id ?? admin.id, {
        branchId: branch.id, purpose: 'Pallet racking for the new bay', neededBy: '2026-12-20', vendorId: vendor.id,
        lines: [{ description: 'Pallet racking, 3 bays × 4 levels', qty: 3, estimatedRatePaise: 1_450_00 }, { description: 'Floor anchors', qty: 48, estimatedRatePaise: 2_75 }],
      });
      await submitRequisition(trx, orgId, accountant?.id ?? admin.id, r.id);
      console.log(`${COMPANY}: requisition ${r.number} submitted.`);
    }

    // ── FINTRAC: the franchisee verified, the cash logged for review ──
    const ottawa = await contact('Maple Leaf Auto Parts Ottawa');
    if (!(await trx.selectFrom('fintrac_kyc').select('id').where('org_id', '=', orgId).executeTakeFirst())) {
      await recordKyc(trx, orgId, admin.id, {
        contactId: ottawa, method: 'government_id', idType: 'drivers_licence', idNumber: 'T4521-66840-91103', issuer: 'Ontario', expiresOn: '2029-03-14', verifiedOn: '2026-11-24',
        relationship: 'Franchisee: buys parts, pays royalties', notes: 'Owner seen in person at the Ottawa store.',
      }, '2026-11-30');
      console.log(`${COMPANY}: identity verification recorded for the Ottawa franchisee.`);
    }
    if (!(await trx.selectFrom('fintrac_suspicious').select('id').where('org_id', '=', orgId).executeTakeFirst())) {
      await logSuspicious(trx, orgId, admin.id, {
        contactId: ottawa, txnDate: '2026-11-24', amountPaise: 11_000_00, description: 'Two cash payments the same afternoon, $6,000 and $5,000',
        grounds: 'Paid in two lots an hour apart rather than one; the franchisee usually pays by EFT and gave no reason for cash. Under review before deciding on a report.',
      });
      console.log(`${COMPANY}: suspicious transaction logged for review.`);
    }
  }));
}

main().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => db.destroy());
