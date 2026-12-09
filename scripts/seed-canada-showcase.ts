// Fill the Canadian demo company's empty screens (Maple Leaf Auto Parts Inc.,
// scripts/seed-canada.ts and the stage seeds), each part only once, so every
// screen a visitor opens has something in it:
//
//   demo        the company is the demo book (organizations.is_demo): it sends
//               no email, sells nothing, and its AI assistant answers (the
//               stand-in where the server has no AI provider)
//   users       Demo User 2 and 3 (accountants) where they are missing
//   claims      Demo User 3 is Emily Wong: My Expense Claims shows her claims
//   items       twelve more parts and two services, every pack with an EAN-13
//               barcode (GS1 Canada 755), so Scan Item finds them
//   contacts    four more customers and two more vendors across the provinces
//   orders      three sales orders; three purchase orders: one part-received,
//               one waiting for approval under a $5,000 rule, one draft
//   recurring   a monthly service plan and a quarterly parts supply (not run)
//   project     Calgary Fleet's brake programme, with time logged
//   budgets     the 2026 budget for income and the main costs
//   cost centres  Toronto Warehouse, Sales East, Sales West, with their heads
//   marketplace an Amazon-style settlement from PartsHub (BC), 1–4 December:
//               three orders invoiced, fees, the net in the bank on the 7th
//   tags        Region (East / West / Export) on every invoice
//   PAD         Toronto Garage's business PAD agreement and bank account, and
//               a draft batch collecting one of its invoices
//   documents   PDF scans attached to a bill and an expense
//   payments    three suppliers paid: Ontario Brake Supply by cheque (so a
//               cheque prints), Northern Build Contracting by EFT and Ohio
//               Tool Works by wire
//
// Only the marketplace settlement (December 2026, inside Q4) and the three
// supplier payments (November and December) post to the ledger. Everything
// else is orders, plans and settings.
//
//   npx tsx --conditions=react-server --env-file=.env.local scripts/seed-canada-showcase.ts

import { db, transaction, type Trx } from '../lib/server/db';
import { withOrgMoney } from '../lib/server/money-context';
import { accountIds, CODE } from '../lib/server/ledger/chart-of-accounts';
import { hashPassword } from '../lib/server/auth/password';
import { seal } from '../lib/server/crypto/fields';
import { withCheckDigit } from '../lib/barcode';
import { pdfTable } from '../lib/pdf';
import { createSalesOrder } from '../lib/server/services/sales-documents';
import { createPurchaseOrder } from '../lib/server/services/purchase-documents';
import { receiveFromPurchaseOrder } from '../lib/server/services/order-flow';
import { saveRule } from '../lib/server/services/approvals';
import { logTime, saveProject } from '../lib/server/services/projects';
import { saveCostCentre } from '../lib/server/services/cost-centres';
import { saveTag, setTags } from '../lib/server/services/reporting-tags';
import { bookSettlement } from '../lib/server/services/marketplace-settlements';
import { createPadBatch } from '../lib/server/services/pad-collections';
import { attachFile } from '../lib/server/files/attachments';
import { makePayment } from '../lib/server/services/payments';
import { toPaiseFromSql } from '../lib/server/money-sql';

const COMPANY = 'Maple Leaf Auto Parts Inc.';
const PASSWORD = 'Rekonza@2026';
const say = (s: string) => console.log(`${COMPANY}: ${s}`);

