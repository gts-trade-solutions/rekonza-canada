// Canadian payroll and returns, the rest (migrations 153–155): a bonus taxed by
// the bonus method, a commission employee on Form TD1X, Part XIII tax held
// back on an expense paid to a non-resident, and the XML files for the CRA
// (T4, T5018, NR4 with the T619 transmittal) and Service Canada (ROE Web).
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/canada-efile.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { computeCaPay } from '../../lib/payroll/canada';
import { escapeXml, phoneParts, render, roeXml, splitName, t4Xml, x, type EfileFiler } from '../../lib/payroll/canada-efile';
import { db, type Trx } from '../../lib/server/db';
import { bootstrap } from '../../lib/server/seed/bootstrap';
import { accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { createBankAccount } from '../../lib/server/services/banking';
import { createExpense } from '../../lib/server/services/purchases';
import { nr4Return } from '../../lib/server/reports/canada-t2';
import { createCaEmployee, listCaEmployees, postCaRun, prepareCaRun, caRunDetail } from '../../lib/server/payroll/canada-payroll';
import { nr4File, roeFile, setEfileSettings, t4File, t5018File } from '../../lib/server/payroll/canada-efile';

test.after(() => db.destroy());

const none = { cppCents: 0, cpp2Cents: 0, eiCents: 0, qpipCents: 0, pensionableCents: 0 };
const pay = (extra: Partial<Parameters<typeof computeCaPay>[0]> & { grossCents: number }) => computeCaPay({
  year: 2026, province: 'ON', periods: 26, pensionableCents: extra.grossCents, insurableCents: extra.grossCents, ytd: none, ...extra,
});
const tax = (r: ReturnType<typeof computeCaPay>) => r.federalTaxCents + r.provincialTaxCents;

// ── The formulas ─────────────────────────────────────────────────────────────

test('a bonus is taxed by the bonus method: the year with it, less the year without it', () => {
  const regular = pay({ grossCents: 2_300_00 });
  const withBonus = pay({ grossCents: 2_300_00 + 5_000_00, bonusCents: 5_000_00 });
  const asIfPeriodic = pay({ grossCents: 2_300_00 + 5_000_00 });
  const extraFed = withBonus.federalTaxCents - regular.federalTaxCents;
  const extraProv = withBonus.provincialTaxCents - regular.provincialTaxCents;
  // About $59,800 a year: the bonus falls in the federal 14% and 20.5% brackets and Ontario's 5.05% and 9.15%.
  assert.ok(extraFed >= 0.13 * 5_000_00 && extraFed <= 0.21 * 5_000_00, `federal tax on the bonus ${extraFed}`);
  assert.ok(extraProv >= 0.04 * 5_000_00 && extraProv <= 0.12 * 5_000_00, `Ontario tax on the bonus ${extraProv}`);
  assert.ok(tax(withBonus) < tax(asIfPeriodic) - 300_00, 'far less than if the bonus were paid every period');
  assert.ok(withBonus.notes.some((n) => /bonus method/.test(n)));
  // An earlier bonus this year pushes the next one into a higher bracket, never a lower one.
  const second = pay({ grossCents: 2_300_00 + 5_000_00, bonusCents: 5_000_00, bonusYtdCents: 20_000_00 });
  assert.ok(second.federalTaxCents >= withBonus.federalTaxCents);
  // On a year's income of $5,000 or less, 15% of the bonus (10% federal in Quebec).
  const small = pay({ grossCents: 50_00 + 1_000_00, bonusCents: 1_000_00, periods: 52 });
  const smallRegular = pay({ grossCents: 50_00, periods: 52 });
  assert.equal(small.federalTaxCents - smallRegular.federalTaxCents, 150_00);
});

test('a commission employee on Form TD1X: the year\'s tax on the estimate less expenses, spread over each payment', () => {
  // $78,000 a year in 26 payments of $3,000, no expenses: close to the same pay as a salary.
  const salaried = pay({ grossCents: 3_000_00 });
  const td1x = pay({ grossCents: 3_000_00, commission: { annualCents: 78_000_00, expensesCents: 0 } });
  assert.ok(Math.abs(tax(td1x) - tax(salaried)) <= 3_00, `${tax(td1x)} vs ${tax(salaried)}`);
  // Expenses lower the tax; a larger single payment carries a larger share of the year's tax.
  const withExpenses = pay({ grossCents: 3_000_00, commission: { annualCents: 78_000_00, expensesCents: 12_000_00 } });
  assert.ok(tax(withExpenses) < tax(td1x) - 100_00);
  const bigPayment = pay({ grossCents: 6_000_00, commission: { annualCents: 78_000_00, expensesCents: 0 } });
  assert.ok(Math.abs(tax(bigPayment) - 2 * tax(td1x)) <= 2, 'tax in proportion to the payment: (T1 + T2) ÷ (I1 ÷ G)');
  assert.ok(td1x.notes.some((n) => /TD1X/.test(n)));
});

// ── The XML ─────────────────────────────────────────────────────────────────

const filer: EfileFiler = {
  name: 'Maple & Leaf Ltd', language: 'E',
  address: { line1: '100 King St W', line2: 'Suite 500', city: 'Toronto', province: 'ON', country: 'CAN', postalCode: 'M5X 1A9' },
  contact: { name: 'Pat Payroll', phone: '(416) 555-0199', extension: '12', email: 'payroll@maple.example' },
};

test('the XML helpers: escaping, empty tags left out, names and phone numbers', () => {
  assert.equal(escapeXml(`A&B <"x"> 'y'`), 'A&amp;B &lt;&quot;x&quot;&gt; &apos;y&apos;');
  assert.equal(render(x('A', [x('b', null), x('c', ''), x('d', [x('e', undefined)])])), '', 'an element with nothing in it drops out');
  assert.equal(render(x('A', [x('b', 0), x('c', 'v')])), '<A>\n  <b>0</b>\n  <c>v</c>\n</A>');
  assert.deepEqual(splitName('Jean-Paul Alexandre Tremblay'), { given: 'Jean-Paul', initial: 'A', surname: 'Tremblay' });
  assert.deepEqual(phoneParts('+1 (416) 555-0199'), { area: '416', number: '555-0199' });
  assert.equal(phoneParts('555-0199'), null);
});

test('the T4 file: T619 transmittal, slips and summary in the CRA\'s order', () => {
  const slip = {
    name: 'Ann Marie Lee', address: { line1: '5 Elm St', city: 'Ottawa', province: 'ON', postalCode: 'K1A 0B1', country: 'CAN' }, sin: '046 454 286',
    employeeNumber: 'E-1', province: 'ON', cppExempt: false, eiExempt: false, ppipExempt: null, dentalCode: 3 as const,
    box14: 60_000_00, box16: 3_500_00, box16A: 0, box17: 0, box17A: 0, box18: 980_00, box20: 0, box22: 9_000_00,
    box24: 60_000_00, box26: 60_000_00, box55: 0, box56: 0,
  };
  const { xml, problems } = t4Xml({ year: 2026, bn: '123456789RP0001', filer, submissionRef: 'T426AB', slips: [slip], employer: { cpp: 3_500_00, cpp2: 0, ei: 1_372_00 } });
  assert.deepEqual(problems, []);
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<Submission xmlns:xsi="http:\/\/www\.w3\.org\/2001\/XMLSchema-instance">/);
  const order = ['<T619>', '<TransmitterAccountNumber>', '<bn15>123456789RP0001</bn15>', '<sbmt_ref_id>T426AB</sbmt_ref_id>', '<summ_cnt>1</summ_cnt>', '<lang_cd>E</lang_cd>',
    '<TransmitterName>', '<l1_nm>Maple &amp; Leaf Ltd</l1_nm>', '<TransmitterCountryCode>CAN</TransmitterCountryCode>', '<cntc_area_cd>416</cntc_area_cd>', '<cntc_phn_nbr>555-0199</cntc_phn_nbr>',
    '<cntc_email_area>payroll@maple.example</cntc_email_area>', '</T619>', '<Return>', '<T4>', '<T4Slip>', '<snm>Lee</snm>', '<gvn_nm>Ann</gvn_nm>', '<init>M</init>',
    '<pstl_cd>K1A0B1</pstl_cd>', '<sin>046454286</sin>', '<empe_nbr>E-1</empe_nbr>', '<bn>123456789RP0001</bn>', '<cpp_qpp_xmpt_cd>0</cpp_qpp_xmpt_cd>', '<ei_xmpt_cd>0</ei_xmpt_cd>',
    '<rpt_tcd>O</rpt_tcd>', '<empt_prov_cd>ON</empt_prov_cd>', '<empr_dntl_ben_rpt_cd>3</empr_dntl_ben_rpt_cd>', '<T4_AMT>', '<empt_incamt>60000.00</empt_incamt>',
    '<cpp_cntrb_amt>3500.00</cpp_cntrb_amt>', '<empe_eip_amt>980.00</empe_eip_amt>', '<itx_ddct_amt>9000.00</itx_ddct_amt>', '<ei_insu_ern_amt>60000.00</ei_insu_ern_amt>',
    '<cpp_qpp_ern_amt>60000.00</cpp_qpp_ern_amt>', '</T4Slip>', '<T4Summary>', '<EMPR_NM>', '<tx_yr>2026</tx_yr>', '<slp_cnt>1</slp_cnt>', '<T4_TAMT>',
    '<tot_empt_incamt>60000.00</tot_empt_incamt>', '<tot_empr_cpp_amt>3500.00</tot_empr_cpp_amt>', '<tot_empr_eip_amt>1372.00</tot_empr_eip_amt>', '</T4Summary>', '</T4>', '</Return>', '</Submission>'];
  let at = 0;
  for (const piece of order) {
    const k = xml.indexOf(piece, at);
    assert.ok(k >= 0, `${piece} after position ${at}`);
    at = k;
  }
  assert.doesNotMatch(xml, /<cppe_cntrb_amt>|<prov_pip_xmpt_cd>|<qpp_cntrb_amt>/, 'empty optional amounts and codes are left out');
  // What would be refused is listed.
  const bad = t4Xml({ year: 2026, bn: '123456789RT0001', filer: { ...filer, contact: { ...filer.contact, phone: '' } }, submissionRef: 'X', slips: [{ ...slip, sin: null, address: {} }], employer: { cpp: 0, cpp2: 0, ei: 0 } });
  assert.ok(bad.problems.some((p) => /payroll account number/.test(p)));
  assert.ok(bad.problems.some((p) => /phone/.test(p)));
  assert.ok(bad.problems.some((p) => /no SIN/.test(p)));
  assert.match(bad.xml, /<sin>000000000<\/sin>/);
});

