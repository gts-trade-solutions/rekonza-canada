// Seed a Canadian demo company (migration 140): Maple Leaf Auto Parts Inc.,
// Toronto, Ontario, registered for the GST/HST, Quebec's QST and British
// Columbia's PST, filing quarterly. It has its own sign-in, because the Indian
// demo book is shared and cannot open other companies:
//   canada.demo@example.com / Rekonza@2026 (an example address, not a mailbox).
//
//   npx tsx --conditions=react-server --env-file=.env.local scripts/seed-canada.ts
//
// Everything goes through the app's own services, so every invoice, bill and
// expense is taxed and posted exactly as the screens would: HST to an Ontario
// customer, GST + QST to Quebec, GST + PST to British Columbia, GST alone to
// Alberta, HST 14% to Nova Scotia, nothing on an export to the United States.
// Runs in one transaction; a second run finds the company and leaves it.

import { db, transaction } from '../lib/server/db';
import { bootstrap } from '../lib/server/seed/bootstrap';
import { accountIds, CODE } from '../lib/server/ledger/chart-of-accounts';
import { postEntry, verifyLedgerBalances } from '../lib/server/ledger/posting';
import { createInvoice } from '../lib/server/services/sales';
import { createBill, createExpense } from '../lib/server/services/purchases';
import { createCreditNote } from '../lib/server/services/sales-documents';
import { createBankAccount } from '../lib/server/services/banking';

const NAME = 'Maple Leaf Auto Parts Inc.';
const ADMIN = process.env.SEED_ADMIN_EMAIL || 'canada.demo@example.com';
const PASSWORD = process.env.DEMO_PASSWORD || 'Rekonza@2026';

