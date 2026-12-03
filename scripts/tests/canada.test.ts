// Canada (migration 140): a company in Canada keeps CAD books and charges the
// sales taxes of the province a supply is made in; its purchases recover the
// GST/HST (and the QST when registered for it) and carry a PST as cost; its
// GST/HST, QST and PST returns come out of its documents and agree with its
// ledger. An Indian company is untouched (every other test file).
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/canada.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { createInvoice, fyLabelFor } from '../../lib/server/services/sales';
import { createBill, createExpense } from '../../lib/server/services/purchases';
import { createCreditNote } from '../../lib/server/services/sales-documents';
import { createBankAccount } from '../../lib/server/services/banking';
import { gstHstReturn, pstReturns, qstReturn, bcCommission, caPeriods } from '../../lib/server/reports/canada-sales-tax';
import { taxProfile, homeCurrency } from '../../lib/server/services/tax-profile';
import { withMoney } from '../../lib/server/money-context';
import { formatINR, moneyLocaleFor, formatINRCompact } from '../../lib/money';
import {
  businessNumberProblem, caDefaultRate, caRateOptions, caRatesOn, caReturnDueDate, caSplit, formatPostalCode, postalCodeProblem,
} from '../../lib/tax/canada';
import { computeLineTax } from '../../lib/tax/gst';
import { createVendorCredit } from '../../lib/server/services/purchase-documents';
import { createEstimate } from '../../lib/server/services/sales-documents';
import { printableDocument } from '../../lib/server/services/document-print';
import { addBankTransaction } from '../../lib/server/services/bank-match';
import { saveProject, billProject } from '../../lib/server/services/projects';
import { checkProfile } from '../../lib/server/services/recurring-profiles';
import { chargeLines } from '../../lib/server/services/landed-cost';

// ── The rules ───────────────────────────────────────────────────────────────

test('each province taxes a supply at its own rate, on the date it is made', () => {
  const reg = { QC: '1234567890TQ0001', BC: 'PST-1234-5678', MB: 'MB-123456', SK: 'SK1234567' };
  const rate = (province: string, extra: Partial<Parameters<typeof caDefaultRate>[0]> = {}) =>
    caDefaultRate({ province, date: '2026-11-15', gstRegistered: true, provincialRegistrations: reg, ...extra });
  assert.equal(rate('ON'), 13);
  assert.equal(rate('NB'), 15);
  assert.equal(rate('NL'), 15);
  assert.equal(rate('PE'), 15);
  assert.equal(rate('NS'), 14, 'Nova Scotia is 14% from 1 April 2025');
  assert.equal(caDefaultRate({ province: 'NS', date: '2025-03-31', gstRegistered: true }), 15, 'and was 15% the day before');
  assert.equal(rate('AB'), 5);
  assert.equal(rate('YT'), 5);
  assert.equal(rate('QC'), 14.975, 'GST 5% + QST 9.975%');
  assert.equal(rate('BC'), 12, 'GST 5% + PST 7%');
  assert.equal(rate('MB'), 12, 'GST 5% + RST 7%');
  assert.equal(rate('SK'), 11, 'GST 5% + PST 6%');
  assert.equal(rate('BC', { pstExempt: true }), 5, 'a PST-exempt item pays the GST alone');
  assert.equal(rate('QC', { pstExempt: true }), 14.975, 'the QST follows the GST, not the PST list');
  assert.equal(rate('BC', { provincialRegistrations: {} }), 5, 'no PST is charged without a BC registration');
  assert.equal(rate('ON', { taxPref: 'nil' }), 0, 'zero-rated');
  assert.equal(rate('ON', { taxPref: 'exempt' }), 0, 'exempt');
  assert.equal(rate('ON', { gstRegistered: false }), 0, 'a small supplier charges nothing');
  assert.equal(caRatesOn('BC', '2012-06-01').kind, 'hst', 'British Columbia had the HST from 2010 to 2013');
});

