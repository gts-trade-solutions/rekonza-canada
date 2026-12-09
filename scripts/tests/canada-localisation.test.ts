// A Canadian company is shown Canada's words and ways, not India's
// (2026-12-09): the ways to pay, what bank lines say, and the rest of the
// screens a sweep of every page found speaking of India.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/canada-localisation.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { PAYMENT_MODES, defaultMode, modeLabel, modeOptions } from '../../lib/payment-modes';
import { modeFromNarration } from '../../lib/bank-match-score';

test('payment modes: each country is offered its own, and a saved payment keeps its mode', () => {
  const ca = modeOptions('CA').map((o) => o.value);
  const ind = modeOptions('IN').map((o) => o.value);
  assert.deepEqual(ca.slice(0, 3), ['eft', 'etransfer', 'wire'], 'EFT, Interac e-Transfer and wire first');
  for (const m of ['neft', 'rtgs', 'imps', 'upi']) assert.ok(!ca.includes(m as never), `${m} is not offered in Canada`);
  for (const m of ['eft', 'wire', 'etransfer']) assert.ok(!ind.includes(m as never), `${m} is not offered in India`);
  assert.ok(modeOptions('CA', 'neft').some((o) => o.value === 'neft'), 'an older payment saved as NEFT keeps it when edited');
  assert.equal(defaultMode('CA'), 'eft');
  assert.equal(defaultMode('IN'), 'neft');
  assert.equal(modeLabel('etransfer', 'CA'), 'Interac e-Transfer');
  assert.equal(modeLabel('netbanking', 'CA'), 'Online banking');
  assert.equal(modeLabel('netbanking', 'IN'), 'Net banking');
  assert.equal(modeLabel('neft', 'IN'), 'NEFT');
  assert.ok(PAYMENT_MODES.length === 12);
});

test('bank lines: a Canadian bank\'s narration names its mode, and India\'s still read as before', () => {
  assert.equal(modeFromNarration('INTERAC E-TRF 1234 FROM ACME'), 'etransfer');
  assert.equal(modeFromNarration('E-TRANSFER RECEIVED J SMITH'), 'etransfer');
  assert.equal(modeFromNarration('INTERAC PURCHASE TIM HORTONS'), 'card');
  assert.equal(modeFromNarration('WIRE TSF DETROIT PARTS LLC'), 'wire');
  assert.equal(modeFromNarration('EFT DEPOSIT GREAT LAKES'), 'eft');
  assert.equal(modeFromNarration('BILL PAYMENT HYDRO ONE'), 'netbanking');
  assert.equal(modeFromNarration('NEFT/HDFC/KUMAR TRADERS'), 'neft', 'NEFT is not read as EFT');
  assert.equal(modeFromNarration('UPI/9876/PAYTM'), 'upi');
  assert.equal(modeFromNarration('CHQ 004512'), 'cheque');
});

test('print languages: French for a Canadian company, India\'s eight for an Indian one', async () => {
  const { printLanguagesFor } = await import('../../lib/print-languages');
  assert.deepEqual(printLanguagesFor('CA').map(([k]) => k), ['fr']);
  const ind = printLanguagesFor('IN').map(([k]) => k);
  assert.equal(ind.length, 8);
  assert.ok(!ind.includes('fr'));
});

test('money in words and on charts: thousand and million, never lakh, outside India; a Canadian cheque in dollars', async () => {
  const { internationalWords, chequeWords, indianWords } = await import('../../lib/billing/words');
  const { foreignWords } = await import('../../lib/invoice-format');
  const { formatValue, formatAxis, formatHeadline } = await import('../../lib/analytics/format');
  const { axisRupee } = await import('../../components/charts/chart-bits');
  const { setMoneyLocale, INDIA_MONEY } = await import('../../lib/money');
  assert.equal(internationalWords(1_234_567), 'One Million Two Hundred Thirty-Four Thousand Five Hundred Sixty-Seven');
  assert.equal(internationalWords(100_000), 'One Hundred Thousand');
  assert.equal(indianWords(100_000), 'One Lakh', "India's words are as they were");
  assert.equal(chequeWords(1_234_56), 'One Thousand Two Hundred Thirty-Four and 56/100 Dollars');
  assert.equal(chequeWords(100_000_000), 'One Million and 00/100 Dollars');
  assert.equal(foreignWords(150_000_50, 'USD'), 'US Dollar One Hundred Fifty Thousand and Fifty Cents Only', 'an export invoice in dollars says thousand, not lakh');

  // In India, as before.
  setMoneyLocale(INDIA_MONEY);
  assert.equal(formatValue(1_234_567, 'inr'), '₹12,34,567');
  assert.equal(formatAxis(180_000, 'inr'), '₹1.8L');
  assert.equal(axisRupee(180_000), '₹1.8L');
  // In a Canadian company.
  setMoneyLocale({ currency: 'CAD', locale: 'en-CA' });
  try {
    assert.equal(formatValue(1_234_567, 'inr'), '$1,234,567');
    assert.equal(formatAxis(180_000, 'inr'), '$180K');
    assert.equal(formatAxis(1_250_000, 'inr'), '$1.3M');
    assert.equal(formatHeadline(2_500_000, 'inr'), '$2.5M');
    assert.equal(axisRupee(180_000), '$180K');
    assert.equal(axisRupee(1_800_000), '$1.8M');
  } finally {
    setMoneyLocale(INDIA_MONEY);
  }
});

