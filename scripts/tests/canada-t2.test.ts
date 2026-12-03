// Canada's year-end returns (migrations 142, 143): the T5018 reports
// construction subcontractors paid more than $500; a non-resident's rent or
// fee has Part XIII tax held back, reported on an NR4 and remitted; Schedule 8
// works out capital cost allowance class by class; and the GIFI schedules
// agree with the balance sheet and the profit and loss.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/canada-t2.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { createInvoice } from '../../lib/server/services/sales';
import { createBill, createExpense } from '../../lib/server/services/purchases';
import { createBankAccount } from '../../lib/server/services/banking';
import { addAsset, ensureAssetClasses, listAssetClasses } from '../../lib/server/services/fixed-assets';
import { ccaSchedule, gifiFile, gifiSchedules, nr4Return, remitNr4, setCcaOpening, t5018Return } from '../../lib/server/reports/canada-t2';
import {
  ccaClass, class101Limit, countryAlpha3, defaultGifi, expensingRate, firstYearFactor, partXiiiTax, t5018DueDate,
} from '../../lib/tax/canada-t2';

// ── The rules ───────────────────────────────────────────────────────────────

test('Part XIII tax, T5018 dates and the first-year CCA rules', () => {
  assert.equal(partXiiiTax(4_000_00, null), 1_000_00, '25% unless a treaty says less');
  assert.equal(partXiiiTax(4_000_00, 10), 400_00);
  assert.equal(t5018DueDate('2026-12-31'), '2027-06-30', 'six months after the period ends');
  assert.equal(t5018DueDate('2026-03-31'), '2026-09-30');
  assert.equal(countryAlpha3('US'), 'USA');
  const c8 = ccaClass('8')!, c44 = ccaClass('44')!;
  assert.equal(c8.ratePct, 20);
  assert.equal(firstYearFactor(c8, '2017-05-01', '2017-06-01'), 0.5, 'the half-year rule before the incentive');
  assert.equal(firstYearFactor(c8, '2022-05-01', '2022-06-01'), 1.5, 'one and a half times before 2024');
  assert.equal(firstYearFactor(c8, '2026-05-01', '2026-06-01'), 1, 'the half-year rule lifted in 2024 to 2027');
  assert.equal(firstYearFactor(c8, '2028-05-01', '2028-06-01'), 0.5, 'and back from 2028');
  assert.equal(firstYearFactor(c44, '2026-05-01', '2026-06-01'), 1.25, 'a class with no half-year rule');
  assert.equal(expensingRate('53', 2023), 100);
  assert.equal(expensingRate('54', 2026), 55);
  assert.equal(expensingRate('43', 2026), 55);
  assert.equal(expensingRate('8', 2026), null);
  assert.equal(class101Limit(2025).limitCents, 38_000_00);
  assert.equal(class101Limit(2026).latestKnown, false, "2026's limit was not published: the latest known is used and said");
  assert.equal(defaultGifi({ code: 'x', name: 'Accounts Receivable', type: 'asset', subtype: null }), '1060');
  assert.equal(defaultGifi({ code: 'x', name: 'Company Van', type: 'asset', subtype: 'fixed_asset' }), '1742');
  assert.equal(defaultGifi({ code: 'x', name: 'Legal Fees', type: 'expense', subtype: null }), '8860');
  assert.equal(defaultGifi({ code: 'x', name: 'Something Unusual', type: 'expense', subtype: null }), '9270');
});

// ── A Canadian company ──────────────────────────────────────────────────────

interface Fx { trx: Trx; orgId: number; branchId: number; bank: number; bankLedger: number; acc: Record<string, number>; item: number; customer: number }