test('a combined rate splits into GST, PST/QST or HST by the province', () => {
  assert.deepEqual(caSplit('QC', '2026-11-15', 14.975), { gstPct: 5, hstPct: 0, pstPct: 9.975 });
  assert.deepEqual(caSplit('BC', '2026-11-15', 12), { gstPct: 5, hstPct: 0, pstPct: 7 });
  assert.deepEqual(caSplit('BC', '2026-11-15', 5), { gstPct: 5, hstPct: 0, pstPct: 0 });
  assert.deepEqual(caSplit('ON', '2026-11-15', 13), { gstPct: 0, hstPct: 13, pstPct: 0 });
  assert.deepEqual(caSplit('AB', '2026-11-15', 5), { gstPct: 5, hstPct: 0, pstPct: 0 });
  const qc = computeLineTax({ ratePaise: 100_00, qty: 3, discountPct: 0, gstRatePct: 14.975, supplyType: 'ca_domestic', province: 'QC', date: '2026-11-15' });
  assert.equal(qc.tax.cgstPaise, 15_00, 'GST 5% of $300');
  assert.equal(qc.tax.sgstPaise, 29_93, 'QST 9.975% of $300 = $29.925, to the cent');
  assert.equal(qc.total, 300_00 + 15_00 + 29_93);
  const on = computeLineTax({ ratePaise: 100_00, qty: 1, discountPct: 10, gstRatePct: 13, supplyType: 'ca_domestic', province: 'ON', date: '2026-11-15' });
  assert.equal(on.tax.igstPaise, 11_70, 'HST 13% of $90');
  const ex = computeLineTax({ ratePaise: 100_00, qty: 1, discountPct: 0, gstRatePct: 13, supplyType: 'ca_export' });
  assert.equal(ex.total, 100_00, 'an export is zero-rated');
  assert.deepEqual(caRateOptions('BC', '2026-11-15').map((o) => o.ratePct), [12, 5, 0]);
});

test('the numbers the authorities issue, the returns due and the BC commission', () => {
  assert.equal(businessNumberProblem('123456789RT0001'), null);
  assert.match(businessNumberProblem('123456789')!, /RT/);
  assert.equal(postalCodeProblem('M5V 3L9'), null);
  assert.ok(postalCodeProblem('12345'));
  assert.equal(formatPostalCode('m5v3l9'), 'M5V 3L9');
  assert.equal(caReturnDueDate('2026-09-30', 'quarterly'), '2026-10-31', 'a quarter is due a month after it ends');
  assert.equal(caReturnDueDate('2026-12-31', 'annual'), '2027-03-31', 'an annual return three months after');
  assert.equal(bcCommission(15_00), 15_00);
  assert.equal(bcCommission(100_00), 22_00);
  assert.equal(bcCommission(1_000_00), 66_00, '6.6% of $1,000');
  assert.equal(bcCommission(10_000_00), 198_00, 'at most $198');
  assert.equal(caPeriods(2026, 'quarterly').length, 4);
  assert.equal(caPeriods(2026, 'monthly')[0].to, '2026-12-31');
});

test('a document number carries the company\'s own fiscal year', () => {
  assert.equal(fyLabelFor('2026-11-20', 1), '2026', 'a year from January is the calendar year');
  assert.equal(fyLabelFor('2027-02-03', 1), '2027');
  assert.equal(fyLabelFor('2027-02-03', 4), '26-27', 'India: April to March');
  assert.equal(fyLabelFor('2026-07-01', 7), '26-27', 'a year from July');
  assert.equal(withMoney({ ...moneyLocaleFor('CAD'), fyStartMonth: 1 }, () => fyLabelFor('2026-11-20')), '2026', 'from the request\'s company');
  assert.equal(fyLabelFor('2026-11-20'), '26-27', 'outside a request, India\'s April');
});

test('amounts are written in the company\'s currency', () => {
  assert.equal(withMoney(moneyLocaleFor('CAD'), () => formatINR(1_234_567_89)), '$1,234,567.89');
  assert.equal(withMoney(moneyLocaleFor('CAD'), () => formatINRCompact(2_500_000_00)), '$2.50M');
  assert.equal(withMoney(moneyLocaleFor('INR'), () => formatINR(1_234_567_89)), '₹12,34,567.89', 'an Indian company keeps rupees and lakhs');
});

// ── A Canadian company ──────────────────────────────────────────────────────

interface Fx {
  trx: Trx; orgId: number; on: number; bc: number; qc: number; acc: Record<string, number>; bank: number;
  c: Record<'on' | 'qc' | 'bc' | 'ab' | 'us', number>; v: Record<'on' | 'bc' | 'qc' | 'us', number>;
  i: Record<'part' | 'service' | 'book' | 'rent', number>;
}