test('the ROE Web file: W-2.0 header, blocks in order, codes and formats from Appendix D', () => {
  const { xml, problems } = roeXml([{
    payrollRef: 'E-7', bn15: '123456789RP0001', payPeriodType: 'B', sin: '046454286', name: 'Sam Q Rivers',
    address: { line1: '12 Bay St', city: 'Toronto', province: 'ON', postalCode: 'M5J 2N8', country: 'CAN' },
    firstDayWorked: '2025-03-03', lastDayPaid: '2026-11-20', finalPeriodEnd: '2026-11-28', occupation: 'Analyst', reason: 'A',
    insurableHours: 1039.5, earningsCents: [2_100_00, 2_000_00, 0], vacation: { code: 1 },
    contact: { name: 'Pat Payroll', phone: '416-555-0199' }, language: 'E',
  }], { issue: 'D', vendor: 'Race Innovations', product: 'Rekonza Books', version: '2026.12' });
  assert.deepEqual(problems, []);
  assert.match(xml, /<ROEHEADER FileVersion="W-2\.0" SoftwareVendor="Race Innovations" ProductName="Rekonza Books" ProductVersion="2026\.12">/);
  assert.match(xml, /<ROE PrintingLanguage="E" Issue="D">/);
  for (const piece of ['<B3>E-7</B3>', '<B5>123456789RP0001</B5>', '<B6>B</B6>', '<B8>046454286</B8>', '<FN>Sam</FN>', '<MN>Q</MN>', '<LN>Rivers</LN>', '<A1>12 Bay St</A1>',
    '<A2>Toronto ON</A2>', '<PC>M5J2N8</PC>', '<B10>2025-03-03</B10>', '<B12>2026-11-28</B12>', '<CD>U</CD>', '<B15A>1040</B15A>',
    '<PP nbr="1">', '<AMT>2100.00</AMT>', '<PP nbr="3">', '<AMT>0.00</AMT>', '<CD>A00</CD>', '<AC>416</AC>', '<TEL>5550199</TEL>', '<VP nbr="1">', '<B20>E</B20>']) {
    assert.ok(xml.includes(piece), piece);
  }
  assert.ok(xml.indexOf('<B5>') < xml.indexOf('<B9>') && xml.indexOf('<B9>') < xml.indexOf('<B15A>') && xml.indexOf('<B15C>') < xml.indexOf('<B16>'));
  // A quit is never expected back; a missing reason and SIN are named.
  const quit = roeXml([{ payrollRef: 'E-8', bn15: '123456789RP0001', payPeriodType: 'M', sin: null, name: 'Lee', address: {}, firstDayWorked: '2026-01-01', lastDayPaid: '2026-06-30',
    finalPeriodEnd: '2026-06-30', reason: '', insurableHours: 100, earningsCents: [50], contact: { name: 'Pat', phone: '' }, language: 'F' }], { issue: 'S', vendor: 'V', product: 'P' });
  assert.ok(quit.problems.some((p) => /SIN/.test(p)) && quit.problems.some((p) => /reason/.test(p)) && quit.problems.some((p) => /\$1\.00/.test(p)));
  assert.match(roeXml([{ payrollRef: 'E', bn15: '123456789RP0001', payPeriodType: 'W', sin: '046454286', name: 'A B', address: {}, firstDayWorked: '2026-01-01', lastDayPaid: '2026-02-01',
    finalPeriodEnd: '2026-02-07', reason: 'E', insurableHours: 10, earningsCents: [500_00], contact: { name: 'P Q', phone: '4165550199' }, language: 'E' }], { issue: 'S', vendor: 'V', product: 'P' }).xml,
  /<B14>\s*<CD>N<\/CD>\s*<\/B14>[\s\S]*<CD>E00<\/CD>/);
});

