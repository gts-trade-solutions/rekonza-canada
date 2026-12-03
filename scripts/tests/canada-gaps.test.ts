// The Canada checklist's remaining gaps, group 1 (migrations 148, 149):
// employees' expense claims repaid with a Canadian pay run, the AI's reading
// of Canadian bills and invoices, and Canadian import templates.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/canada-gaps.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { createBankAccount } from '../../lib/server/services/banking';
import { createCaEmployee, prepareCaRun, postCaRun, caRunDetail, deleteCaRun } from '../../lib/server/payroll/canada-payroll';
import { reviewClaim, saveClaim, listClaims } from '../../lib/server/payroll/claims';
import { updateClaim } from '../../lib/server/payroll/changes';
import { gstHstReturn } from '../../lib/server/reports/canada-sales-tax';
import { CA_RATES, capturedLines, reviewNotes, toCaptured } from '../../lib/server/ai/bill-capture';
import { CA_INVOICE_SPEC, invoiceNotes, toCapturedInvoice } from '../../lib/server/ai/invoice-capture';
import { columnFor, templateCsv, templateFor } from '../../lib/imports/templates';

const cents = (v: string | number) => Math.round(Number(v) * 100);

interface Fx { trx: Trx; orgId: number; branchId: number; acc: Record<string, number> }

