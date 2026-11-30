// The client's query list ("rekonza quaries list.docx", 2026-11-30): all seven
// items through the screens, as the client would do them.
//
//   1. Banking: Export best matches (an Excel sheet filtered by its Match column)
//   2/4. HSN/SAC box autofills from GSTN's HSN/SAC master (SAC 9983 found)
//   3. Every new document's form shows the next number in its series
//   5. Payments Made / Received: an Uncategorised tab of banking's unmatched lines
//   6. The General Ledger (plain and customised) and Account Transactions name the customer or vendor
//   7. The ledger's own name heads the General Ledger, Zoho's Transaction Summary columns, Dr/Cr
//
//   FRESH=1 node scripts/e2e/qlist-items.mjs   (a brand-new company)
//   node scripts/e2e/qlist-items.mjs           (the demo book)
//   ONLY=6,7 limits the run to some items.

import { readFileSync } from 'node:fs';
import readXlsxFile from 'read-excel-file/node';
import { start, FRESH, today, fyStart } from './_sr7-common.mjs';
import { item1 } from './_qlist-item1.mjs';
import { item2 } from './_qlist-item2.mjs';
import { item3 } from './_qlist-item3.mjs';
import { item5 } from './_qlist-item5.mjs';

const t = await start('qlist');
const { page, check, shot, idle, go, api, finish } = t;
const only = (process.env.ONLY ?? '').split(',').filter(Boolean);
const want = (n) => !only.length || only.includes(String(n));
const tag = String(Date.now()).slice(-6);

/** Run one item; an exception fails it without stopping the others. */
async function run(n, fn) {
  if (!want(n)) return;
  console.log(`\n── item ${n}`);
  try { await fn(); } catch (e) { check(`item ${n} ran to the end`, false, String(e?.stack ?? e).slice(0, 400)); await shot(`item${n}-error`).catch(() => {}); }
}