// ── In the books ────────────────────────────────────────────────────────────

interface Fx { trx: Trx; orgId: number; branchId: number; bank: number; acc: Record<string, number> }

async function company(fn: (f: Fx) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const created = await bootstrap(trx, {
        minimal: true,
        org: { name: 'E-file Test Ltd', email: `ef-${stamp}@example.ca`, country: 'CA', gstRegistrationType: 'regular' },
        branch: { name: 'Toronto', stateCode: 'ON', gstin: `1${stamp.slice(-8)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
        admin: { name: 'Admin', email: `ef-admin-${stamp}@example.ca`, password: 'Maple@2026Test' },
      });
      await trx.updateTable('branches').set({ address: '200 Front St W' }).where('org_id', '=', created.orgId).execute();
      const bank = await createBankAccount(trx, created.orgId, null, { kind: 'bank', name: 'Chequing' });
      await fn({ trx, orgId: created.orgId, branchId: Object.values(created.branches)[0], bank: bank.id, acc: (await accountIds(trx, created.orgId)) as Record<string, number> });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

const settings = (f: Fx) => setEfileSettings(f.trx, f.orgId, null, {
  contactName: 'Pat Payroll', phone: '416-555-0199', extension: '', email: 'payroll@example.ca', language: 'E', dentalCode: 2, payrollAccount: null, constructionAccount: null,
});

test('Part XIII tax on an expense paid to a non-resident: held back, in its own payable, on the NR4 and its file', async () => {
  await company(async (f) => {
    await settings(f);
    await f.trx.updateTable('organizations').set({ ca_nr_account: 'NRA123456' }).where('id', '=', f.orgId).execute();
    const lender = Number((await f.trx.insertInto('contacts').values({
      org_id: f.orgId, kind: 'vendor', display_name: 'Ohio Capital LLC', state_code: '96', gst_treatment: 'overseas', currency: 'CAD', country: 'US',
      ca_nr4_code: '11', ca_nr4_rate: '0.000', ca_recipient_type: 3, ca_foreign_tax_id: '12-3456789',
      billing_address: '1 Market St', billing_city: 'Columbus', billing_state: 'OH', billing_pincode: '43215', billing_country: 'US',
    } as never).executeTakeFirstOrThrow()).insertId);
    const licensor = Number((await f.trx.insertInto('contacts').values({
      org_id: f.orgId, kind: 'vendor', display_name: 'Lyon Design SARL', state_code: '96', gst_treatment: 'overseas', currency: 'CAD', country: 'FR',
      ca_nr4_code: '38', ca_nr4_rate: '10.000', ca_recipient_type: 3, billing_address: '3 Rue X', billing_city: 'Lyon', billing_country: 'FR',
    } as never).executeTakeFirstOrThrow()).insertId);
    const e = await createExpense(f.trx, f.orgId, null, {
      branchId: f.branchId, date: '2026-08-04', accountId: f.acc[CODE.PROFESSIONAL], paidThroughBankAccountId: f.bank, amountPaise: 2_000_00, vendorId: licensor,
    });
    assert.ok(e.warnings?.some((w) => /Part XIII tax of 200\.00/.test(w)));
    const row = await f.trx.selectFrom('expenses').select(['tds_section', 'tds_rate_pct', 'tds_amount']).where('id', '=', e.id).executeTakeFirstOrThrow();
    assert.equal(row.tds_section, 'NR4-38');
    assert.equal(Number(row.tds_amount), 200);
    const lines = await f.trx.selectFrom('journal_lines').select(['account_id', 'debit', 'credit']).where('entry_id', '=', e.journalEntryId).execute();
    const bankLedger = (await f.trx.selectFrom('bank_accounts').select('ledger_account_id').where('id', '=', f.bank).executeTakeFirstOrThrow()).ledger_account_id;
    assert.equal(Number(lines.find((l) => l.account_id === bankLedger)!.credit), 1_800, 'the non-resident is paid the rest');
    assert.equal(Number(lines.find((l) => l.account_id === f.acc[CODE.TCS_PAYABLE])!.credit), 200);
    // Interest at a treaty rate of 0%: reported, nothing held back.
    await createExpense(f.trx, f.orgId, null, { branchId: f.branchId, date: '2026-09-30', accountId: f.acc[CODE.PROFESSIONAL], paidThroughBankAccountId: f.bank, amountPaise: 500_00, vendorId: lender });

    const r = await nr4Return(f.trx, f.orgId, 2026);
    assert.equal(r.slips.length, 2);
    assert.equal(r.slips.find((s) => s.incomeCode === '38')!.box17, 200_00);
    assert.equal(r.slips.find((s) => s.incomeCode === '11')!.box16, 500_00, 'interest paid to the US vendor is on the NR4');
    assert.deepEqual(r.months.map((m) => [m.period, m.withheldPaise]), [['2026-08', 200_00]]);

    const file = await nr4File(f.trx, f.orgId, 2026);
    assert.equal(file.count, 2);
    for (const piece of ['<nr4>NRA123456</nr4>', '<ENTPRS_NM>', '<l1_nm>Ohio Capital LLC</l1_nm>', '<ste_cd>OH</ste_cd>', '<cntry_cd>USA</cntry_cd>', '<fgn_pstl_cd>43215</fgn_pstl_cd>',
      '<tx_cntry_cd>USA</tx_cntry_cd>', '<fssn_nbr>12-3456789</fssn_nbr>', '<inc_1_tcd>11</inc_1_tcd>', '<crcy_1_cd>CAD</crcy_1_cd>', '<gro_1_incamt>500.00</gro_1_incamt>',
      '<ste_cd>ZZ</ste_cd>', '<nr_tx_1_amt>200.00</nr_tx_1_amt>', '<tot_gro_1_incamt>2500.00</tot_gro_1_incamt>', '<tot_nr_tx_1_amt>200.00</tot_nr_tx_1_amt>']) {
      assert.ok(file.text.includes(piece), piece);
    }
    assert.ok(file.problems.some((p) => /Lyon Design SARL: no foreign tax number/.test(p)), 'the French licensor has no tax number on file');
  });
});

test('pay runs: a TD1X employee and a bonus; the T4 and ROE files from posted pay', async () => {
  await company(async (f) => {
    await settings(f);
    const sal = await createCaEmployee(f.trx, f.orgId, {
      branchId: f.branchId, code: 'S1', name: 'Sara Ng', dateOfJoining: '2026-01-01', sin: '046454286', payFrequency: 'biweekly', payType: 'salary', annualSalaryPaise: 60_000_00,
      home: { line1: '9 Oak Ave', city: 'Toronto', province: 'ON', postalCode: 'm4b1b3' },
    });
    const rep = await createCaEmployee(f.trx, f.orgId, {
      branchId: f.branchId, code: 'C1', name: 'Carl Diaz', dateOfJoining: '2026-01-01', sin: '130692544', payFrequency: 'biweekly', payType: 'salary', annualSalaryPaise: 78_000_00,
      td1xIncomePaise: 78_000_00, td1xExpensesPaise: 12_000_00, dateOfLeaving: '2026-01-23', roeReason: 'E',
    });
    await assert.rejects(createCaEmployee(f.trx, f.orgId, {
      branchId: f.branchId, code: 'X', name: 'Bad Form', dateOfJoining: '2026-01-01', payFrequency: 'biweekly', payType: 'salary', annualSalaryPaise: 1_00, td1xIncomePaise: 1_000_00, td1xExpensesPaise: 2_000_00,
    }), /cannot be more than the remuneration/);
    const list = await listCaEmployees(f.trx, f.orgId);
    assert.equal(list.find((e) => e.code === 'S1')!.home.postalCode, 'M4B 1B3');
    assert.equal(list.find((e) => e.code === 'C1')!.td1xExpensesPaise, 12_000_00);

    const run = await prepareCaRun(f.trx, f.orgId, null, { frequency: 'biweekly', payDate: '2026-01-23', periodStart: '2026-01-10', periodEnd: '2026-01-23', inputs: { [sal]: { bonusPaise: 5_000_00 } } });
    assert.ok(run.notes.some((n) => /bonus method/.test(n)) && run.notes.some((n) => /TD1X/.test(n)));
    const d = await caRunDetail(f.trx, f.orgId, run.runId);
    const lineOf = (id: number) => (d.lines as { employeeId: string; federalTaxPaise: number; provincialTaxPaise: number; grossPaise: number }[]).find((l) => Number(l.employeeId) === id)!;
    const expectSal = computeCaPay({ year: 2026, province: 'ON', periods: 26, grossCents: lineOf(sal).grossPaise, pensionableCents: lineOf(sal).grossPaise, insurableCents: lineOf(sal).grossPaise, ytd: none, bonusCents: 5_000_00, bonusYtdCents: 0 });
    assert.equal(lineOf(sal).federalTaxPaise, expectSal.federalTaxCents, 'the run taxes the bonus by the bonus method');
    const expectRep = computeCaPay({ year: 2026, province: 'ON', periods: 26, grossCents: lineOf(rep).grossPaise, pensionableCents: lineOf(rep).grossPaise, insurableCents: lineOf(rep).grossPaise, ytd: none, commission: { annualCents: 78_000_00, expensesCents: 12_000_00 } });
    assert.equal(lineOf(rep).federalTaxPaise, expectRep.federalTaxCents, 'and the TD1X employee by the commission method');
    await postCaRun(f.trx, f.orgId, null, run.runId);

    const t4 = await t4File(f.trx, f.orgId, 2026);
    assert.equal(t4.count, 2);
    const bn9 = (await f.trx.selectFrom('branches').select('gstin').where('org_id', '=', f.orgId).executeTakeFirstOrThrow()).gstin!.slice(0, 9);
    assert.ok(t4.text.includes(`<bn15>${bn9}RP0001</bn15>`), 'the payroll account from the business number');
    assert.ok(t4.text.includes('<empr_dntl_ben_rpt_cd>2</empr_dntl_ben_rpt_cd>'));
    assert.ok(t4.text.includes('<pstl_cd>M4B1B3</pstl_cd>'));
    assert.ok(t4.problems.some((p) => /Carl Diaz: no complete home address/.test(p)));
    assert.ok(!t4.problems.some((p) => /Sara Ng/.test(p)));

    const roe = await roeFile(f.trx, f.orgId, [rep], 'D');
    assert.match(roe.fileName, /^ROE_\d{8}\.BLK$/);
    assert.ok(roe.text.includes('<CD>E00</CD>') && roe.text.includes('<B14>') && roe.text.includes('<CD>N</CD>'));
    assert.ok(roe.text.includes(`<B5>${bn9}RP0001</B5>`));
    assert.ok(roe.problems.some((p) => /home address/.test(p)));

    // T5018: nothing to report is said, not an empty file passed off as done.
    const t5 = await t5018File(f.trx, f.orgId, 2026);
    assert.equal(t5.count, 0);
    assert.ok(t5.problems.some((p) => /nothing to file/.test(p)));
  });
});
