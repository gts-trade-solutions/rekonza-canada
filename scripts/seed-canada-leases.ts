// Give the Canadian demo company (scripts/seed-canada.ts) leases and revenue
// recognized over time (migration 145):
//
//   a showroom    88 Queen Street East, Toronto, under IFRS 16: 48 months
//                 from 1 August 2026 at $3,800 a month in advance, discounted
//                 at 6.5% — on the balance sheet, its payments billed with HST
//   a forklift    rented for six months from 1 September 2026 at $650 a
//                 month: short-term, so rent
//   a service plan  a twelve-month fleet brake maintenance plan invoiced on
//                 1 October 2026 for $6,000, recognized month by month
//
// All brought up to 30 November 2026.
//
//   npx tsx --conditions=react-server --env-file=.env.local scripts/seed-canada-leases.ts
//
// Through the app's own services, in the company's own currency and fiscal
// year (money-context.ts). Runs once: a company that already has a lease is
// left as it is.

import { db, transaction } from '../lib/server/db';
import { withOrgMoney } from '../lib/server/money-context';
import { activateLease, runLeases, saveLease } from '../lib/server/services/leases';
import { createInvoice } from '../lib/server/services/sales';
import { createRevenueSchedule, recognizeRevenue } from '../lib/server/services/revenue-recognition';

const COMPANY = 'Maple Leaf Auto Parts Inc.';
const THROUGH = '2026-11-30';

async function main() {
  const org = await db.selectFrom('organizations').select(['id']).where('name', '=', COMPANY).where('country', '=', 'CA').executeTakeFirst();
  if (!org) throw new Error(`${COMPANY} is not here: run scripts/seed-canada.ts first.`);
  const orgId = Number(org.id);
  if (await db.selectFrom('leases').select('id').where('org_id', '=', orgId).executeTakeFirst()) {
    console.log(`${COMPANY} already has its leases; nothing to do.`);
    return;
  }

  await withOrgMoney(orgId, () => transaction(async (trx) => {
    const branch = await trx.selectFrom('branches').select(['id', 'state_code']).where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirstOrThrow();
    const vendor = async (name: string, address: string, email: string) => Number((await trx.insertInto('contacts').values({
      org_id: orgId, kind: 'vendor', display_name: name, legal_name: name, state_code: 'ON', gst_treatment: 'registered', currency: 'CAD',
      billing_address: address, billing_city: 'Toronto', billing_pincode: 'M5A1R1', billing_country: 'Canada', payment_terms: 'due_on_receipt', email,
    }).executeTakeFirstOrThrow()).insertId);

    // ── The showroom: IFRS 16, on the balance sheet ──
    const landlord = await vendor('Queen Street Retail Properties Inc.', '88 Queen Street East', 'leasing@queenstreetretail.example.ca');
    const showroom = await saveLease(trx, orgId, null, {
      branchId: branch.id, name: 'Showroom, 88 Queen Street East', lessorId: landlord, standard: 'ifrs16', classification: 'finance',
      commencement: '2026-08-01', termMonths: 48, paymentPaise: 3_800_00, frequency: 'monthly', timing: 'advance', ratePct: 6.5,
      notes: 'Option to renew for a further 36 months, not reasonably certain to be taken; not in the lease term.',
    });
    await activateLease(trx, orgId, null, showroom);

    // ── The forklift: short-term, rent ──
    const lifts = await vendor('Lift Rentals Ontario Ltd.', '1200 Dundas Street West', 'rentals@liftrentals.example.ca');
    const forklift = await saveLease(trx, orgId, null, {
      branchId: branch.id, name: 'Forklift, Toronto warehouse', lessorId: lifts, standard: 'ifrs16', classification: 'short_term',
      commencement: '2026-09-01', termMonths: 6, paymentPaise: 650_00, frequency: 'monthly', timing: 'advance', ratePct: 0,
    });
    await activateLease(trx, orgId, null, forklift);
    const run = await runLeases(trx, orgId, null, THROUGH);

    // ── The service plan: revenue over twelve months ──
    const customer = await trx.selectFrom('contacts').select(['id', 'display_name']).where('org_id', '=', orgId).where('kind', 'in', ['customer', 'both'])
      .where('state_code', '=', branch.state_code).orderBy('id').executeTakeFirstOrThrow();
    const inv = await createInvoice(trx, orgId, null, {
      branchId: branch.id, customerId: customer.id, date: '2026-10-01', dueDate: '2026-10-31', status: 'approved',
      lines: [{ description: 'Fleet brake maintenance plan, 12 months (October 2026 to September 2027)', qty: 1, ratePaise: 6_000_00 }],
    });
    const line = await trx.selectFrom('invoice_lines').select('id').where('invoice_id', '=', inv.id).executeTakeFirstOrThrow();
    await createRevenueSchedule(trx, orgId, null, { invoiceLineId: Number(line.id), startDate: '2026-10-01', endDate: '2027-09-30' });
    const rec = await recognizeRevenue(trx, orgId, null, THROUGH);

    console.log(`${COMPANY}: showroom and forklift leases (${run.bills.length} bills, ${run.entries} period entries), `
      + `a service plan to ${customer.display_name} on ${inv.number} (${rec.entries} months recognized), up to ${THROUGH}.`);
  }));
}

main().then(() => db.destroy()).catch(async (e) => { console.error(e); await db.destroy(); process.exit(1); });