test('fiscal year: the date filters follow the company\'s year, April for India and January for a calendar year', async () => {
  const dr = await import('../../lib/date-range');
  try {
    dr.setFyStartMonth(1);
    assert.equal(dr.fyOf('2026-02-10'), 2026);
    assert.deepEqual(dr.fyRange(2026), { from: '2026-01-01', to: '2026-12-31' });
    assert.equal(dr.fyLabel(2026), '2026');
    assert.equal(dr.quarterOf('2026-02-10'), 'Q1');
    assert.deepEqual(dr.quarterRange(2026, 'Q4'), { from: '2026-10-01', to: '2026-12-31' });
    assert.equal(dr.fyQuarters()[0].label, 'Q1 · Jan – Mar');
    assert.equal(dr.fyMonths(2026)[0].key, '2026-01');
    assert.equal(dr.presetRange('this_fy', '2026-12-09').from, '2026-01-01');
    assert.deepEqual(dr.presetRange('prev_fy', '2026-12-09'), { from: '2025-01-01', to: '2025-12-31' });
    assert.equal(dr.fyLabelText('2026-27'), '2026');
    assert.equal(dr.fyStoredLabel('2026-12-09'), '2026-27');
    dr.setFyStartMonth(4);
    assert.equal(dr.fyOf('2026-02-10'), 2025);
    assert.deepEqual(dr.fyRange(2026), { from: '2026-04-01', to: '2027-03-31' });
    assert.equal(dr.fyLabel(2026), '2026-27');
    assert.equal(dr.quarterOf('2026-02-10'), 'Q4');
    assert.deepEqual(dr.quarterRange(2025, 'Q4'), { from: '2026-01-01', to: '2026-03-31' });
    assert.equal(dr.fyQuarters()[0].label, 'Q1 · Apr – Jun');
    assert.equal(dr.presetRange('this_fy', '2026-12-09').from, '2026-04-01');
    assert.equal(dr.fyLabelText('2026-27'), '2026-27');
    dr.setFyStartMonth(7);
    assert.deepEqual(dr.fyRange(2026), { from: '2026-07-01', to: '2027-06-30' });
    assert.equal(dr.quarterOf('2027-02-01'), 'Q3');
  } finally {
    dr.setFyStartMonth(4);
  }
});

test('screens: India\'s exceptions and help are kept to India, and Canada reads its own', async () => {
  const { exceptionKindsFor } = await import('../../lib/exceptions');
  const ca = exceptionKindsFor('CA').map(([k]) => k);
  for (const k of ['irn_pending', 'irn_failed', 'msme_due']) assert.ok(!ca.includes(k as never), `${k} is India's`);
  assert.ok(exceptionKindsFor('IN').some(([k]) => k === 'msme_due'));

  const { helpFor } = await import('../../lib/help');
  const caHelp = helpFor('CA').map((t) => t.id);
  assert.ok(caHelp.includes('salestax-ca') && !caHelp.includes('gst') && !caHelp.includes('tds'), 'Canada reads its own sales tax help, not GST and TDS');
  const inHelp = helpFor('IN').map((t) => t.id);
  assert.ok(inHelp.includes('gst') && !inHelp.includes('salestax-ca'));
});