async function company(fn: (f: Fx) => Promise<void>, opts: { construction?: boolean } = {}) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'Year End Test Ltd', email: `ye-${stamp}@example.ca`, country: 'CA', gstRegistrationType: 'regular' },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: `${stamp.slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Admin', email: `ye-admin-${stamp}@example.ca`, password: 'Maple@2026Test' },
      });
      const orgId = created.orgId;
      if (opts.construction) await trx.updateTable('organizations').set({ ca_construction: 1 }).where('id', '=', orgId).execute();
      const acc = await accountIds(trx, orgId) as Record<string, number>;
      const bank = await createBankAccount(trx, orgId, null, { kind: 'bank', name: 'Chequing' });
      const bankLedger = (await trx.selectFrom('bank_accounts').select('ledger_account_id').where('id', '=', bank.id).executeTakeFirstOrThrow()).ledger_account_id;
      const item = Number((await trx.insertInto('items').values({
        org_id: orgId, kind: 'service', name: 'Work', uqc: 'HRS', sale_price: '100.0000', purchase_price: '100.0000', gst_rate_pct: 0, tax_pref: 'taxable',
        pst_exempt: 1, sale_account_id: acc[CODE.SERVICE_INCOME], purchase_account_id: acc[CODE.PROFESSIONAL],
      }).executeTakeFirstOrThrow()).insertId);
      const customer = Number((await trx.insertInto('contacts').values({
        org_id: orgId, kind: 'customer', display_name: 'Client Co', state_code: 'ON', gst_treatment: 'registered', currency: 'CAD',
      }).executeTakeFirstOrThrow()).insertId);
      await fn({ trx, orgId, branchId: Object.values(created.branches)[0], bank: bank.id, bankLedger, acc, item, customer });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const vendor = async (f: Fx, name: string, extra: Record<string, unknown> = {}) => Number((await f.trx.insertInto('contacts').values({
  org_id: f.orgId, kind: 'vendor', display_name: name, state_code: 'ON', gst_treatment: 'registered', currency: 'CAD', billing_address: '1 Main St', billing_city: 'Toronto', ...extra,
} as never).executeTakeFirstOrThrow()).insertId);

const bill = (f: Fx, vendorId: number, no: string, dollars: number, date = '2026-06-15') => createBill(f.trx, f.orgId, null, {
  branchId: f.branchId, vendorId, vendorInvoiceNo: no, date, dueDate: date, lines: [{ itemId: f.item, qty: 1, ratePaise: dollars * 100 }],
});

test('T5018: subcontractors paid more than $500 before GST/HST, with GST/HST in the amount', async () => {
  await company(async (f) => {
    const big = await vendor(f, 'Framing Crew Inc.', { ca_t5018: 1, gstin: '123456782RT0001' });
    const small = await vendor(f, 'Odd Jobs', { ca_t5018: 1 });
    const edge = await vendor(f, 'Exactly Five Hundred', { ca_t5018: 1, gstin: '223456782RT0001' });
    const other = await vendor(f, 'Paper Supplier', { gstin: '323456782RT0001' });
    await bill(f, big, 'F-1', 2_000);                    // $2,000 + HST $260
    await bill(f, big, 'F-2', 1_000, '2026-09-01');      // $1,000 + HST $130
    await bill(f, small, 'O-1', 400);                    // $400 + HST: under the threshold
    await bill(f, edge, 'X-1', 500);                     // exactly $500 before HST: not "more than"
    await bill(f, other, 'P-1', 9_000);                  // not a subcontractor
    await bill(f, big, 'F-0', 5_000, '2025-12-20');      // last year
    const r = await t5018Return(f.trx, f.orgId, 2026);
    assert.equal(r.construction, true);
    assert.equal(r.dueDate, '2027-06-30');
    assert.equal(r.slips.length, 3, 'only the flagged subcontractors');
    const s = r.slips.find((x) => x.name === 'Framing Crew Inc.')!;
    assert.equal(s.box22, 3_390_00, 'box 22 includes the HST');
    assert.equal(s.beforeTaxPaise, 3_000_00);
    assert.equal(s.reportable, true);
    assert.equal(s.identifierKind, 'BN');
    assert.equal(r.slips.find((x) => x.name === 'Odd Jobs')!.reportable, false);
    assert.ok(r.slips.find((x) => x.name === 'Odd Jobs')!.problems.some((p) => /GST\/HST number or SIN/.test(p)));
    assert.equal(r.slips.find((x) => x.name === 'Exactly Five Hundred')!.reportable, false, 'more than $500, not $500 itself');
    assert.equal(r.summary.line80Slips, 1);
    assert.equal(r.summary.line82Total, 3_390_00);
  }, { construction: true });
});

test('NR4: Part XIII tax is held back from a non-resident, reported and remitted', async () => {
  await company(async (f) => {
    const landlord = await vendor(f, 'Delaware Holdings LLC', { state_code: '96', gst_treatment: 'overseas', country: 'US', ca_nr4_code: '13', ca_recipient_type: 3 });
    const licensor = await vendor(f, 'UK Software Ltd', { state_code: '96', gst_treatment: 'overseas', country: 'GB', ca_nr4_code: '38', ca_nr4_rate: '10.000', ca_recipient_type: 3 });
    const rent = await bill(f, landlord, 'R-06', 4_000, '2026-06-01');
    await bill(f, landlord, 'R-07', 4_000, '2026-07-01');
    await bill(f, licensor, 'L-1', 2_000, '2026-07-10');
    assert.equal(rent.totalPaise, 3_000_00, 'the landlord is paid the rent less 25%');
    const row = await f.trx.selectFrom('bills').select(['tds_amount', 'tds_section', 'tds_rate_pct', 'supply_type']).where('id', '=', rent.id).executeTakeFirstOrThrow();
    assert.equal(row.tds_section, 'NR4-13');
    assert.equal(Number(row.tds_amount), 1_000);
    assert.equal(row.supply_type, 'ca_export', 'no GST/HST on a bill from abroad');
    const payable = async () => {
      const r = await f.trx.selectFrom('journal_lines').select((eb) => [eb.fn.sum<string>('credit').as('c'), eb.fn.sum<string>('debit').as('d')])
        .where('account_id', '=', f.acc[CODE.TCS_PAYABLE]).executeTakeFirst();
      return Math.round((Number(r?.c ?? 0) - Number(r?.d ?? 0)) * 100);
    };
    assert.equal(await payable(), 2_200_00, 'Part XIII tax sits in its own payable: 1,000 + 1,000 + 200');
    const r = await nr4Return(f.trx, f.orgId, 2026);
    assert.equal(r.dueDate, '2027-03-31');
    assert.equal(r.slips.length, 2);
    const us = r.slips.find((s) => s.countryCode === 'USA')!;
    assert.equal(us.incomeCode, '13');
    assert.equal(us.box16, 8_000_00);
    assert.equal(us.box17, 2_000_00);
    const uk = r.slips.find((s) => s.countryCode === 'GBR')!;
    assert.equal(uk.box17, 200_00, 'the treaty rate on the vendor');
    assert.deepEqual(r.months.map((m) => [m.period, m.withheldPaise, m.dueDate]), [['2026-06', 1_000_00, '2026-07-15'], ['2026-07', 1_200_00, '2026-08-15']]);
    await remitNr4(f.trx, f.orgId, null, { period: '2026-06', bankAccountId: f.bank, paidOn: '2026-07-10' });
    await remitNr4(f.trx, f.orgId, null, { period: '2026-07', bankAccountId: f.bank, paidOn: '2026-08-10' });
    await assert.rejects(remitNr4(f.trx, f.orgId, null, { period: '2026-07', bankAccountId: f.bank, paidOn: '2026-08-10' }), /already recorded/);
    assert.equal(await payable(), 0, 'the payable is cleared');
    assert.equal((await nr4Return(f.trx, f.orgId, 2026)).summary.balancePaise, 0);
  });
});

test('Schedule 8: capital cost allowance by class, year after year, with recapture and terminal loss', async () => {
  await company(async (f) => {
    await ensureAssetClasses(f.trx, f.orgId);
    const classes = await listAssetClasses(f.trx, f.orgId);
    const cls = (name: string) => Number(classes.find((c) => c.name === name)!.id);
    assert.equal(classes.find((c) => c.name === 'Computers & Software')!.itBlock, '50', 'a Canadian class carries its CCA class');
    const add = (name: string, classId: number, dollars: number, on: string) => addAsset(f.trx, f.orgId, null, {
      branchId: f.branchId, classId, name, acquiredOn: on, putToUseOn: on, costPaise: dollars * 100, source: { kind: 'paid', fromAccountId: f.bankLedger },
    });
    const shelving = await add('Warehouse shelving', cls('Furniture & Fixtures'), 10_000, '2026-03-01');
    await add('Laptops', cls('Computers & Software'), 5_000, '2026-04-01');
    await setCcaOpening(f.trx, f.orgId, { classCode: '10', taxYear: 2026, openingPaise: 20_000_00 });

    const y26 = await ccaSchedule(f.trx, f.orgId, 2026);
    const c8 = y26.rows.find((r) => r.classCode === '8')!;
    assert.equal(c8.additionsPaise, 10_000_00);
    assert.equal(c8.ccaPaise, 2_000_00, '20% on the whole addition: the half-year rule is lifted in 2026');
    assert.match(c8.firstYearNote, /half-year rule lifted/);
    assert.equal(c8.closingPaise, 8_000_00);
    assert.equal(y26.rows.find((r) => r.classCode === '50')!.ccaPaise, 2_750_00, '55% of 5,000');
    const c10 = y26.rows.find((r) => r.classCode === '10')!;
    assert.equal(c10.openingPaise, 20_000_00, 'the opening balance entered');
    assert.equal(c10.ccaPaise, 6_000_00);
    assert.equal(y26.totals.ccaPaise, 2_000_00 + 2_750_00 + 6_000_00);

    // 2027 opens with 2026's closing balances.
    const y27 = await ccaSchedule(f.trx, f.orgId, 2027);
    assert.equal(y27.rows.find((r) => r.classCode === '8')!.openingPaise, 8_000_00);
    assert.equal(y27.rows.find((r) => r.classCode === '8')!.ccaPaise, 1_600_00);
    assert.equal(y27.rows.find((r) => r.classCode === '10')!.openingPaise, 14_000_00);

    // Sold in 2027 for more than its balance: recapture. For less, with nothing left in the class: a terminal loss.
    await f.trx.updateTable('fixed_assets').set({ status: 'disposed', disposed_on: '2027-05-01', disposal_value: '9500.0000' }).where('id', '=', shelving.id).execute();
    const sold = (await ccaSchedule(f.trx, f.orgId, 2027)).rows.find((r) => r.classCode === '8')!;
    assert.equal(sold.proceedsPaise, 9_500_00);
    assert.equal(sold.recapturePaise, 1_500_00);
    assert.equal(sold.ccaPaise, 0);
    assert.equal(sold.closingPaise, 0);
    await f.trx.updateTable('fixed_assets').set({ disposal_value: '5000.0000' }).where('id', '=', shelving.id).execute();
    const loss = (await ccaSchedule(f.trx, f.orgId, 2027)).rows.find((r) => r.classCode === '8')!;
    assert.equal(loss.terminalLossPaise, 3_000_00);
    assert.equal(loss.closingPaise, 0);
    // Proceeds above cost count only up to the cost (the rest is a capital gain).
    await f.trx.updateTable('fixed_assets').set({ disposal_value: '12000.0000' }).where('id', '=', shelving.id).execute();
    assert.equal((await ccaSchedule(f.trx, f.orgId, 2027)).rows.find((r) => r.classCode === '8')!.proceedsPaise, 10_000_00);
    await assert.rejects(setCcaOpening(f.trx, f.orgId, { classCode: '999', taxYear: 2026, openingPaise: 1 }), /not a CCA class/);
  });
});

test('GIFI: Schedules 100 and 125 agree with the balance sheet and the profit and loss', async () => {
  await company(async (f) => {
    const supplier = await vendor(f, 'Supplier', { gstin: '423456782RT0001' });
    await createInvoice(f.trx, f.orgId, null, { branchId: f.branchId, customerId: f.customer, date: '2026-05-10', dueDate: '2026-06-10', status: 'approved', lines: [{ itemId: f.item, qty: 100 }] });
    await bill(f, supplier, 'S-1', 3_000, '2026-05-20');
    await createExpense(f.trx, f.orgId, null, { branchId: f.branchId, date: '2026-06-30', accountId: f.acc[CODE.RENT], paidThroughBankAccountId: f.bank, amountPaise: 1_130_00, gstRatePct: 13 });
    const g = await gifiSchedules(f.trx, f.orgId, 2026);
    for (const c of g.checks) assert.ok(c.ok, `${c.label}: ${c.left} vs ${c.right}`);
    const s100 = new Map(g.schedule100.map((l) => [l.code, l.amountPaise]));
    const s125 = new Map(g.schedule125.map((l) => [l.code, l.amountPaise]));
    assert.equal(s125.get('8000'), 10_000_00, 'sales of services');
    assert.equal(s125.get('8299'), 10_000_00);
    assert.equal(s125.get('8860'), 3_000_00, 'the bill, under professional fees');
    assert.equal(s125.get('8910'), 1_000_00, 'rent, without its HST');
    assert.equal(s125.get('9999'), 6_000_00, 'net income');
    assert.equal(s100.get('1060'), 11_300_00, 'receivable with HST');
    assert.equal(s100.get('2599'), s100.get('3640'));
    assert.equal(s100.get('3600'), 6_000_00, "this year's profit is in retained earnings");
    const file = gifiFile(g);
    assert.match(file, /"8000","10000"\r\n/, 'whole dollars, one item a line');
    assert.match(file, /"2599","/);
  });
});

test.after(async () => {
  await db.destroy();
});
