// Give the Canadian demo company (scripts/seed-canada.ts) the stage-6 records
// (migration 147):
//
//   PIPEDA       a privacy officer; an access request from Toronto Garage,
//                extended once; a lost phone, assessed as no real risk of
//                significant harm and kept on record for 24 months
//   FINTRAC      the Ottawa franchisee pays $6,000 and $5,000 in cash on 24
//                November towards its initial fee: two receipts in one day
//                that add up to $11,000, a large cash transaction report due
//                9 December. The company is set as not a reporting entity
//                (an auto-parts business is not one), so the register is
//                shown for information.
//   marketplace  PartsHub Marketplace, a BC customer that collects the PST on
//                sales through it. No invoice is made to it here, so the
//                returns the earlier browser tests check do not change.
//   EFT          institution, transit and account numbers on three suppliers,
//                the RBC account's CPA-005 settings, and a released payment
//                batch of three bills ready for its file.
//
// The audit trail review needs nothing seeded: it reads what really happened.
//
//   npx tsx --conditions=react-server --env-file=.env.local scripts/seed-canada-stage6.ts

import { db, transaction } from '../lib/server/db';
import { withOrgMoney } from '../lib/server/money-context';
import { seal } from '../lib/server/crypto/fields';
import { setPrivacySettings, logRequest, extendRequest, logBreach, assessBreach, markBreach } from '../lib/server/services/privacy';
import { receivePayment } from '../lib/server/services/payments';
import { setFintracSettings } from '../lib/server/services/fintrac';
import { createBatch, setEftSettings, submitBatch } from '../lib/server/services/payment-batches';

const COMPANY = 'Maple Leaf Auto Parts Inc.';