test('assistant: a Canadian company is offered its own tax tools and told its own money, year and adviser', async () => {
  const { toolSpecsFor, hiddenAreas } = await import('../../lib/server/ai/tools');
  const ca = toolSpecsFor('admin', null, 'CA').map((t) => t.name);
  const ind = toolSpecsFor('admin', null, 'IN').map((t) => t.name);
  for (const t of ['get_sales_tax_return', 'get_canadian_payroll', 'get_tax_deadlines']) {
    assert.ok(ca.includes(t), `${t} for Canada`);
    assert.ok(!ind.includes(t), `${t} not for India`);
  }
  for (const t of ['get_gst_summary', 'get_tds_summary', 'get_compliance_calendar', 'get_payroll_summary']) {
    assert.ok(ind.includes(t), `${t} for India`);
    assert.ok(!ca.includes(t), `${t} not for Canada`);
  }
  const payables = toolSpecsFor('admin', null, 'CA').find((t) => t.name === 'get_payables');
  assert.ok(payables && !/MSME/.test(payables.description), 'no MSME rule told to a Canadian company\'s model');
  assert.ok(hiddenAreas('sales', 'CA').some((h) => /GST\/HST/.test(h)));
  assert.ok(!hiddenAreas('sales', 'CA').some((h) => /TDS/.test(h)));

  const { buildSystemPrompt } = await import('../../lib/server/ai/prompt');
  const caPrompt = buildSystemPrompt({ orgName: 'Maple', userName: 'Pat', role: 'admin', today: '2026-12-09', fyStart: '2026-01-01', country: 'CA', fyStartMonth: 1, hidden: [] });
  assert.match(caPrompt, /Canadian dollars/);
  assert.match(caPrompt, /January to December/);
  assert.match(caPrompt, /FY 2026\b/);
  assert.match(caPrompt, /\$1,234,567\.89/);
  assert.match(caPrompt, /CPA/);
  assert.doesNotMatch(caPrompt, /rupees|India|chartered accountant should|₹/);
  const inPrompt = buildSystemPrompt({ orgName: 'Race', userName: 'Arun', role: 'admin', today: '2026-12-09', fyStart: '2026-04-01', hidden: [] });
  assert.match(inPrompt, /Indian rupees/);
  assert.match(inPrompt, /FY 2026-27/);

  const { planTools, extractPeriod, fyStartMonthFromMessages, countryFromMessages } = await import('../../lib/server/ai/standin');
  const offered = new Set(ca);
  assert.deepEqual(planTools('How much GST/HST do we owe for the last reporting period after input tax credits?', offered, '2026-12-09', 1).map((p) => p.name), ['get_sales_tax_return']);
  assert.ok(planTools('What is due to the CRA this month?', offered, '2026-12-09', 1).some((p) => p.name === 'get_tax_deadlines'));
  assert.ok(planTools('What did the last pay run cost?', offered, '2026-12-09', 1).some((p) => p.name === 'get_canadian_payroll'));
  assert.ok(!planTools('How much GST/HST do we owe?', offered, '2026-12-09', 1).some((p) => p.name === 'get_payables'), 'tax owed is not owed to suppliers');
  assert.deepEqual(extractPeriod('sales last financial year', '2026-12-09', 1), { from: '2025-01-01', to: '2025-12-31' });
  assert.deepEqual(extractPeriod('sales last quarter', '2026-12-09', 1), { from: '2026-07-01', to: '2026-09-30' });
  assert.deepEqual(extractPeriod('profit for FY 2025', '2026-12-09', 1), { from: '2025-01-01', to: '2025-12-31' });
  assert.deepEqual(extractPeriod('sales last financial year', '2026-12-09'), { from: '2025-04-01', to: '2026-03-31' });
  const messages = [{ role: 'system' as const, content: caPrompt }];
  assert.equal(fyStartMonthFromMessages(messages), 1);
  assert.equal(countryFromMessages(messages), 'CA');
  assert.equal(countryFromMessages([{ role: 'system' as const, content: inPrompt }]), 'IN');
});