async function main() {
  const org = await db.selectFrom('organizations').select(['id', 'is_demo']).where('name', '=', COMPANY).where('country', '=', 'CA').executeTakeFirst();
  if (!org) throw new Error(`${COMPANY} is not here: run scripts/seed-canada.ts first.`);
  const orgId = Number(org.id);

  // Each part in its own transaction, in the company's own currency and year: one that fails leaves the others standing.
  const part = async (name: string, fn: (trx: Trx) => Promise<string | null>) => {
    try {
      const done = await withOrgMoney(orgId, () => transaction(fn));
      if (done) say(done);
    } catch (err) {
      console.error(`${COMPANY}: ${name} not done: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  };

  const branch = async (trx: Trx) => (await trx.selectFrom('branches').select('id').where('org_id', '=', orgId).orderBy('is_primary', 'desc').executeTakeFirstOrThrow()).id;
  const admin = async (trx: Trx) => (await trx.selectFrom('users').select('id').where('org_id', '=', orgId).where('role', '=', 'admin').orderBy('id').executeTakeFirstOrThrow()).id;
  const userByEmail = async (trx: Trx, email: string) => (await trx.selectFrom('users').select('id').where('org_id', '=', orgId).where('email', '=', email).executeTakeFirst())?.id ?? null;
  const contactId = async (trx: Trx, name: string) => (await trx.selectFrom('contacts').select('id').where('org_id', '=', orgId).where('display_name', 'like', `${name}%`).executeTakeFirstOrThrow()).id;
  const itemId = async (trx: Trx, sku: string) => (await trx.selectFrom('items').select('id').where('org_id', '=', orgId).where('sku', '=', sku).executeTakeFirstOrThrow()).id;
  const bankId = async (trx: Trx) => (await trx.selectFrom('bank_accounts').select('id').where('org_id', '=', orgId).where('kind', '=', 'bank').orderBy('id').executeTakeFirstOrThrow()).id;

  await part('demo flag', async (trx) => {
    if (org.is_demo) return null;
    await trx.updateTable('organizations').set({ is_demo: 1 }).where('id', '=', orgId).execute();
    return 'marked as the demo book (no email out, nothing sold, the AI assistant answers).';
  });

  await part('users', async (trx) => {
    let made = 0;
    for (const [email, name] of [['canada.demo2@example.com', 'Demo User 2'], ['canada.demo3@example.com', 'Demo User 3']] as const) {
      if (await userByEmail(trx, email)) continue;
      if (await trx.selectFrom('users').select('id').where('email', '=', email).executeTakeFirst()) continue;
      await trx.insertInto('users').values({ org_id: orgId, name, email, role: 'accountant', password_hash: await hashPassword(PASSWORD), sees_all_records: 1, is_active: 1 }).execute();
      made++;
    }
    return made ? `${made} demo user(s) added (password ${PASSWORD}).` : null;
  });

  // The landing page's demo door offers four roles (app/login/page.tsx); each
  // opens this book once it has someone in that role (app/api/auth/demo).
  await part('demo roles', async (trx) => {
    let made = 0;
    const home = await branch(trx);
    for (const [email, name, role, seesAll] of [
      ['canada.sales@example.com', 'Demo Sales', 'sales', 0],
      ['canada.viewer@example.com', 'Demo Viewer', 'viewer', 1],
    ] as const) {
      if (await userByEmail(trx, email)) continue;
      if (await trx.selectFrom('users').select('id').where('email', '=', email).executeTakeFirst()) continue;
      await trx.insertInto('users').values({ org_id: orgId, name, email, role, home_branch_id: home, password_hash: await hashPassword(PASSWORD), sees_all_records: seesAll, is_active: 1 }).execute();
      made++;
    }
    return made ? `${made} demo role user(s) added: sales and viewer (password ${PASSWORD}).` : null;
  });

  // Payments Made was empty: three suppliers paid in full, each the Canadian way.
  await part('payments', async (trx) => {
    const made = await trx.selectFrom('payments').select('id').where('org_id', '=', orgId).where('kind', '=', 'made').executeTakeFirst();
    if (made) return null;
    const bank = await bankId(trx);
    const user = await admin(trx);
    const paid: string[] = [];
    for (const [vendor, mode, reference, date] of [
      ['Ontario Brake Supply', 'cheque', '000187', '2026-11-20'],
      ['Northern Build Contracting', 'eft', 'EFT-1126', '2026-11-26'],
      ['Ohio Tool Works', 'wire', 'WIRE-20261203', '2026-12-03'],
    ] as const) {
      const bill = await trx.selectFrom('bills as b').innerJoin('contacts as c', 'c.id', 'b.vendor_id')
        .select(['b.id', 'b.branch_id', 'b.vendor_id', 'b.total', 'b.amount_paid', 'b.bill_date'])
        .where('b.org_id', '=', orgId).where('c.display_name', 'like', `${vendor}%`)
        .where('b.status', 'in', ['open', 'overdue', 'partially_paid']).where('b.tds_section', 'is', null)
        .orderBy('b.bill_date').executeTakeFirst();
      if (!bill) continue;
      const due = toPaiseFromSql(bill.total) - toPaiseFromSql(bill.amount_paid);
      if (due <= 0) continue;
      await makePayment(trx, orgId, user, {
        branchId: bill.branch_id, contactId: bill.vendor_id, date: String(bill.bill_date) > date ? String(bill.bill_date) : date,
        mode, amountPaise: due, bankAccountId: bank, reference,
        allocations: [{ targetType: 'bill', targetId: bill.id, amountPaise: due }],
      });
      paid.push(`${vendor} by ${mode === 'eft' ? 'EFT' : mode}`);
    }
    return paid.length ? `suppliers paid: ${paid.join(', ')}.` : null;
  });

  await part('claims link', async (trx) => {
    const emily = await trx.selectFrom('employees').select(['id', 'email']).where('org_id', '=', orgId).where('code', '=', 'MLA-04').executeTakeFirst();
    if (!emily || emily.email) return null;
    await trx.updateTable('employees').set({ email: 'canada.demo3@example.com' }).where('id', '=', emily.id).execute();
    return 'Demo User 3 is Emily Wong: My Expense Claims shows her claims.';
  });

  await part('items', async (trx) => {
    const acc = await accountIds(trx, orgId);
    const ean = (n: number) => withCheckDigit(`75512340${String(n).padStart(4, '0')}`);
    let tagged = 0, added = 0;
    // The first three parts get their barcodes too.
    const existing = await trx.selectFrom('items').select(['id', 'ean', 'kind']).where('org_id', '=', orgId).where('kind', '=', 'goods').orderBy('id').execute();
    for (const [k, it] of existing.slice(0, 3).entries()) {
      if (it.ean) continue;
      await trx.updateTable('items').set({ ean: ean(k + 1) }).where('id', '=', it.id).execute();
      tagged++;
    }
    const NEW: [sku: string, name: string, kind: 'goods' | 'service', price: number, cost: number, pstExempt?: boolean][] = [
      ['BF-DOT4-1L', 'Brake fluid DOT 4, 1 L', 'goods', 18, 9],
      ['WB-22', 'Wiper blade 22"', 'goods', 24, 11],
      ['CAF-200', 'Cabin air filter', 'goods', 32, 14],
      ['EAF-310', 'Engine air filter', 'goods', 38, 17],
      ['OIL-5W30-5L', 'Synthetic oil 5W-30, 5 L', 'goods', 54, 31],
      ['OF-M20', 'Oil filter, M20 thread', 'goods', 12, 5],
      ['SP-IR-4', 'Iridium spark plugs (4-pack)', 'goods', 68, 36],
      ['BAT-24F', 'Battery, group 24F', 'goods', 189, 118],
      ['BLB-H11-2', 'Headlight bulb H11 (pair)', 'goods', 29, 13],
      ['BELT-6PK', 'Serpentine belt 6PK', 'goods', 46, 21],
      ['HUB-FR', 'Front wheel bearing hub', 'goods', 142, 79],
      ['TYR-W-205', 'Winter tyre 205/55 R16', 'goods', 165, 104],
      ['SVC-ALIGN', 'Wheel alignment', 'service', 120, 0, true],
      ['SVC-TIRE', 'Seasonal tyre changeover', 'service', 80, 0, true],
    ];
    let n = 4;
    for (const [sku, name, kind, price, cost, pstExempt] of NEW) {
      const code = kind === 'goods' ? ean(n++) : null;
      if (await trx.selectFrom('items').select('id').where('org_id', '=', orgId).where('sku', '=', sku).executeTakeFirst()) continue;
      await trx.insertInto('items').values({
        org_id: orgId, kind, name, sku, ean: code, uqc: kind === 'service' ? 'HRS' : 'NOS',
        sale_price: price.toFixed(4), purchase_price: cost.toFixed(4), gst_rate_pct: 0, tax_pref: 'taxable', pst_exempt: pstExempt ? 1 : 0,
        sale_account_id: acc[kind === 'service' ? CODE.SERVICE_INCOME : CODE.SALES], purchase_account_id: acc[CODE.PURCHASES],
      }).execute();
      added++;
    }
    return added || tagged ? `${added} item(s) added, ${tagged} barcode(s) put on the first parts.` : null;
  });

  await part('contacts', async (trx) => {
    const C: [kind: 'customer' | 'vendor', name: string, prov: string, bn: string, city: string, postal: string][] = [
      ['customer', 'Montreal Taxi Coop', 'QC', '823456781RT0001', 'Montréal', 'H2X1Y4'],
      ['customer', 'Winnipeg Courier Co.', 'MB', '834567892RT0001', 'Winnipeg', 'R3C0V8'],
      ['customer', 'Regina Farm Equipment Ltd', 'SK', '845678903RT0001', 'Regina', 'S4P3Y2'],
      ["customer", "St. John's Auto Body", 'NL', '856789014RT0001', "St. John's", 'A1C5M2'],
      ['vendor', 'Quebec Lubricants Inc.', 'QC', '867890125RT0001', 'Québec', 'G1R4P5'],
      ['vendor', 'Vancouver Battery Distributors', 'BC', '878901236RT0001', 'Vancouver', 'V6B1A1'],
    ];
    let added = 0;
    for (const [kind, name, prov, bn, city, postal] of C) {
      if (await trx.selectFrom('contacts').select('id').where('org_id', '=', orgId).where('display_name', '=', name).executeTakeFirst()) continue;
      await trx.insertInto('contacts').values({
        org_id: orgId, kind, display_name: name, legal_name: name, state_code: prov, gst_treatment: 'registered', gstin: bn, currency: 'CAD',
        billing_city: city, billing_pincode: postal, billing_country: 'Canada', payment_terms: 'net_30',
        email: `accounts@${name.toLowerCase().replace(/[^a-z]+/g, '-').replace(/^-|-$/g, '')}.example.com`,
      }).execute();
      added++;
    }
    return added ? `${added} contact(s) added.` : null;
  });

  await part('sales orders', async (trx) => {
    if (await trx.selectFrom('sales_orders').select('id').where('org_id', '=', orgId).executeTakeFirst()) return null;
    const b = await branch(trx);
    const so = (customer: string, date: string, ship: string, lines: { sku: string; qty: number }[], status: 'open' | 'draft', ref: string) => async () => createSalesOrder(trx, orgId, null, {
      branchId: b, customerId: await contactId(trx, customer), date, expectedShipDate: ship, status, referenceNumber: ref,
      lines: await Promise.all(lines.map(async (l) => ({ itemId: await itemId(trx, l.sku), qty: l.qty }))),
    });
    await (await so('Calgary Fleet Services', '2026-12-01', '2026-12-10', [{ sku: 'BAT-24F', qty: 6 }, { sku: 'TYR-W-205', qty: 16 }], 'open', 'CFS-PO-4471'))();
    await (await so('Winnipeg Courier Co.', '2026-12-03', '2026-12-17', [{ sku: 'OIL-5W30-5L', qty: 24 }, { sku: 'OF-M20', qty: 24 }, { sku: 'SVC-TIRE', qty: 12 }], 'draft', 'WCC-118'))();
    await (await so('Halifax Marine Supply', '2026-12-04', '2026-12-12', [{ sku: 'BLB-H11-2', qty: 20 }, { sku: 'WB-22', qty: 30 }], 'open', 'HMS-2207'))();
    return '3 sales orders added.';
  });

  await part('purchase orders', async (trx) => {
    // Its own orders, by their vendor: a test may have left other orders behind.
    const lubesVendor = await contactId(trx, 'Quebec Lubricants');
    if (await trx.selectFrom('purchase_orders').select('id').where('org_id', '=', orgId).where('vendor_id', '=', lubesVendor).executeTakeFirst()) return null;
    const b = await branch(trx);
    const me = await admin(trx);
    const maker = (await userByEmail(trx, 'canada.demo2@example.com')) ?? me;
    // Orders of $5,000 and more go to an accountant, then an admin (migration 171).
    if (!(await trx.selectFrom('approval_rules').select('id').where('org_id', '=', orgId).where('document_type', '=', 'purchase_order').executeTakeFirst())) {
      await saveRule(trx, orgId, { documentType: 'purchase_order', thresholdPaise: 5_000_00, approverRole: 'accountant', steps: ['admin'], isActive: true });
    }
    const lines = async (l: { sku: string; qty: number }[]) => Promise.all(l.map(async (x) => ({ itemId: await itemId(trx, x.sku), qty: x.qty })));
    const brakes = await createPurchaseOrder(trx, orgId, me, {
      branchId: b, vendorId: await contactId(trx, 'Ontario Brake Supply'), date: '2026-11-25', expectedDate: '2026-12-09', status: 'open',
      lines: await lines([{ sku: 'BF-DOT4-1L', qty: 48 }, { sku: 'HUB-FR', qty: 10 }, { sku: 'BELT-6PK', qty: 20 }]),
    });
    // Half the brake fluid and all the hubs have come in; the belts are still to come.
    const poLines = await trx.selectFrom('purchase_order_lines').select(['id', 'line_no', 'qty']).where('purchase_order_id', '=', brakes.id).orderBy('line_no').execute();
    await receiveFromPurchaseOrder(trx, orgId, me, brakes.id, {
      date: '2026-12-02', vendorChallanNo: 'OBS-DN-5512', lines: [{ lineId: poLines[0].id, qty: 24 }, { lineId: poLines[1].id, qty: 10 }],
    });
    const lubes = await createPurchaseOrder(trx, orgId, maker, {
      branchId: b, vendorId: await contactId(trx, 'Quebec Lubricants'), date: '2026-12-04', expectedDate: '2026-12-18', status: 'open',
      notes: 'Winter stock: synthetic oil and filters for the courier and taxi fleets',
      lines: await lines([{ sku: 'OIL-5W30-5L', qty: 160 }, { sku: 'OF-M20', qty: 120 }]),
    });
    await createPurchaseOrder(trx, orgId, me, {
      branchId: b, vendorId: await contactId(trx, 'Vancouver Battery'), date: '2026-12-05', expectedDate: '2026-12-20', status: 'draft',
      lines: await lines([{ sku: 'BAT-24F', qty: 10 }]),
    });
    return `3 purchase orders added (one part-received, ${lubes.heldForApproval ? 'one waiting for approval' : 'one open'}, one draft).`;
  });

  await part('recurring', async (trx) => {
    if (await trx.selectFrom('recurring_invoices').select('id').where('org_id', '=', orgId).executeTakeFirst()) return null;
    const b = await branch(trx);
    const P: [name: string, customer: string, freq: 'monthly' | 'quarterly', next: string, sku: string, qty: number, rate: number, gst: number][] = [
      ['Monthly fleet maintenance plan', 'Calgary Fleet Services', 'monthly', '2027-01-01', 'SVC-ALIGN', 4, 120, 5],
      ['Quarterly brake parts supply', 'Toronto Garage Ltd', 'quarterly', '2027-01-15', 'BF-DOT4-1L', 24, 18, 13],
    ];
    for (const [name, customer, freq, next, sku, qty, rate, gst] of P) {
      await trx.insertInto('recurring_invoices').values({
        org_id: orgId, branch_id: b, profile_name: name, customer_id: await contactId(trx, customer), frequency: freq, start_date: next, next_run: next,
        payment_terms: 'net_30', template: JSON.stringify([{ itemId: await itemId(trx, sku), description: null, qty, ratePaise: rate * 100, gstRatePct: gst, hsnSac: null }]),
        auto_send: 0, auto_run: 0, is_active: 1,
      } as never).execute();
    }
    return '2 recurring invoice profiles added (next runs in January).';
  });

  await part('project', async (trx) => {
    if (await trx.selectFrom('projects').select('id').where('org_id', '=', orgId).executeTakeFirst()) return null;
    const me = await admin(trx);
    const u2 = (await userByEmail(trx, 'canada.demo2@example.com')) ?? me;
    const u3 = (await userByEmail(trx, 'canada.demo3@example.com')) ?? me;
    const id = await saveProject(trx, orgId, me, {
      customerId: await contactId(trx, 'Calgary Fleet Services'), name: 'Calgary Fleet: winter brake programme', code: 'CFS-WBP',
      description: 'Brake inspection and repair across the 40-truck fleet before winter.', billingMethod: 'project_hours', ratePaise: 95_00,
      budgetHours: 120, startDate: '2026-11-02', endDate: '2027-01-29', status: 'active',
      tasks: [{ name: 'Inspection', ratePaise: 95_00, billable: true }, { name: 'Repairs', ratePaise: 110_00, billable: true }, { name: 'Travel', billable: false }],
      users: [{ userId: me }, ...(u2 !== me ? [{ userId: u2 }] : []), ...(u3 !== me && u3 !== u2 ? [{ userId: u3 }] : [])],
    });
    const tasks = await trx.selectFrom('project_tasks').select(['id', 'name']).where('project_id', '=', id).execute();
    const task = (n: string) => tasks.find((t) => t.name === n)?.id ?? null;
    const T: [user: number, date: string, hours: number, task: string, notes: string][] = [
      [u2, '2026-11-04', 6, 'Inspection', 'Trucks 1–12: pads, rotors, lines'],
      [u2, '2026-11-05', 7, 'Inspection', 'Trucks 13–28'],
      [u3, '2026-11-12', 5.5, 'Repairs', 'Rotor replacement, trucks 3 and 9'],
      [u3, '2026-11-19', 8, 'Repairs', 'Caliper rebuilds, four trucks'],
      [u2, '2026-11-26', 2, 'Travel', 'Calgary yard'],
      [u3, '2026-12-03', 6, 'Inspection', 'Trucks 29–40'],
    ];
    for (const [userId, date, hours, t, notes] of T) await logTime(trx, orgId, me, { projectId: id, taskId: task(t), userId, date, minutes: Math.round(hours * 60), notes, billable: t !== 'Travel' });
    return 'a project with 34.5 hours logged added.';
  });

  await part('budgets', async (trx) => {
    if (await trx.selectFrom('budgets').select('id').where('org_id', '=', orgId).where('fy_label', '=', '2026').executeTakeFirst()) return null;
    const acc = await accountIds(trx, orgId);
    const B: [code: string, amount: number][] = [
      [CODE.SALES, 180_000], [CODE.SERVICE_INCOME, 24_000], [CODE.PURCHASES, 92_000], [CODE.SALARIES, 240_000], [CODE.RENT, 78_000], [CODE.UTILITIES, 9_600], [CODE.OFFICE, 6_000], [CODE.MARKETING, 8_000],
    ];
    const rows = B.filter(([code]) => acc[code]).map(([code, amount]) => ({ org_id: orgId, branch_id: 0, account_id: acc[code], fy_label: '2026', amount: amount.toFixed(4), notes: 'Board-approved 2026 budget' }));
    await trx.insertInto('budgets').values(rows).execute();
    return `the 2026 budget added (${rows.length} accounts).`;
  });

  await part('cost centres', async (trx) => {
    if (await trx.selectFrom('cost_centres').select('id').where('org_id', '=', orgId).executeTakeFirst()) return null;
    const me = await admin(trx);
    const u2 = await userByEmail(trx, 'canada.demo2@example.com');
    const u3 = await userByEmail(trx, 'canada.demo3@example.com');
    await saveCostCentre(trx, orgId, { code: 'TOR-WH', name: 'Toronto Warehouse', category: 'Operations', headUserId: u2 ?? me });
    await saveCostCentre(trx, orgId, { code: 'SALES-E', name: 'Sales East', category: 'Sales', headUserId: u3 ?? me });
    await saveCostCentre(trx, orgId, { code: 'SALES-W', name: 'Sales West', category: 'Sales', headUserId: me });
    return '3 cost centres added, each with its head.';
  });

  await part('marketplace', async (trx) => {
    if (await trx.selectFrom('marketplace_settlements').select('id').where('org_id', '=', orgId).executeTakeFirst()) return null;
    const text = [
      'order,date,amount,tax,fees,province,description',
      'PH-24001,2026-12-01,240.00,12.00,28.80,BC,Ceramic brake pad set x2',
      'PH-24002,2026-12-03,85.00,4.25,10.20,BC,Vented brake rotor',
      'PH-24003,2026-12-04,320.00,16.00,38.40,BC,Remanufactured caliper x2',
    ].join('\n');
    const r = await bookSettlement(trx, orgId, await admin(trx), await branch(trx), {
      marketplaceId: await contactId(trx, 'PartsHub Marketplace'), bankAccountId: await bankId(trx), depositedOn: '2026-12-07', text, fileName: 'partshub-settlement-2026-12-07.csv',
    });
    return `PartsHub settlement booked: ${r.orders} orders invoiced, fees ${(r.feesPaise / 100).toFixed(2)}, net ${(r.netPaise / 100).toFixed(2)} in the bank on 7 December.`;
  });

  await part('tags', async (trx) => {
    if (await trx.selectFrom('reporting_tags').select('id').where('org_id', '=', orgId).where('name', '=', 'Region').executeTakeFirst()) return null;
    const tagId = await saveTag(trx, orgId, { name: 'Region', values: ['East', 'West', 'Export'] });
    const opts = await trx.selectFrom('reporting_tag_options').select(['id', 'value']).where('tag_id', '=', tagId).execute();
    const opt = (v: string) => String(opts.find((o) => o.value === v)!.id);
    const invoices = await trx.selectFrom('invoices as i').innerJoin('contacts as c', 'c.id', 'i.customer_id').select(['i.id', 'c.state_code']).where('i.org_id', '=', orgId).execute();
    for (const inv of invoices) {
      const region = inv.state_code === '96' ? 'Export' : ['BC', 'AB', 'SK', 'MB', 'YT', 'NT', 'NU'].includes(inv.state_code ?? '') ? 'West' : 'East';
      await setTags(trx, orgId, 'invoice', inv.id, { [String(tagId)]: opt(region) });
    }
    return `the Region tag added and put on ${invoices.length} invoice(s).`;
  });

  await part('PAD', async (trx) => {
    if (await trx.selectFrom('pad_batches').select('id').where('org_id', '=', orgId).executeTakeFirst()) return null;
    const toronto = await contactId(trx, 'Toronto Garage');
    await trx.updateTable('contacts').set({
      ca_pad_agreed_on: '2026-08-01', ca_pad_kind: 'business', bank_name: 'Royal Bank of Canada', bank_account_name: 'Toronto Garage Ltd',
      bank_ifsc: '000312345', bank_account_no: seal('5123456'),
    }).where('id', '=', toronto).execute();
    const open = await trx.selectFrom('invoices').select(['id', 'number']).where('org_id', '=', orgId).where('customer_id', '=', toronto)
      .where('status', 'in', ['approved', 'sent', 'overdue', 'partially_paid']).orderBy('invoice_date').executeTakeFirst();
    if (!open) return 'Toronto Garage has a PAD agreement (no open invoice to collect yet).';
    await createPadBatch(trx, orgId, await admin(trx), { bankAccountId: await bankId(trx), collectOn: '2026-12-15', invoiceIds: [open.id], notes: 'December collection' });
    return `Toronto Garage has a business PAD agreement; a draft batch collects ${open.number} on 15 December.`;
  });

  await part('documents', async (trx) => {
    if (await trx.selectFrom('files').select('id').where('org_id', '=', orgId).where('deleted_at', 'is', null).executeTakeFirst()) return null;
    const me = await admin(trx);
    const bill = await trx.selectFrom('bills as b').innerJoin('contacts as c', 'c.id', 'b.vendor_id').select(['b.id', 'b.vendor_invoice_no', 'b.bill_date', 'b.total', 'c.display_name'])
      .where('b.org_id', '=', orgId).where('b.vendor_invoice_no', '=', 'OBS-8034').executeTakeFirst();
    const expense = await trx.selectFrom('expenses').select(['id', 'number', 'expense_date', 'amount']).where('org_id', '=', orgId).orderBy('id').executeTakeFirst();
    let n = 0;
    if (bill) {
      const pdf = pdfTable({ title: `Invoice ${bill.vendor_invoice_no}`, org: bill.display_name, lines: [`Bill to: ${COMPANY}`, `Date: ${String(bill.bill_date).slice(0, 10)}`],
        columns: [{ header: 'Item', width: 3 }, { header: 'Qty', align: 'right' }, { header: 'Amount', align: 'right' }],
        rows: [['Ceramic brake pad set', 50, '3,200.00'], ['Remanufactured caliper', 10, '880.00'], { cells: ['Total with HST', '', Number(bill.total).toFixed(2)], style: 'total' }] });
      await attachFile(trx, orgId, me, { type: 'bill', targetId: bill.id, filename: `${bill.vendor_invoice_no}.pdf`, bytes: Buffer.from(pdf) });
      n++;
    }
    if (expense) {
      const pdf = pdfTable({ title: 'Toronto Hydro: electricity bill', org: 'Toronto Hydro', lines: [`Account: ${COMPANY}`, `Date: ${String(expense.expense_date).slice(0, 10)}`],
        columns: [{ header: 'Charge', width: 3 }, { header: 'Amount', align: 'right' }],
        rows: [['Electricity, September', '1,200.00'], ['HST 13%', '156.00'], { cells: ['Total', '1,356.00'], style: 'total' }] });
      await attachFile(trx, orgId, me, { type: 'expense', targetId: expense.id, filename: 'toronto-hydro-september.pdf', bytes: Buffer.from(pdf) });
      n++;
    }
    return n ? `${n} scanned document(s) attached.` : null;
  });
}

main().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => db.destroy());