async function main() {
  const exists = await db.selectFrom('organizations').select(['id']).where('name', '=', NAME).where('country', '=', 'CA').executeTakeFirst();
  if (exists) {
    console.log(`${NAME} is already here (company ${exists.id}); nothing to do.`);
    return;
  }

  const orgId = await transaction(async (trx) => {
    const created = await bootstrap(trx, {
      minimal: true,
      org: {
        name: NAME, email: 'accounts@mapleleafauto.example.ca', phone: '+1 416 555 0142', country: 'CA', gstRegistrationType: 'regular',
        provincialRegistrations: { QC: '1234567890TQ0001', BC: 'PST-1234-5678' }, filingFrequency: 'quarterly',
      },
      branch: { name: 'Toronto', stateCode: 'ON', gstin: '123456782RT0001', address: '220 King Street West', city: 'Toronto', pincode: 'M5H1K4' },
      admin: { name: 'Maple Leaf Admin', email: ADMIN, password: PASSWORD },
    });
    const orgId = created.orgId;
    const branchId = Object.values(created.branches)[0];
    await trx.updateTable('organizations').set({ legal_name: NAME, address: '220 King Street West, Toronto ON M5H 1K4', books_start_date: '2026-07-01' }).where('id', '=', orgId).execute();
    const acc = await accountIds(trx, orgId);

    const contact = async (kind: 'customer' | 'vendor', name: string, state: string, opts: { bn?: string; treatment?: string; city?: string; postal?: string; terms?: string } = {}) =>
      Number((await trx.insertInto('contacts').values({
        org_id: orgId, kind, display_name: name, legal_name: name, state_code: state, gst_treatment: (opts.treatment ?? 'registered') as never,
        gstin: opts.bn ?? null, currency: 'CAD', billing_city: opts.city ?? null, billing_pincode: opts.postal ?? null,
        billing_country: state === '96' ? 'United States' : 'Canada', payment_terms: opts.terms ?? 'net_30',
        email: `${name.toLowerCase().replace(/[^a-z]+/g, '.').replace(/^\.|\.$/g, '')}@example.com`,
      }).executeTakeFirstOrThrow()).insertId);
    const c = {
      toronto: await contact('customer', 'Toronto Garage Ltd', 'ON', { bn: '873452611RT0001', city: 'Toronto', postal: 'M4M1A1' }),
      laval: await contact('customer', 'Garage Laval Inc.', 'QC', { bn: '812345673RT0001', city: 'Laval', postal: 'H7N1A1' }),
      burnaby: await contact('customer', 'Burnaby Auto Service', 'BC', { bn: '845671239RT0001', city: 'Burnaby', postal: 'V5H2E2' }),
      calgary: await contact('customer', 'Calgary Fleet Services', 'AB', { bn: '856712348RT0001', city: 'Calgary', postal: 'T2P1J9' }),
      halifax: await contact('customer', 'Halifax Marine Supply', 'NS', { bn: '867123459RT0001', city: 'Halifax', postal: 'B3J1A1' }),
      detroit: await contact('customer', 'Detroit Parts LLC', '96', { treatment: 'overseas', city: 'Detroit' }),
    };
    const v = {
      brake: await contact('vendor', 'Ontario Brake Supply Co.', 'ON', { bn: '878912345RT0001', city: 'Mississauga', postal: 'L5B1M2' }),
      tools: await contact('vendor', 'Ohio Tool Works Inc.', '96', { treatment: 'overseas', city: 'Columbus' }),
      hydro: await contact('vendor', 'Toronto Hydro', 'ON', { bn: '864512378RT0001', city: 'Toronto', postal: 'M5B1A1' }),
    };
    const item = async (name: string, kind: 'goods' | 'service', price: string, cost: string, pstExempt = false) =>
      Number((await trx.insertInto('items').values({
        org_id: orgId, kind, name, sku: name.toUpperCase().replace(/[^A-Z]+/g, '-').slice(0, 20), uqc: kind === 'service' ? 'HRS' : 'NOS',
        sale_price: price, purchase_price: cost, gst_rate_pct: 0, tax_pref: 'taxable', pst_exempt: pstExempt ? 1 : 0,
        sale_account_id: acc[kind === 'service' ? CODE.SERVICE_INCOME : CODE.SALES], purchase_account_id: acc[CODE.PURCHASES],
      }).executeTakeFirstOrThrow()).insertId);
    const i = {
      pads: await item('Ceramic brake pad set', 'goods', '120.0000', '64.0000'),
      rotor: await item('Vented brake rotor', 'goods', '85.0000', '41.0000'),
      caliper: await item('Remanufactured caliper', 'goods', '160.0000', '88.0000'),
      labour: await item('Brake service labour', 'service', '95.0000', '0.0000', true),
    };

    const bank = await createBankAccount(trx, orgId, null, { kind: 'bank', name: 'RBC Business Chequing', bankName: 'Royal Bank of Canada', accountLast4: '4410' });
    const bankLedger = (await trx.selectFrom('bank_accounts').select(['ledger_account_id']).where('id', '=', bank.id).executeTakeFirstOrThrow()).ledger_account_id;
    await postEntry(trx, {
      orgId, branchId, date: '2026-07-01', memo: 'Shares issued for cash', sourceType: 'manual', userId: null,
      lines: [{ accountId: bankLedger, debit: 250_000_00 }, { accountId: acc[CODE.CAPITAL], credit: 250_000_00 }],
    });

    const sell = (customerId: number, date: string, lines: { itemId: number; qty: number }[]) =>
      createInvoice(trx, orgId, null, { branchId, customerId, date, dueDate: date, status: 'approved', lines });
    const buy = (vendorId: number, no: string, date: string, lines: { itemId: number; qty: number }[]) =>
      createBill(trx, orgId, null, { branchId, vendorId, vendorInvoiceNo: no, date, dueDate: date, lines });

    // Q3 2026 (July to September).
    await buy(v.brake, 'OBS-7781', '2026-07-08', [{ itemId: i.pads, qty: 60 }, { itemId: i.rotor, qty: 40 }]);
    await buy(v.tools, 'OTW-2210', '2026-07-15', [{ itemId: i.caliper, qty: 20 }]);
    await sell(c.toronto, '2026-07-20', [{ itemId: i.pads, qty: 8 }, { itemId: i.labour, qty: 6 }]);
    await sell(c.laval, '2026-08-04', [{ itemId: i.pads, qty: 10 }, { itemId: i.rotor, qty: 6 }]);
    await sell(c.burnaby, '2026-08-19', [{ itemId: i.rotor, qty: 12 }, { itemId: i.labour, qty: 4 }]);
    await sell(c.calgary, '2026-09-02', [{ itemId: i.caliper, qty: 5 }, { itemId: i.pads, qty: 6 }]);
    await sell(c.detroit, '2026-09-16', [{ itemId: i.caliper, qty: 8 }]);
    await createExpense(trx, orgId, null, { branchId, date: '2026-09-30', accountId: acc[CODE.UTILITIES], paidThroughBankAccountId: bank.id, amountPaise: 1_356_00, gstRatePct: 13, vendorId: v.hydro, notes: 'Hydro, September' });
    // Q4 2026 (October to date).
    await buy(v.brake, 'OBS-8034', '2026-10-06', [{ itemId: i.pads, qty: 50 }, { itemId: i.caliper, qty: 10 }]);
    const laval = await sell(c.laval, '2026-10-14', [{ itemId: i.caliper, qty: 6 }, { itemId: i.labour, qty: 3 }]);
    await sell(c.halifax, '2026-10-21', [{ itemId: i.pads, qty: 12 }, { itemId: i.rotor, qty: 12 }]);
    await sell(c.toronto, '2026-11-03', [{ itemId: i.rotor, qty: 10 }, { itemId: i.labour, qty: 8 }]);
    await sell(c.burnaby, '2026-11-12', [{ itemId: i.pads, qty: 15 }]);
    await sell(c.detroit, '2026-11-24', [{ itemId: i.pads, qty: 20 }, { itemId: i.rotor, qty: 20 }]);
    await createCreditNote(trx, orgId, null, {
      branchId, customerId: c.laval, date: '2026-11-18', reason: 'One caliper returned, faulty', againstInvoiceId: laval.id,
      lines: [{ itemId: i.caliper, qty: 1 }],
    });
    await createExpense(trx, orgId, null, { branchId, date: '2026-10-31', accountId: acc[CODE.UTILITIES], paidThroughBankAccountId: bank.id, amountPaise: 1_243_00, gstRatePct: 13, vendorId: v.hydro, notes: 'Hydro, October' });
    await createExpense(trx, orgId, null, { branchId, date: '2026-11-30', accountId: acc[CODE.UTILITIES], paidThroughBankAccountId: bank.id, amountPaise: 1_299_50, gstRatePct: 13, vendorId: v.hydro, notes: 'Hydro, November' });
    return orgId;
  });

  const check = await transaction((trx) => verifyLedgerBalances(trx, orgId));
  console.log(`${NAME} seeded as company ${orgId}, owned by ${ADMIN}. Ledger balanced: ${check.balanced} (${check.unbalancedEntries} unbalanced entries).`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => db.destroy());