test('names, numbers and deadlines: a Canadian company sends packing slips, numbers in its own year, and marks its returns filed', async () => {
  const { salesDoc, challanTypes, challanTypeLabel } = await import('../../components/sales/sales-docs');
  const { printNoun } = await import('../../lib/print-doc');
  const { prefModule, prefsLabel } = await import('../../components/settings/pref-modules');
  assert.equal(salesDoc('challan', 'CA').plural, 'Packing Slips');
  assert.equal(salesDoc('challan', 'CA').numberLabel, 'Packing Slip#');
  assert.equal(salesDoc('challan', 'CA').base, '/sales/challans', 'one screen, two names');
  assert.equal(salesDoc('challan', 'IN').plural, 'Delivery Challans');
  assert.equal(salesDoc('estimate', 'CA').plural, 'Quotes');
  assert.ok(!challanTypes('CA').some((t) => t.value === 'liquid_gas'), "Rule 55's liquid-gas case is India's alone");
  assert.ok(challanTypes('IN').some((t) => t.value === 'liquid_gas'));
  assert.equal(challanTypeLabel('job_work', 'CA'), 'Sent to a Contractor');
  assert.equal(challanTypeLabel('liquid_gas', 'CA'), 'Supply of Liquid Gas', 'an older slip keeps the reason it was saved with');
  assert.equal(printNoun('challan', 'CA'), 'packing slip');
  assert.equal(printNoun('challan', 'IN'), 'delivery challan');
  assert.equal(prefModule('delivery-challans', true).title, 'Packing Slips');
  assert.equal(prefsLabel('challan', true), 'Packing Slip Preferences');
  assert.equal(prefsLabel('challan', false), 'Delivery Challan Preferences');

  const { db } = await import('../../lib/server/db');
  const { bootstrap } = await import('../../lib/server/seed/bootstrap');
  const { listSeries } = await import('../../lib/server/services/numbering');
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'Numbering Test Ltd', email: `num-${stamp}@example.ca`, country: 'CA', gstRegistrationType: 'regular', provincialRegistrations: {}, filingFrequency: 'quarterly' },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: `${stamp.slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Admin', email: `num-admin-${stamp}@example.ca`, password: 'Maple@2026Test' },
      });
      await trx.insertInto('sequences').values([{ org_id: created.orgId, name: 'RCPT:2026', next_value: 4 }, { org_id: created.orgId, name: 'BILL:2025', next_value: 9 }]).execute();
      const series = await listSeries(trx, created.orgId, '2026-12-09');
      const inv = series.find((x) => x.scope === 'branch' && x.docType === 'INV')!;
      assert.equal(inv.fyLabel, '2026', 'a calendar year');
      assert.equal(inv.label, 'Invoices');
      assert.equal(inv.gst, false, 'no 16-character GST limit in Canada');
      assert.equal(series.find((x) => x.docType === 'DC')!.label, 'Packing slips');
      const rcpt = series.filter((x) => x.scope === 'org');
      assert.deepEqual(rcpt.map((x) => [x.docType, x.nextNumber]), [['RCPT', 4]], "this year's receipts are listed; last year's bills are not");

      // Tax deadlines: a past return nobody marked filed is listed as such,
      // not dropped and not called overdue; marked filed, it is done.
      const { caDeadlines } = await import('../../lib/server/tax/canada-calendar');
      const window = { from: '2026-10-10', to: '2027-06-07', today: '2026-12-09', payroll: true };
      let rows = await caDeadlines(trx, created.orgId, window);
      const q3 = rows.find((r) => r.key === 'gsthst:2026-07-01');
      assert.ok(q3, 'the Q3 return, due 31 October, is still listed');
      assert.equal(q3!.status, 'unmarked');
      assert.equal(q3!.periodLabel, 'Q3 · Jul–Sep 2026');
      assert.equal(rows.find((r) => r.key === 'gsthst:2026-10-01')?.status, 'upcoming');
      assert.ok(!rows.some((r) => r.status === 'overdue'), 'a return is never overdue on a guess');
      await trx.insertInto('ca_deadline_filings').values({ org_id: created.orgId, deadline_key: 'gsthst:2026-07-01', filed_on: '2026-10-28', confirmation: 'CRA-123456' }).execute();
      rows = await caDeadlines(trx, created.orgId, window);
      const filed = rows.find((r) => r.key === 'gsthst:2026-07-01')!;
      assert.equal(filed.status, 'done');
      assert.deepEqual(filed.done, { on: '2026-10-28', reference: 'CRA-123456' });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
});

// Most of this never queries the database, and when nothing has, Kysely's
// db.destroy() does nothing: the mysql2 pool's idle timer, started when
// lib/server/db loads, would keep the process alive. End the pool itself.
test.after(async () => {
  const { pool } = await import('../../lib/server/db');
  await new Promise<void>((resolve) => pool.end(() => resolve()));
});