/** Items 6 and 7: the General Ledger of the sales account, plain, customised and as Zoho's Transaction Summary. */
async function items6and7() {
  const masters = (await api('GET', '/api/masters')).body;
  const branchId = String(((await api('GET', '/api/settings')).body?.branches ?? [])[0]?.id ?? '');
  let customerName, customerId, invoiceNumber;
  if (FRESH) {
    customerName = `Bonita Ledgers ${tag}`;
    const cust = (await api('POST', '/api/contacts', { kind: 'customer', displayName: customerName, gstTreatment: 'unregistered', stateCode: '33' })).body;
    customerId = String(cust?.id);
    const inv = await api('POST', '/api/invoices', { branchId, customerId, date: today(), dueDate: today(), status: 'approved', orderNumber: `PO-${tag}`, lines: [{ description: 'Ledger work', qty: 1, ratePaise: 9_000_00, gstRatePct: 0 }] });
    check('items 6/7 set-up: an invoice to a customer', inv.status === 200, `${inv.status} ${JSON.stringify(inv.body).slice(0, 160)}`);
    invoiceNumber = inv.body?.number;
  }
  // The sales account the invoices post to.
  const sales = masters.accounts.find((a) => a.code === '4000') ?? masters.accounts.find((a) => a.type === 'income' && /sales/i.test(a.name));
  const from = fyStart(), to = today();
  const gl = (await api('GET', `/api/reports?report=general-ledger&accountId=${sales.id}&from=${from}&to=${to}`)).body;
  const invRows = (gl?.lines ?? []).filter((l) => l.sourceType === 'invoice');
  check('item 6: the sales ledger has invoice rows', invRows.length > 0, `${invRows.length}`);
  check('item 6 (API): every invoice row of the sales ledger names its customer', invRows.every((l) => l.contactName), invRows.filter((l) => !l.contactName).map((l) => `#${l.entryNo}`).join(', '));
  check('item 7 (API): every invoice row carries its invoice number (Transaction#)', invRows.every((l) => l.docNumber), invRows.filter((l) => !l.docNumber).map((l) => `#${l.entryNo}`).join(', '));
  if (!FRESH) {
    const row = invRows.at(-1);
    customerName = row.contactName; invoiceNumber = row.docNumber;
    const c = masters.contacts?.find((x) => x.displayName === customerName) ?? (await api('GET', `/api/contacts?search=${encodeURIComponent(customerName)}`)).body?.contacts?.[0];
    customerId = String(c?.id);
  }

  // ── Item 6 on the screen: the plain ledger.
  await go(`/reports/general-ledger?account=${sales.id}&from=${from}&to=${to}`);
  await page.locator('[data-slot="ledger-row"]').first().waitFor();
  const contacts = await page.locator('[data-slot="ledger-row"]').evaluateAll((rows) => rows.map((r) => ({ text: r.textContent ?? '', who: r.querySelector('[data-slot="ledger-contact"]')?.textContent ?? '' })));
  const invScreen = contacts.filter((r) => /Invoice/.test(r.text));
  check('item 6: on the plain General Ledger every invoice row shows the customer (no "—")', invScreen.length > 0 && invScreen.every((r) => r.who && r.who !== '—'), invScreen.filter((r) => !r.who || r.who === '—').map((r) => r.text.slice(0, 60)).join(' | '));
  check('item 6: the customer is named on the screen', contacts.some((r) => r.who === customerName), customerName);

  // ── Item 7 on the screen: the header block with the ledger's name.
  const block = page.locator('[data-slot="ledger-header-block"]');
  check('item 7: the header block names the ledger', (await block.locator('[data-slot="ledger-header-account"]').textContent())?.trim() === sales.name, await block.textContent());
  const dmy = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
  check('item 7: … with Basis : Accrual and From dd/mm/yyyy To dd/mm/yyyy', /Basis : Accrual/.test(await block.textContent()) && (await block.locator('[data-slot="ledger-header-period"]').textContent()) === `From ${dmy(from)} To ${dmy(to)}`, await block.textContent());
  await shot('item7-ledger-header-standard');

  // Zoho's layout: Account, Transaction details, Transaction type, Transaction#, Reference#, Amount Dr/Cr.
  await page.locator('[data-slot="ledger-layout"]').selectOption('zoho');
  await page.locator('[data-slot="ledger-zoho-row"]').first().waitFor();
  const head = (await page.locator('[data-slot="ledger-zoho-head"]').textContent()) ?? '';
  check('item 7: the Zoho layout has its columns', ['Account', 'Transaction details', 'Transaction type', 'Transaction#', 'Reference#', 'Debit', 'Credit', 'Amount'].every((c) => head.toLowerCase().includes(c.toLowerCase())), head);
  const zrows = await page.locator('[data-slot="ledger-zoho-row"]').evaluateAll((rows) => rows.map((r) => ({
    details: r.querySelector('[data-slot="ledger-zoho-details"]')?.textContent ?? '', number: r.querySelector('[data-slot="ledger-zoho-number"]')?.textContent ?? '', amount: r.querySelector('[data-slot="ledger-zoho-amount"]')?.textContent ?? '', text: r.textContent ?? '' })));
  const mine = zrows.find((r) => r.number === invoiceNumber);
  check('item 7: the invoice row shows its number as Transaction# and the customer as Transaction details', !!mine && mine.details === customerName, JSON.stringify(mine ?? zrows.slice(0, 2)));
  check('item 7: the running amount is written Dr or Cr', zrows.every((r) => /\d (Dr|Cr)$|^0\.00$/.test(r.amount.trim())), zrows.slice(0, 3).map((r) => r.amount).join(', '));
  await shot('item7-ledger-zoho-layout');

  // Excel export: the header block's lines come first, the ledger's name among them.
  await page.locator('[data-slot="report-export"]').click();
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('menuitem', { name: /Excel/ }).click()]);
  const file = await dl.path();
  const book = await readXlsxFile(readFileSync(file));
  // read-excel-file answers [{ sheet, data }] for a workbook (newer) or the first sheet's rows (older).
  const sheet = (Array.isArray(book) && book[0]?.data) ? book[0].data : book;
  const firstCells = sheet.slice(0, 6).map((r) => String(r[0] ?? ''));
  check('item 7: the Excel export opens with the company, General Ledger, Basis, the ledger name and the period', firstCells[1] === 'General Ledger' && firstCells[2] === 'Basis : Accrual' && firstCells[3] === sales.name && firstCells[4] === `From ${dmy(from)} To ${dmy(to)}`, JSON.stringify(firstCells));
  const xrow = sheet.find((r) => String(r[4] ?? '') === invoiceNumber);
  check('item 6/7: the Excel row names the customer and the invoice number', !!xrow && String(xrow[2]) === customerName, JSON.stringify(xrow));
  // PDF export: downloaded, the header lines printed by the PDF itself.
  await page.locator('[data-slot="report-export"]').click();
  const [pdf] = await Promise.all([page.waitForEvent('download'), page.locator('[data-slot="report-export-pdf"]').click()]);
  const pdfBytes = readFileSync(await pdf.path());
  check('item 7: the PDF export downloads and names the ledger', pdfBytes.slice(0, 4).toString() === '%PDF' && pdfBytes.toString('latin1').includes(sales.name), `${pdfBytes.length} bytes`);

  // ── Item 6: the customised ledger, filtered by the customer (the client's screenshot).
  await go(`/reports/general-ledger?account=${sales.id}&from=${from}&to=${to}&contactIds=${customerId}`);
  await page.locator('[data-slot="custom-line"]').first().waitFor();
  const crow = await page.locator('[data-slot="custom-line"]').evaluateAll((rows) => rows.map((r) => r.textContent ?? ''));
  const cinv = crow.filter((x) => /Invoice/i.test(x));
  check('item 6: the customised General Ledger (filtered by customer) names the customer on every invoice row', cinv.length > 0 && cinv.every((x) => x.includes(customerName)), cinv.slice(0, 3).join(' | '));
  await shot('item6-customised-ledger');

  // ── Item 6: Account Transactions, plain and customised.
  await go(`/reports/account-transactions?from=${to}&to=${to}`);
  await idle(800);
  const at = await page.locator('[data-slot="at-contact"]').allTextContents();
  check('item 6: Account Transactions has a Customer / vendor column with names', at.some((x) => x && x !== '—'), at.slice(0, 5).join(', '));
  if (FRESH) check('item 6: … the new invoice\'s rows all name the customer', at.filter((x) => x === customerName).length >= 2, at.join(', '));
  await shot('item6-account-transactions');
  await go(`/reports/account-transactions?from=${from}&to=${to}&contactIds=${customerId}`);
  await page.locator('[data-slot="custom-line"]').first().waitFor();
  const arow = await page.locator('[data-slot="custom-line"]').evaluateAll((rows) => rows.map((r) => r.textContent ?? ''));
  check('item 6: Account Transactions customised by customer names the customer on every row', arow.length > 0 && arow.every((x) => x.includes(customerName)), arow.filter((x) => !x.includes(customerName)).slice(0, 3).join(' | '));
  await shot('item6-account-transactions-customised');

  // ── Item 6: the Profit and Loss drill-down to the sales account lands on the same ledger.
  await go(`/reports/profit-and-loss?from=${from}&to=${to}`);
  const link = page.locator(`a[href*="/reports/general-ledger?account=${sales.id}"]`).first();
  if (await link.count()) {
    await link.click();
    await page.locator('[data-slot="ledger-row"]').first().waitFor();
    const drill = await page.locator('[data-slot="ledger-row"]').evaluateAll((rows) => rows.filter((r) => /Invoice/.test(r.textContent ?? '')).map((r) => r.querySelector('[data-slot="ledger-contact"]')?.textContent ?? ''));
    check('item 6: the P&L drill-down to Sales names the customer on every invoice row', drill.length > 0 && drill.every((x) => x && x !== '—'), drill.slice(0, 4).join(', '));
    check('item 7: … and the drill-down is headed by the ledger name', (await page.locator('[data-slot="ledger-header-account"]').textContent())?.trim() === sales.name);
    await shot('item6-pl-drilldown');
  } else {
    check('item 6: the P&L links its sales line to the ledger', false, 'no link found');
  }
}

try {
  if (FRESH) await t.signUp(`Query List Co ${tag}`); else await t.loginDemo();
  await run(6, items6and7);
  await run(1, () => item1(t, { FRESH }));
  await run(2, () => item2(t, { FRESH }));
  await run(3, () => item3(t, { FRESH }));
  await run(5, () => item5(t, { FRESH }));
} catch (e) {
  check('the run reached the end', false, String(e?.stack ?? e).slice(0, 500));
  await shot('error').catch(() => {});
}
await finish();