async function company(fn: (f: Fx) => Promise<void>, opts: { qst?: boolean } = {}) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'Claims Test Ltd', email: `gaps-${stamp}@example.ca`, country: 'CA', gstRegistrationType: 'regular', provincialRegistrations: opts.qst ? { QC: '1234567890TQ0001' } : {}, filingFrequency: 'quarterly' },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: `${stamp.slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Admin', email: `gaps-admin-${stamp}@example.ca`, password: 'Maple@2026Test' },
      });
      await createBankAccount(trx, created.orgId, null, { kind: 'bank', name: 'Chequing' });
      await fn({ trx, orgId: created.orgId, branchId: Object.values(created.branches)[0], acc: (await accountIds(trx, created.orgId)) as Record<string, number> });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const employee = (f: Fx, code: string) => createCaEmployee(f.trx, f.orgId, {
  branchId: f.branchId, code, name: `Employee ${code}`, dateOfJoining: '2026-01-01', sin: '046454286',
  payFrequency: 'biweekly', payType: 'salary', annualSalaryPaise: 52_000_00,
});

test('expense claims: repaid beside net pay, untaxed, with the receipts\' tax claimed back (half on meals)', async () => {
  await company(async (f) => {
    const ann = await employee(f, 'A1');
    // Validation.
    await assert.rejects(saveClaim(f.trx, f.orgId, null, { employeeId: ann, claimDate: '2026-11-05', category: 'Travel', amountPaise: 100_00 }), /which province/);
    await assert.rejects(saveClaim(f.trx, f.orgId, null, { employeeId: ann, claimDate: '2026-11-05', category: 'Travel', amountPaise: 100_00, province: 'ON', qstPaise: 5_00 }), /only in Quebec/);
    await assert.rejects(saveClaim(f.trx, f.orgId, null, { employeeId: ann, claimDate: '2026-11-05', category: 'Travel', amountPaise: 113_00, province: 'ON', gstPaise: 20_00 }), /at most 13\.00/);

    // $113 of office supplies in Ontario (HST $13), and $56.50 of meals in Ontario (HST $6.50, half of it claimable).
    const supplies = await saveClaim(f.trx, f.orgId, null, { employeeId: ann, claimDate: '2026-11-05', category: 'Office supplies', amountPaise: 113_00, province: 'ON', gstPaise: 13_00 });
    const meals = await saveClaim(f.trx, f.orgId, null, { employeeId: ann, claimDate: '2026-11-06', category: 'Meals and entertainment', amountPaise: 56_50, province: 'ON', gstPaise: 6_50 });
    // $105 of fuel in Alberta (GST $5).
    const fuel = await saveClaim(f.trx, f.orgId, null, { employeeId: ann, claimDate: '2026-11-07', category: 'Fuel', amountPaise: 105_00, province: 'AB', gstPaise: 5_00 });
    const waiting = await saveClaim(f.trx, f.orgId, null, { employeeId: ann, claimDate: '2026-11-08', category: 'Travel', amountPaise: 40_00, province: 'ON', gstPaise: 0 });
    for (const id of [supplies, meals, fuel]) await reviewClaim(f.trx, f.orgId, null, id, { approve: true });

    const { runId } = await prepareCaRun(f.trx, f.orgId, null, { frequency: 'biweekly', payDate: '2026-11-20', periodStart: '2026-11-01', periodEnd: '2026-11-14' });
    const line = (await caRunDetail(f.trx, f.orgId, runId)).lines[0];
    assert.equal(line.reimbursementPaise, 274_50, 'the three approved claims; the waiting one is not repaid');
    assert.equal(line.grossPaise, 2_000_00, 'a repaid expense is not pay');
    const withheld = line.cppPaise + line.cpp2Paise + line.eiPaise + line.qpipPaise + line.federalTaxPaise + line.provincialTaxPaise;
    assert.equal(line.netPaise, line.grossPaise - withheld + 274_50, 'paid out beside net pay');
    const claims = await listClaims(f.trx, f.orgId);
    assert.equal(claims.find((c) => c.id === String(waiting))?.caRun, null);
    assert.equal(claims.find((c) => c.id === String(fuel))?.caRun?.payDate, '2026-11-20');

    // Changed while the run is a draft: it leaves the run, and the run's figures follow.
    await updateClaim(f.trx, f.orgId, null, fuel, { employeeId: ann, claimDate: '2026-11-07', category: 'Fuel', amountPaise: 105_00, province: 'AB', gstPaise: 5_00 });
    assert.equal((await caRunDetail(f.trx, f.orgId, runId)).lines[0].reimbursementPaise, 169_50);
    await reviewClaim(f.trx, f.orgId, null, fuel, { approve: true });
    await prepareCaRun(f.trx, f.orgId, null, { frequency: 'biweekly', payDate: '2026-11-20', runId });
    assert.equal((await caRunDetail(f.trx, f.orgId, runId)).lines[0].reimbursementPaise, 274_50);

    const entry = await postCaRun(f.trx, f.orgId, null, runId);
    const lines = await f.trx.selectFrom('journal_lines').select(['account_id', 'debit', 'credit']).where('entry_id', '=', entry).execute();
    const dr = (code: string) => lines.filter((l) => l.account_id === f.acc[code]).reduce((t, l) => t + cents(l.debit), 0);
    assert.equal(dr(CODE.ITC_IGST), 13_00 + 3_25, 'HST: all of it on supplies, half on meals');
    assert.equal(dr(CODE.ITC_CGST), 5_00, 'GST on the fuel bought in Alberta');
    assert.equal(dr(CODE.STAFF_REIMBURSEMENTS), 274_50 - 21_25, 'the rest is the expense');
    assert.equal(lines.reduce((t, l) => t + cents(l.debit), 0), lines.reduce((t, l) => t + cents(l.credit), 0), 'the entry balances');
    await assert.rejects(updateClaim(f.trx, f.orgId, null, supplies, { employeeId: ann, claimDate: '2026-11-05', category: 'Office supplies', amountPaise: 1_00, province: 'ON', gstPaise: 0 }), /repaid with the pay run of 2026-11-20, which is posted/);

    // The GST/HST return counts them as input tax credits of the pay day's quarter, and agrees with the ledger.
    const ret = await gstHstReturn(f.trx, f.orgId, { from: '2026-10-01', to: '2026-12-31' });
    assert.equal(ret.lines.line106, 21_25);
    assert.ok(ret.checks.every((c) => c.ok), JSON.stringify(ret.checks));
  });
});

test('expense claims: a deleted draft run lets its claims wait for the next', async () => {
  await company(async (f) => {
    const bea = await employee(f, 'B1');
    const id = await saveClaim(f.trx, f.orgId, null, { employeeId: bea, claimDate: '2026-11-05', category: 'Travel', amountPaise: 50_00, province: 'QC', gstPaise: 2_17, qstPaise: 4_33 });
    await reviewClaim(f.trx, f.orgId, null, id, { approve: true });
    const { runId } = await prepareCaRun(f.trx, f.orgId, null, { frequency: 'biweekly', payDate: '2026-11-20', periodStart: '2026-11-01', periodEnd: '2026-11-14' });
    await deleteCaRun(f.trx, f.orgId, runId);
    assert.equal((await listClaims(f.trx, f.orgId))[0].caRun, null);
    const next = await prepareCaRun(f.trx, f.orgId, null, { frequency: 'biweekly', payDate: '2026-11-20', periodStart: '2026-11-01', periodEnd: '2026-11-14' });
    const entry = await postCaRun(f.trx, f.orgId, null, next.runId);
    const lines = await f.trx.selectFrom('journal_lines').select(['account_id', 'debit']).where('entry_id', '=', entry).execute();
    const dr = (code: string) => lines.filter((l) => l.account_id === f.acc[code]).reduce((t, l) => t + cents(l.debit), 0);
    assert.equal(dr(CODE.ITC_SGST), 4_33, 'the QST is claimed back when the company is registered for it');
    assert.equal(dr(CODE.ITC_CGST), 2_17);
  }, { qst: true });
});

test('AI capture: a Canadian bill is read in Canadian terms', () => {
  assert.match(CA_INVOICE_SPEC.prompt, /Canadian invoice/);
  assert.match(JSON.stringify(CA_INVOICE_SPEC.schema), /GST\/HST registration number/);
  const bill = toCaptured({
    vendor_name: 'Bay Street Supplies', vendor_gstin: '123456782 rt 0001', invoice_number: 'BSS-1', invoice_date: '2026-11-04', due_date: null,
    lines: [{ description: 'Racking', hsn_sac: '7308', quantity: 2, unit_rate: 100, gst_rate_pct: 13 }, { description: 'Freight', hsn_sac: null, quantity: 1, unit_rate: 50, gst_rate_pct: 13.2 }],
    taxable_total: 250, tax_total: 32.5, grand_total: 282.5,
  }, 'CA');
  assert.equal(bill.vendorGstin, '123456782RT0001', 'written as the contacts hold it');
  assert.equal(bill.lines[0].hsnSac, null, 'no HSN in Canada');
  assert.equal(bill.lines[1].gstRatePct, 13, 'an odd rate taken to the nearest Canadian one');
  assert.deepEqual(capturedLines([{ description: 'x', quantity: 1, unit_rate: 1, gst_rate_pct: 14.9 }], 'CA').map((l) => l.gstRatePct), [14.975]);
  assert.ok(CA_RATES.includes(12));
  const notes = reviewNotes({ ...bill, vendorGstin: null }, 'CA');
  assert.ok(notes.some((n) => /No GST\/HST number/.test(n)), notes.join(' | '));
  assert.ok(!reviewNotes(bill, 'CA').some((n) => /GSTIN/.test(n)));
  const inv = toCapturedInvoice({ seller_name: 'Us', seller_gstin: '123456782RT0001', seller_state: 'ON', buyer_name: 'Them', buyer_gstin: null, buyer_state: null, invoice_number: 'INV/2026/0099-LONG-NUMBER', invoice_date: '2026-11-04', due_date: null, lines: [], taxable_total: null, tax_total: null, grand_total: null }, 'CA');
  const inNotes = invoiceNotes(inv, 'sale', 'gstin', 'CA');
  assert.ok(inNotes.some((n) => /No province/.test(n)), inNotes.join(' | '));
  assert.ok(!inNotes.some((n) => /16 characters/.test(n)), 'Canada has no 16-character limit');
});

test('import templates: Canadian headings, India\'s columns left out, both read', () => {
  const contacts = templateFor('contacts', 'CA').columns.map((c) => c.label);
  assert.ok(contacts.includes('GST/HST number') && contacts.includes('Province') && contacts.includes('Postal code'));
  assert.ok(!contacts.includes('PAN') && !contacts.includes('Udyam number') && !contacts.includes('GSTIN'));
  assert.ok(!templateFor('invoices', 'CA').columns.some((c) => c.key === 'hsn_sac' || c.key === 'export_igst'));
  assert.equal(templateFor('invoices', 'CA').columns.find((c) => c.key === 'gst_rate')?.label, 'Tax rate');
  assert.match(templateCsv('contacts', 'CA').split('\n')[1], /123456789RT0001/);
  assert.equal(columnFor('contacts', 'Province'), 'state');
  assert.equal(columnFor('contacts', 'GSTIN'), 'gstin', 'a file with India\'s headings is read the same');
  assert.equal(columnFor('expenses', 'Amount paid, with tax'), 'total');
  assert.equal(templateFor('contacts', 'IN'), templateFor('contacts'), 'an Indian company keeps its templates');
});

test.after(async () => {
  await db.destroy();
});