async function canadian(fn: (f: Fx) => Promise<void>, opts: { registered?: boolean } = {}) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const created = await bootstrap(trx, {
        minimal: true,
        org: {
          name: 'Maple Test Parts Inc.', email: `maple-${Date.now()}@example.ca`, country: 'CA',
          gstRegistrationType: opts.registered === false ? 'unregistered' : 'regular',
          provincialRegistrations: { QC: '1234567890TQ0001', BC: 'PST-1234-5678' }, filingFrequency: 'quarterly',
        },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: opts.registered === false ? null : `${String(Date.now()).slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Test Admin', email: `maple-admin-${Date.now()}@example.ca`, password: 'Maple@2026Test' },
      });
      const orgId = created.orgId;
      const on = Object.values(created.branches)[0];
      const br = async (name: string, state: string) => Number((await trx.insertInto('branches')
        .values({ org_id: orgId, name, state_code: state, is_primary: 0, is_active: 1 }).executeTakeFirstOrThrow()).insertId);
      const bc = await br('Vancouver', 'BC');
      const qc = await br('Montreal', 'QC');
      const acc = await accountIds(trx, orgId);
      const contact = async (kind: 'customer' | 'vendor', name: string, state: string, treatment = 'registered') =>
        Number((await trx.insertInto('contacts').values({
          org_id: orgId, kind, display_name: name, state_code: state, gst_treatment: treatment as never, currency: 'CAD',
        }).executeTakeFirstOrThrow()).insertId);
      const item = async (name: string, kind: 'goods' | 'service', taxPref: 'taxable' | 'nil' | 'exempt', pstExempt: boolean, price: string) =>
        Number((await trx.insertInto('items').values({
          org_id: orgId, kind, name, uqc: 'NOS', sale_price: price, purchase_price: price, gst_rate_pct: 0, tax_pref: taxPref,
          pst_exempt: pstExempt ? 1 : 0, sale_account_id: acc[CODE.SALES], purchase_account_id: acc[CODE.PURCHASES],
        }).executeTakeFirstOrThrow()).insertId);
      const bank = await createBankAccount(trx, orgId, null, { kind: 'bank', name: 'RBC Chequing' });
      await fn({
        trx, orgId, on, bc, qc, acc: acc as Record<string, number>, bank: bank.id,
        c: {
          on: await contact('customer', 'Toronto Garage', 'ON'), qc: await contact('customer', 'Garage Laval', 'QC'),
          bc: await contact('customer', 'Burnaby Auto', 'BC'), ab: await contact('customer', 'Calgary Fleet', 'AB'),
          us: await contact('customer', 'Detroit Parts LLC', '96', 'overseas'),
        },
        v: {
          on: await contact('vendor', 'Ontario Supply', 'ON'), bc: await contact('vendor', 'BC Supply', 'BC'),
          qc: await contact('vendor', 'Fournitures QC', 'QC'), us: await contact('vendor', 'Ohio Tools', '96', 'overseas'),
        },
        i: {
          part: await item('Brake pad set', 'goods', 'taxable', false, '100.0000'),
          service: await item('Installation', 'service', 'taxable', true, '50.0000'),
          book: await item('Repair manual', 'goods', 'nil', false, '20.0000'),
          rent: await item('Residential rent', 'service', 'exempt', true, '1000.0000'),
        },
      });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const inv = (f: Fx, customerId: number, lines: { itemId: number; qty: number }[], date = '2026-11-10', branchId = f.on) =>
  createInvoice(f.trx, f.orgId, null, { branchId, customerId, date, dueDate: date, status: 'approved', lines });

async function row(f: Fx, id: number) {
  return f.trx.selectFrom('invoices').select(['supply_type', 'place_of_supply', 'cgst', 'sgst', 'igst', 'total', 'round_off', 'currency'])
    .where('id', '=', id).executeTakeFirstOrThrow();
}
const cents = (v: string | number) => Math.round(Number(v) * 100);

test('a Canadian company is made in CAD, from January, with a Canadian chart', async () => {
  await canadian(async (f) => {
    const p = await taxProfile(f.trx, f.orgId);
    assert.equal(p.country, 'CA');
    assert.equal(p.baseCurrency, 'CAD');
    assert.equal(await homeCurrency(f.trx, f.orgId), 'CAD');
    const org = await f.trx.selectFrom('organizations').select(['fiscal_year_start_month']).where('id', '=', f.orgId).executeTakeFirstOrThrow();
    assert.equal(org.fiscal_year_start_month, 1);
    const names = new Map((await f.trx.selectFrom('accounts').select(['code', 'name', 'is_active']).where('org_id', '=', f.orgId).execute()).map((a) => [a.code, a]));
    assert.equal(names.get(CODE.GST_CGST)?.name, 'GST Payable');
    assert.equal(names.get(CODE.GST_IGST)?.name, 'HST Payable');
    assert.equal(names.get(CODE.ITC_SGST)?.name, 'QST Paid – Input Tax Refunds');
    assert.equal(names.get(CODE.RCM_PAYABLE)?.is_active, 0, 'reverse charge is an Indian head, switched off');
    // Part XIII tax (migration 143) takes the account India uses for TCS.
    assert.equal(names.get(CODE.TCS_PAYABLE)?.name, 'Non-Resident Tax Payable (Part XIII)');
    assert.equal(names.get(CODE.TCS_PAYABLE)?.is_active, 1);
    assert.equal(names.get(CODE.LWF_PAYABLE)?.is_active, 0, 'the Labour Welfare Fund is Indian, switched off');
    // Payroll (migration 141) takes over the Indian payroll heads under Canadian names.
    assert.equal(names.get(CODE.TDS_PAYABLE)?.name, 'Payroll Income Tax Payable');
    assert.equal(names.get(CODE.TDS_PAYABLE)?.is_active, 1);
    assert.equal(names.get(CODE.PF_PAYABLE)?.name, 'CPP/QPP Payable');
    assert.equal(names.get(CODE.ESI_PAYABLE)?.name, 'EI Payable');
    const bank = await f.trx.selectFrom('bank_accounts').select(['currency']).where('id', '=', f.bank).executeTakeFirstOrThrow();
    assert.equal(bank.currency, 'CAD');
  });
});

test('a sale is taxed by the province it is made in, to the cent, and posts to its own accounts', async () => {
  await canadian(async (f) => {
    // Ontario: HST 13% on $200.
    const a = await inv(f, f.c.on, [{ itemId: f.i.part, qty: 2 }]);
    let r = await row(f, a.id);
    assert.equal(r.supply_type, 'ca_domestic');
    assert.equal(r.place_of_supply, 'ON');
    assert.equal(cents(r.igst), 26_00);
    assert.equal(cents(r.cgst) + cents(r.sgst), 0);
    assert.equal(cents(r.round_off), 0, 'no rounding to the dollar');
    assert.equal(r.currency, 'CAD');
    // Quebec: GST 5% + QST 9.975% (registered for the QST).
    r = await row(f, (await inv(f, f.c.qc, [{ itemId: f.i.part, qty: 3 }])).id);
    assert.equal(r.place_of_supply, 'QC');
    assert.equal(cents(r.cgst), 15_00);
    assert.equal(cents(r.sgst), 29_93);
    assert.equal(cents(r.total), 344_93);
    // British Columbia: the part carries GST + PST; the installation (PST-exempt) GST alone.
    r = await row(f, (await inv(f, f.c.bc, [{ itemId: f.i.part, qty: 1 }, { itemId: f.i.service, qty: 2 }])).id);
    assert.equal(cents(r.cgst), 10_00, 'GST 5% on $200');
    assert.equal(cents(r.sgst), 7_00, 'PST 7% on the $100 part only');
    // Alberta: GST alone.
    r = await row(f, (await inv(f, f.c.ab, [{ itemId: f.i.part, qty: 1 }])).id);
    assert.equal(cents(r.cgst), 5_00);
    assert.equal(cents(r.sgst) + cents(r.igst), 0);
    // An export to the United States: zero-rated.
    r = await row(f, (await inv(f, f.c.us, [{ itemId: f.i.part, qty: 5 }])).id);
    assert.equal(r.supply_type, 'ca_export');
    assert.equal(cents(r.total), 500_00);
    // A zero-rated item in Ontario: no tax, still a taxable supply.
    r = await row(f, (await inv(f, f.c.on, [{ itemId: f.i.book, qty: 1 }])).id);
    assert.equal(cents(r.igst), 0);

    // The ledger: HST and GST Payable, PST/QST Payable.
    const credit = async (code: string) => {
      const x = await f.trx.selectFrom('journal_lines').select((eb) => eb.fn.sum<string>(eb.ref('credit')).as('c'))
        .where('org_id', '=', f.orgId).where('account_id', '=', f.acc[code]).executeTakeFirst();
      return cents(x?.c ?? 0);
    };
    assert.equal(await credit(CODE.GST_IGST), 26_00);
    assert.equal(await credit(CODE.GST_CGST), 15_00 + 10_00 + 5_00);
    assert.equal(await credit(CODE.GST_SGST), 29_93 + 7_00);
  });
});

test('a rate the province does not charge is refused; Indian options are refused by name', async () => {
  await canadian(async (f) => {
    await assert.rejects(createInvoice(f.trx, f.orgId, null, {
      branchId: f.on, customerId: f.c.on, date: '2026-11-10', dueDate: '2026-11-10', status: 'approved',
      lines: [{ itemId: f.i.part, qty: 1, gstRatePct: 18 }],
    }), /18% is not a rate charged in ON/);
    await assert.rejects(createInvoice(f.trx, f.orgId, null, {
      branchId: f.on, customerId: f.c.on, date: '2026-11-10', dueDate: '2026-11-10', status: 'approved', reverseCharge: true,
      lines: [{ itemId: f.i.part, qty: 1 }],
    }), /Reverse charge is an Indian GST rule/);
    // GST only, picked on the line in British Columbia (a vendor not registered for the PST there would charge so).
    const ok = await createInvoice(f.trx, f.orgId, null, {
      branchId: f.on, customerId: f.c.bc, date: '2026-11-10', dueDate: '2026-11-10', status: 'approved',
      lines: [{ itemId: f.i.part, qty: 1, gstRatePct: 5 }],
    });
    const r = await row(f, ok.id);
    assert.equal(cents(r.cgst), 5_00);
    assert.equal(cents(r.sgst), 0);
  });
});

test('a company not registered for the GST/HST charges none', async () => {
  await canadian(async (f) => {
    const r = await row(f, (await inv(f, f.c.qc, [{ itemId: f.i.part, qty: 1 }])).id);
    assert.equal(r.supply_type, 'nil_or_exempt');
    assert.equal(cents(r.total), 100_00);
  }, { registered: false });
});

test('purchases recover the GST/HST and a registered QST; a PST is part of the cost', async () => {
  await canadian(async (f) => {
    const debit = async (code: string) => {
      const x = await f.trx.selectFrom('journal_lines').select((eb) => eb.fn.sum<string>(eb.ref('debit')).as('d'))
        .where('org_id', '=', f.orgId).where('account_id', '=', f.acc[code]).executeTakeFirst();
      return cents(x?.d ?? 0);
    };
    // Bought in Ontario: HST 13% claimed back.
    await createBill(f.trx, f.orgId, null, { branchId: f.on, vendorId: f.v.on, vendorInvoiceNo: 'ON-1', date: '2026-11-05', dueDate: '2026-12-05', lines: [{ itemId: f.i.part, qty: 10 }] });
    assert.equal(await debit(CODE.ITC_IGST), 130_00);
    // Bought in British Columbia: GST 5% claimed back, PST 7% into the cost.
    const purchasesBefore = await debit(CODE.PURCHASES);
    await createBill(f.trx, f.orgId, null, { branchId: f.bc, vendorId: f.v.bc, vendorInvoiceNo: 'BC-1', date: '2026-11-05', dueDate: '2026-12-05', lines: [{ itemId: f.i.part, qty: 10 }] });
    const bcBill = await f.trx.selectFrom('bills').select(['cgst', 'sgst', 'place_of_supply']).where('vendor_invoice_no', '=', 'BC-1').where('org_id', '=', f.orgId).executeTakeFirstOrThrow();
    assert.equal(bcBill.place_of_supply, 'BC');
    assert.equal(cents(bcBill.cgst), 50_00);
    assert.equal(cents(bcBill.sgst), 70_00);
    assert.equal(await debit(CODE.ITC_CGST), 50_00);
    assert.equal(await debit(CODE.PURCHASES) - purchasesBefore, 1_000_00 + 70_00, 'the PST is part of the cost');
    // Bought in Quebec, registered for the QST: both claimed back.
    await createBill(f.trx, f.orgId, null, { branchId: f.qc, vendorId: f.v.qc, vendorInvoiceNo: 'QC-1', date: '2026-11-05', dueDate: '2026-12-05', lines: [{ itemId: f.i.part, qty: 10 }] });
    assert.equal(await debit(CODE.ITC_SGST), 99_75, 'QST 9.975% of $1,000 as an input tax refund');
    // From a vendor abroad: nothing on the bill (the GST is paid at the border).
    await createBill(f.trx, f.orgId, null, { branchId: f.on, vendorId: f.v.us, vendorInvoiceNo: 'US-1', date: '2026-11-05', dueDate: '2026-12-05', lines: [{ itemId: f.i.part, qty: 1 }] });
    const us = await f.trx.selectFrom('bills').select(['supply_type', 'total']).where('vendor_invoice_no', '=', 'US-1').where('org_id', '=', f.orgId).executeTakeFirstOrThrow();
    assert.equal(us.supply_type, 'ca_export');
    assert.equal(cents(us.total), 100_00);
    // An expense in Ontario at 13%: $113 paid is $100 and $13 of HST claimed back.
    await createExpense(f.trx, f.orgId, null, { branchId: f.on, date: '2026-11-06', accountId: f.acc[CODE.OFFICE], paidThroughBankAccountId: f.bank, amountPaise: 113_00, gstRatePct: 13 });
    assert.equal(await debit(CODE.ITC_IGST), 130_00 + 13_00);
    await assert.rejects(
      createExpense(f.trx, f.orgId, null, { branchId: f.on, date: '2026-11-06', accountId: f.acc[CODE.OFFICE], paidThroughBankAccountId: f.bank, amountPaise: 118_00, gstRatePct: 18 }),
      /18% is not a rate charged in ON/,
    );
  });
});

test('the GST/HST, QST and PST returns come from the documents and agree with the ledger', async () => {
  await canadian(async (f) => {
    await inv(f, f.c.on, [{ itemId: f.i.part, qty: 2 }]);                         // $200 + HST $26
    const qcInv = await inv(f, f.c.qc, [{ itemId: f.i.part, qty: 3 }]);           // $300 + GST $15 + QST $29.93
    await inv(f, f.c.bc, [{ itemId: f.i.part, qty: 1 }, { itemId: f.i.service, qty: 2 }]); // $200 + GST $10 + PST $7
    await inv(f, f.c.us, [{ itemId: f.i.part, qty: 5 }]);                         // $500 export
    await inv(f, f.c.on, [{ itemId: f.i.rent, qty: 1 }]);                         // $1,000 exempt
    await inv(f, f.c.on, [{ itemId: f.i.book, qty: 1 }]);                         // $20 zero-rated
    // A credit note takes back one of the Quebec parts.
    await createCreditNote(f.trx, f.orgId, null, {
      branchId: f.on, customerId: f.c.qc, date: '2026-11-20', reason: 'One set returned', againstInvoiceId: qcInv.id,
      lines: [{ itemId: f.i.part, qty: 1 }],
    });
    await createBill(f.trx, f.orgId, null, { branchId: f.on, vendorId: f.v.on, vendorInvoiceNo: 'ON-1', date: '2026-11-05', dueDate: '2026-12-05', lines: [{ itemId: f.i.part, qty: 10 }] });
    await createBill(f.trx, f.orgId, null, { branchId: f.qc, vendorId: f.v.qc, vendorInvoiceNo: 'QC-1', date: '2026-11-05', dueDate: '2026-12-05', lines: [{ itemId: f.i.part, qty: 10 }] });

    const period = { from: '2026-10-01', to: '2026-12-31' };
    const g = await gstHstReturn(f.trx, f.orgId, period, { line110: 10_00 });
    const L = g.lines;
    assert.equal(L.line103, 26_00 + (15_00 - 5_00) + 10_00, 'GST/HST collected, the credit note taken back');
    assert.equal(L.line106, 130_00 + 50_00, 'ITCs: HST in Ontario, GST in Quebec');
    assert.equal(L.line109, L.line103 - L.line106);
    assert.equal(L.line113A, L.line109 - 10_00, 'less the instalment paid');
    assert.equal(L.line91, 500_00 + 1_000_00, 'the export and the exempt rent');
    assert.equal(L.line90, 200_00 + 200_00 + 200_00 + 20_00, 'taxable supplies in Canada, zero-rated included, the credit note taken off');
    assert.equal(L.line101, L.line90 + L.line91);
    assert.ok(L.line114 > 0 && L.line115 === 0, 'more claimed than collected: a refund');
    assert.equal(g.dueDate, '2027-01-31');
    for (const c of g.checks) assert.ok(c.ok, `${c.label}: ${c.documents} vs ${c.ledger}`);

    const q = await qstReturn(f.trx, f.orgId, period);
    assert.equal(q.lines.line205, 29_93 - 9_98, 'QST collected, less the credit note\'s');
    assert.equal(q.lines.line206, 99_75, 'the input tax refund on the Quebec bill');
    assert.equal(q.lines.line209, q.lines.line205 - q.lines.line206);

    const p = await pstReturns(f.trx, f.orgId, period);
    const bc = p.find((x) => x.province === 'BC')!;
    assert.equal(bc.collected, 7_00);
    assert.equal(bc.taxableSales, 100_00, 'only the part carried PST');
    assert.equal(bc.commission, 7_00, 'BC keeps all of a commission of $22 or less');
  });
});

// ── Everywhere else the tax is worked out (the places the first pass missed) ─

/** What an entry put on an account: its debits less its credits, in cents. */
async function onAccount(f: Fx, entryId: number, code: string) {
  const x = await f.trx.selectFrom('journal_lines')
    .select((eb) => [eb.fn.sum<string>(eb.ref('debit')).as('d'), eb.fn.sum<string>(eb.ref('credit')).as('c')])
    .where('entry_id', '=', entryId).where('account_id', '=', f.acc[code]).executeTakeFirst();
  return cents(x?.d ?? 0) - cents(x?.c ?? 0);
}

test('a vendor credit takes back the tax as the bill claimed it, by the province', async () => {
  await canadian(async (f) => {
    // British Columbia: the GST comes out of the input tax credits; the PST was cost, so it comes out of the cost.
    const bill = await createBill(f.trx, f.orgId, null, { branchId: f.bc, vendorId: f.v.bc, vendorInvoiceNo: 'BC-9', date: '2026-11-05', dueDate: '2026-12-05', lines: [{ itemId: f.i.part, qty: 10 }] });
    const line = await f.trx.selectFrom('bill_lines').select('id').where('bill_id', '=', bill.id).executeTakeFirstOrThrow();
    const bcCredit = await createVendorCredit(f.trx, f.orgId, null, {
      branchId: f.bc, vendorId: f.v.bc, date: '2026-11-12', reason: 'Two sets damaged', againstBillId: bill.id, amountPaise: 0,
      lines: [{ billLineId: Number(line.id), qty: 2 }],
    });
    const bcLine = await f.trx.selectFrom('vendor_credit_lines').select(['cgst', 'sgst', 'igst']).where('vendor_credit_id', '=', bcCredit.id).executeTakeFirstOrThrow();
    assert.deepEqual([cents(bcLine.cgst), cents(bcLine.sgst), cents(bcLine.igst)], [10_00, 14_00, 0], 'GST 5% and PST 7% of $200');
    assert.equal(bcCredit.totalPaise, 224_00);
    assert.equal(await onAccount(f, bcCredit.journalEntryId!, CODE.ITC_CGST), -10_00);
    assert.equal(await onAccount(f, bcCredit.journalEntryId!, CODE.ITC_SGST), 0, 'a PST was never claimed back, so none is reversed');

    // Ontario, by amount: the HST.
    const onCredit = await createVendorCredit(f.trx, f.orgId, null, { branchId: f.on, vendorId: f.v.on, date: '2026-11-12', reason: 'Price agreed down', amountPaise: 100_00, gstRatePct: 13 });
    assert.equal(onCredit.totalPaise, 113_00);
    assert.equal(await onAccount(f, onCredit.journalEntryId!, CODE.ITC_IGST), -13_00);
    await assert.rejects(
      createVendorCredit(f.trx, f.orgId, null, { branchId: f.on, vendorId: f.v.on, date: '2026-11-12', reason: 'x', amountPaise: 100_00, gstRatePct: 18 }),
      /18% is not a rate charged in ON/,
    );

    // Quebec, registered for the QST: the GST and the QST both come back out of what was claimed.
    const qcCredit = await createVendorCredit(f.trx, f.orgId, null, { branchId: f.qc, vendorId: f.v.qc, date: '2026-11-12', reason: 'Short shipped', amountPaise: 100_00, gstRatePct: 14.975 });
    assert.equal(await onAccount(f, qcCredit.journalEntryId!, CODE.ITC_CGST), -5_00);
    assert.equal(await onAccount(f, qcCredit.journalEntryId!, CODE.ITC_SGST), -9_98, 'QST 9.975% of $100');
  });
});

test('a sale recorded straight from the bank is taxed by the province of the primary branch', async () => {
  await canadian(async (f) => {
    const done = await addBankTransaction(f.trx, f.orgId, null, f.bank, {
      category: 'sales_without_invoice', accountId: f.acc[CODE.SALES], gstRatePct: 13, date: '2026-11-14', amountPaise: 113_00,
    });
    assert.equal(await onAccount(f, done.targetId, CODE.GST_IGST), -13_00, 'HST 13% inside $113, to HST payable');
    assert.equal(await onAccount(f, done.targetId, CODE.GST_CGST), 0);
    assert.equal(await onAccount(f, done.targetId, CODE.SALES), -100_00);
    await assert.rejects(
      addBankTransaction(f.trx, f.orgId, null, f.bank, { category: 'sales_without_invoice', accountId: f.acc[CODE.SALES], gstRatePct: 18, date: '2026-11-14', amountPaise: 118_00 }),
      /18% is not a rate charged in ON/,
    );
  });
});

test('a printed estimate shows its GST and PST, and says it is Canadian', async () => {
  await canadian(async (f) => {
    const est = await createEstimate(f.trx, f.orgId, null, {
      branchId: f.on, customerId: f.c.bc, date: '2026-11-10', expiryDate: '2026-12-10', status: 'sent', lines: [{ itemId: f.i.part, qty: 1 }],
    });
    const doc = await printableDocument(f.trx, f.orgId, 'estimate', est.id);
    assert.equal(doc.country, 'CA', 'the portal and a shared link read the country from the document');
    assert.equal(doc.taxColumns, 'none');
    assert.deepEqual(doc.totals.map((t) => [t.label, t.paise]), [['Taxable value', 100_00], ['GST', 5_00], ['PST', 7_00]],
      'no round-off row standing in for the tax');
  });
});

test('a project is billed at the rate of its customer\'s province, and a recurring profile is checked against it', async () => {
  await canadian(async (f) => {
    const projectId = await saveProject(f.trx, f.orgId, null, { customerId: f.c.on, name: 'Shop fit-out', billingMethod: 'fixed', fixedAmountPaise: 1_000_00, gstRatePct: 18 });
    const billed = await billProject(f.trx, f.orgId, null, { projectId, branchId: f.on, date: '2026-11-15', dueDate: '2026-11-30' });
    const r = await row(f, billed.invoice.id);
    assert.equal(r.supply_type, 'ca_domestic');
    assert.equal(cents(r.igst), 130_00, 'HST 13%, not the 18% kept on the project');

    const profile = (gstRatePct: number) => ({
      branchId: f.on, customerId: f.c.on, name: 'Monthly service', frequency: 'monthly' as const, every: 1, startDate: '2026-12-01',
      lines: [{ itemId: null, description: 'Service', qty: 1, ratePaise: 100_00, gstRatePct, hsnSac: null }],
    });
    await assert.rejects(checkProfile(f.trx, f.orgId, profile(18)), /18% is not a rate charged in ON/);
    await checkProfile(f.trx, f.orgId, profile(13));
  });
});

test('a quote, an order and a credit note keep their totals to the cent, as the invoice does', async () => {
  await canadian(async (f) => {
    // Quebec: $100 + GST $5.00 + QST $9.98 = $114.98, not rounded to $115 as India rounds to the rupee.
    const est = await createEstimate(f.trx, f.orgId, null, {
      branchId: f.on, customerId: f.c.qc, date: '2026-11-10', expiryDate: '2026-12-10', status: 'sent', lines: [{ itemId: f.i.part, qty: 1 }],
    });
    const e = await f.trx.selectFrom('estimates').select(['total']).where('id', '=', est.id).executeTakeFirstOrThrow();
    assert.equal(cents(e.total), 114_98);
    const sold = await inv(f, f.c.qc, [{ itemId: f.i.part, qty: 1 }]);
    const cn = await createCreditNote(f.trx, f.orgId, null, {
      branchId: f.on, customerId: f.c.qc, date: '2026-11-20', reason: 'Returned', againstInvoiceId: sold.id, lines: [{ itemId: f.i.part, qty: 1 }],
    });
    const c = await f.trx.selectFrom('credit_notes').select(['total', 'journal_entry_id']).where('id', '=', cn.id).executeTakeFirstOrThrow();
    assert.equal(cents(c.total), 114_98, 'the customer is credited what the invoice charged');
    assert.equal(await onAccount(f, Number(c.journal_entry_id), CODE.ROUNDING), 0, 'nothing to a rounding account');
  });
});

test('a freight charge spreads its PST as landed cost, as the bill posted it', async () => {
  await canadian(async (f) => {
    // British Columbia: $100 of freight + GST $5 (claimed back) + PST $7 (cost).
    const bill = await createBill(f.trx, f.orgId, null, {
      branchId: f.bc, vendorId: f.v.bc, vendorInvoiceNo: 'FRT-1', date: '2026-11-05', dueDate: '2026-12-05',
      lines: [{ description: 'Freight', accountId: f.acc[CODE.PURCHASES], qty: 1, ratePaise: 100_00, gstRatePct: 12 }],
    });
    const line = (await chargeLines(f.trx, f.orgId)).find((l) => l.billId === String(bill.id));
    assert.equal(line?.costPaise, 107_00, 'the taxable value and the PST; not the GST, which is claimed back');
  });
});

test.after(async () => {
  await db.destroy();
});