async function main() {
  const org = await db.selectFrom('organizations').select(['id']).where('name', '=', COMPANY).where('country', '=', 'CA').executeTakeFirst();
  if (!org) throw new Error(`${COMPANY} is not here: run scripts/seed-canada.ts first.`);
  const orgId = Number(org.id);
  if (await db.selectFrom('payment_batches').select('id').where('org_id', '=', orgId).executeTakeFirst()) {
    console.log(`${COMPANY} already has its stage-6 records; nothing to do.`);
    return;
  }
  await withOrgMoney(orgId, () => transaction(async (trx) => {
    const branch = await trx.selectFrom('branches').select(['id']).where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirstOrThrow();
    const admin = await trx.selectFrom('users').select('id').where('org_id', '=', orgId).where('role', '=', 'admin').orderBy('id').executeTakeFirstOrThrow();
    const contact = async (name: string) => (await trx.selectFrom('contacts').select('id').where('org_id', '=', orgId).where('display_name', 'like', `${name}%`).executeTakeFirstOrThrow()).id;
    const account = async (kind: 'cash' | 'bank') => (await trx.selectFrom('bank_accounts').select('id').where('org_id', '=', orgId).where('kind', '=', kind).orderBy('id').executeTakeFirstOrThrow()).id;

    // ── PIPEDA ──
    await setPrivacySettings(trx, orgId, admin.id, { grievanceOfficer: { name: 'Jordan Leblanc', email: 'privacy@mapleleafparts.example', phone: '416-555-0142' } });
    const garage = await contact('Toronto Garage');
    const req = await logRequest(trx, orgId, admin.id, {
      subjectType: 'contact', subjectId: garage, subjectName: '', kind: 'access', receivedOn: '2026-11-20',
      details: 'Asked for every record held about their account manager, including emails.',
    });
    await extendRequest(trx, orgId, req.id, { days: 30, reason: 'The emails are in the archived mail system and must be retrieved and reviewed; the person was told on 1 December.' }, '2026-12-01');
    const breach = await logBreach(trx, orgId, admin.id, {
      discoveredAt: '2026-11-18T15:30:00Z', description: 'A sales representative\'s phone with the customer contact list was lost on the subway',
      dataAffected: 'Names, business phone numbers and emails of 62 customer contacts', peopleAffected: 62,
      measures: 'The phone was encrypted with a passcode and wiped remotely within two hours; the representative\'s passwords were reset.',
    });
    await assessBreach(trx, orgId, breach, {
      realRisk: false,
      assessment: 'Business contact details of low sensitivity; the phone was encrypted and wiped before it could be unlocked, so misuse is unlikely.',
    });
    void markBreach;

    // ── FINTRAC ──
    await setFintracSettings(trx, orgId, admin.id, 'none');
    const ottawa = await contact('Maple Leaf Auto Parts Ottawa');
    // The initial franchise fee invoice (seed-canada-stage5.ts): the franchisee's first. Its number depends on what the book already holds.
    const fee = await trx.selectFrom('invoices').select(['id']).where('org_id', '=', orgId).where('customer_id', '=', ottawa).orderBy('id').limit(1).executeTakeFirstOrThrow();
    const cash = await account('cash');
    for (const dollars of [6_000, 5_000]) {
      await receivePayment(trx, orgId, admin.id, {
        branchId: branch.id, contactId: ottawa, date: '2026-11-24', mode: 'cash', amountPaise: dollars * 100, bankAccountId: cash,
        allocations: [{ targetType: 'invoice', targetId: fee.id, amountPaise: dollars * 100 }], notes: 'Cash towards the initial franchise fee',
      });
    }

    // ── Marketplace ──
    await trx.insertInto('contacts').values({
      org_id: orgId, kind: 'customer', display_name: 'PartsHub Marketplace (BC)', legal_name: 'PartsHub Commerce Inc.', state_code: 'BC',
      gst_treatment: 'registered', currency: 'CAD', ca_marketplace_collects: 'provincial', notes: 'Online marketplace: collects and remits the BC PST on sales through it.',
    }).execute();

    // ── EFT ──
    const banks: [string, string, string][] = [
      ['Ontario Brake Supply', '000301234', '5012345'], ['Lift Rentals Ontario', '000412345', '7654321'], ['Queen Street Retail', '000220011', '0098765432'],
    ];
    for (const [name, routing, account] of banks) {
      await trx.updateTable('contacts').set({ bank_ifsc: routing, bank_account_no: seal(account), bank_account_name: null }).where('id', '=', await contact(name)).execute();
    }
    const rbc = await account('bank');
    await setEftSettings(trx, orgId, rbc, { clientNumber: '0004218765', processingCentre: '00320', shortName: 'MAPLE LEAF AUTO', longName: 'Maple Leaf Auto Parts Inc.', transactionCode: '460', lastFileNumber: 41 });
    const bill = async (no: string) => {
      const b = await trx.selectFrom('bills').select(['id', 'total', 'amount_paid']).where('org_id', '=', orgId).where('vendor_invoice_no', '=', no).executeTakeFirstOrThrow();
      return { billId: b.id, amountPaise: Math.round((Number(b.total) - Number(b.amount_paid)) * 100) };
    };
    // The forklift lease's first two rent bills (seed-canada-leases.ts): numbered LEASE-<lease id>-<period>, and the id depends on the database.
    const forklift = await trx.selectFrom('bills').select(['vendor_invoice_no']).where('org_id', '=', orgId)
      .where('vendor_id', '=', await contact('Lift Rentals Ontario')).where('vendor_invoice_no', 'like', 'LEASE-%').orderBy('id').limit(2).execute();
    if (forklift.length < 2) throw new Error('The forklift lease bills are missing: run scripts/seed-canada-leases.ts first.');
    const made = await createBatch(trx, orgId, admin.id, {
      branchId: branch.id, bankAccountId: rbc, payDate: '2026-12-04', notes: 'Supplier run: brakes and the forklift rental',
      lines: [await bill('OBS-8034'), ...(await Promise.all(forklift.map((f) => bill(f.vendor_invoice_no))))],
    });
    await submitBatch(trx, orgId, admin.id, made.id);
    console.log(`${COMPANY}: stage-6 records added (payment batch ${made.number} released).`);
  }));
}

main().then(() => db.destroy()).catch(async (e) => { console.error(e); await db.destroy(); process.exit(1); });
