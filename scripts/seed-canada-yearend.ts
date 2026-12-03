// Give the Canadian demo company (scripts/seed-canada.ts) what its year-end
// returns report (migrations 142, 143):
//
//   fixed assets   warehouse shelving (CCA class 8), laptops (class 50) and a
//                  delivery van (class 10), bought in July and August 2026
//   a non-resident its Toronto warehouse is rented from a US landlord: $6,500
//                  a month from July, with 25% Part XIII tax held back, and
//                  the tax remitted for July to October
//   a subcontractor  the contractor who installed the racking, flagged for the
//                  T5018 (which this business, a distributor, does not file)
//
//   npx tsx --conditions=react-server --env-file=.env.local scripts/seed-canada-yearend.ts
//
// Through the app's own services. Runs once: a company that already has fixed
// assets is left as it is.

import { db, transaction } from '../lib/server/db';
import { accountIds, CODE } from '../lib/server/ledger/chart-of-accounts';
import { addAsset, ensureAssetClasses, listAssetClasses } from '../lib/server/services/fixed-assets';
import { createBill } from '../lib/server/services/purchases';
import { remitNr4 } from '../lib/server/reports/canada-t2';

const COMPANY = 'Maple Leaf Auto Parts Inc.';

async function main() {
  const org = await db.selectFrom('organizations').select(['id']).where('name', '=', COMPANY).where('country', '=', 'CA').executeTakeFirst();
  if (!org) throw new Error(`${COMPANY} is not here: run scripts/seed-canada.ts first.`);
  const orgId = Number(org.id);
  const has = await db.selectFrom('fixed_assets').select('id').where('org_id', '=', orgId).executeTakeFirst();
  if (has) { console.log(`${COMPANY} already has its year-end data; nothing to do.`); return; }

  await transaction(async (trx) => {
    const branch = await trx.selectFrom('branches').select('id').where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirstOrThrow();
    const bank = await trx.selectFrom('bank_accounts').select(['id', 'ledger_account_id']).where('org_id', '=', orgId).where('kind', '=', 'bank').orderBy('id').executeTakeFirstOrThrow();
    const acc = await accountIds(trx, orgId);

    // ── Fixed assets ──
    await ensureAssetClasses(trx, orgId);
    const classes = await listAssetClasses(trx, orgId);
    // By the ledger account a class is kept in: its name is the company's to change.
    const cls = (code: string) => {
      const c = classes.find((x) => x.accountId === String(acc[code]));
      if (!c) throw new Error(`No asset class is kept in account ${code}.`);
      return Number(c.id);
    };
    const asset = (name: string, classId: number, dollars: number, on: string) => addAsset(trx, orgId, null, {
      branchId: branch.id, classId, name, acquiredOn: on, putToUseOn: on, costPaise: dollars * 100, source: { kind: 'paid', fromAccountId: bank.ledger_account_id },
    });
    await asset('Warehouse pallet racking', cls(CODE.FIXED_ASSETS), 18_000, '2026-07-10');
    await asset('Ford Transit delivery van', cls(CODE.VEHICLES), 42_000, '2026-07-20');
    await asset('Office laptops (4)', cls(CODE.COMPUTERS), 6_400, '2026-08-03');

    // ── A non-resident landlord: rent with Part XIII tax held back ──
    const landlord = Number((await trx.insertInto('contacts').values({
      org_id: orgId, kind: 'vendor', display_name: 'Great Lakes Property Holdings LLC', legal_name: 'Great Lakes Property Holdings LLC',
      state_code: '96', gst_treatment: 'overseas', country: 'US', currency: 'CAD', billing_address: '400 Renaissance Center', billing_city: 'Detroit',
      billing_country: 'United States', payment_terms: 'net_15', ca_nr4_code: '13', ca_nr4_rate: '25.000', ca_recipient_type: 3,
      email: 'leasing@greatlakesproperty.example.com',
    }).executeTakeFirstOrThrow()).insertId);
    for (const month of ['07', '08', '09', '10', '11']) {
      await createBill(trx, orgId, null, {
        branchId: branch.id, vendorId: landlord, vendorInvoiceNo: `GLP-2026-${month}`, date: `2026-${month}-01`, dueDate: `2026-${month}-15`,
        lines: [{ accountId: acc[CODE.RENT], description: `Warehouse rent, 220 King Street West, 2026-${month}`, qty: 1, ratePaise: 6_500_00 }],
      });
    }
    for (const month of ['07', '08', '09', '10']) {
      const paidOn = new Date(Date.UTC(2026, Number(month), 12)).toISOString().slice(0, 10);
      await remitNr4(trx, orgId, null, { period: `2026-${month}`, bankAccountId: bank.id, paidOn, reference: `NR ${month}` });
    }
    await trx.updateTable('organizations').set({ ca_nr_account: 'NRA482915' }).where('id', '=', orgId).execute();

    // ── A construction subcontractor, flagged for the T5018 ──
    const contractor = Number((await trx.insertInto('contacts').values({
      org_id: orgId, kind: 'vendor', display_name: 'Northern Build Contracting Ltd', legal_name: 'Northern Build Contracting Ltd', state_code: 'ON',
      gst_treatment: 'registered', gstin: '889912345RT0001', currency: 'CAD', billing_address: '75 Industrial Road', billing_city: 'Vaughan',
      billing_pincode: 'L4K2T7', billing_country: 'Canada', payment_terms: 'net_30', ca_t5018: 1, email: 'office@northernbuild.example.ca',
    }).executeTakeFirstOrThrow()).insertId);
    await createBill(trx, orgId, null, {
      branchId: branch.id, vendorId: contractor, vendorInvoiceNo: 'NBC-3391', date: '2026-07-08', dueDate: '2026-08-07',
      lines: [{ accountId: acc[CODE.PROFESSIONAL], description: 'Racking installation and floor anchoring', qty: 1, ratePaise: 8_400_00 }],
    });
  });
  console.log(`${COMPANY}: three fixed assets, five months of rent to a non-resident landlord (Part XIII remitted to October), one T5018 subcontractor.`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => db.destroy());
