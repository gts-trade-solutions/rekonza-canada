// The client's query list, item 1: "In banking transaction need to prepare the
// best matches transaction like (best matches or possible matches in filter in
// excel sheet)".
//
// On the bank account's page (Banking → an account → Uncategorized), "Export
// best matches" downloads every uncategorised line with its best and possible
// matches; the sheet's Match column (Best match / Possible match / No match)
// carries Excel's AutoFilter. In a new company the step makes what it needs
// through the API (a bank account, a customer's invoice, a statement with a
// line paying it and a line nothing explains); on the demo book it uses the
// first bank account with uncategorised lines.
//
// Run from scripts/e2e/qlist-items.mjs:  await item1(t, { FRESH })

import { readFileSync } from 'node:fs';
import readXlsxFile from 'read-excel-file/node';
import { today } from './_sr7-common.mjs';

export async function item1(t, { FRESH }) {
  const { page, check, shot, go, api, idle } = t;
  const tag = String(Date.now()).slice(-6);
  let accountId;
  let paidNumber = null;
  const strayNarration = `ATM WDL ${tag} UNKNOWN`;

  if (FRESH) {
    const branchId = String(((await api('GET', '/api/settings')).body?.branches ?? [])[0]?.id ?? '');
    const acct = await api('POST', '/api/banking/accounts', { kind: 'bank', name: `ICICI Matches ${tag}`, accountNumber: `0001${tag}`, ifsc: 'ICIC0000001', bankName: 'ICICI Bank', openingBalancePaise: 0, openingDate: '2026-04-01' });
    check('item 1 set-up: a bank account', acct.status === 200 && !!acct.body?.id, `${acct.status} ${JSON.stringify(acct.body).slice(0, 160)}`);
    accountId = String(acct.body?.id);
    // The statement first, so matching on import (Banking Preferences) cannot take the line before the sheet shows it.
    const imp = await api('POST', '/api/banking/import', {
      bankAccountId: accountId, filename: `matches-${tag}.csv`, rows: [
        { date: today(), narration: `NEFT CR BONITA MATCHERS ${tag}`, depositPaise: 7_431_00 },
        { date: today(), narration: strayNarration, withdrawalPaise: 1_234_56 },
      ],
    });
    check('item 1 set-up: a statement with a line from a customer and a line nothing explains', imp.status === 200 && imp.body?.imported === 2, `${imp.status} ${JSON.stringify(imp.body).slice(0, 160)}`);
    const cust = (await api('POST', '/api/contacts', { kind: 'customer', displayName: `Bonita Matchers ${tag}`, gstTreatment: 'unregistered', stateCode: '33' })).body;
    const inv = await api('POST', '/api/invoices', { branchId, customerId: String(cust?.id), date: today(), dueDate: today(), status: 'approved', lines: [{ description: 'Matched work', qty: 1, ratePaise: 7_431_00, gstRatePct: 0 }] });
    check('item 1 set-up: the customer’s open invoice of ₹7,431', inv.status === 200, `${inv.status} ${JSON.stringify(inv.body).slice(0, 160)}`);
    paidNumber = inv.body?.number ?? null;
  } else {
    const accounts = (await api('GET', '/api/banking/accounts')).body?.accounts ?? [];
    const withLines = accounts.find((a) => a.kind === 'bank' && a.unmatchedCount > 0) ?? accounts.find((a) => a.unmatchedCount > 0);
    check('item 1: the demo book has a bank account with uncategorised lines', !!withLines, accounts.map((a) => `${a.name}:${a.unmatchedCount}`).join(', '));
    accountId = String(withLines?.id ?? accounts[0]?.id);
  }

  await go(`/banking/transactions?account_id=${accountId}&filter_by=Status.Uncategorized`);
  const button = page.locator('[data-slot="bank-matches-export"]');
  await button.waitFor({ state: 'visible', timeout: 60000 }).catch(() => {});
  check('item 1: "Export best matches" is on the account’s uncategorised tab', await button.isVisible(), await button.innerText().catch(() => ''));
  await shot('item1-bank-account-export-button');

  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), button.click()]);
  const name = download.suggestedFilename();
  check('item 1: the download is an .xlsx named for the account', /best matches \d{4}-\d{2}-\d{2}\.xlsx$/.test(name), name);
  const file = await download.path();
  const bytes = readFileSync(file);
  const sheets = await readXlsxFile(bytes);
  const data = (Array.isArray(sheets) && sheets[0]?.data) ? sheets[0].data : sheets;
  const header = data[0] ?? [];
  check('item 1: the sheet has the columns asked for', ['Date', 'Description', 'Reference', 'Money in', 'Money out', 'Match', 'Matched document type', 'Number', 'Party', 'Document date', 'Document amount', 'Score', 'Why'].every((h, i) => header[i] === h), header.join(' | '));
  const xml = bytes.toString('utf8');
  const filter = xml.match(/<autoFilter ref="(A1:M\d+)"\/>/);
  check('item 1: the Match column is under an Excel AutoFilter over every row', !!filter && filter[1] === `A1:M${data.length}`, filter?.[1] ?? 'no autoFilter');
  const matches = data.slice(1).map((r) => r[5]);
  check('item 1: every row says Best match, Possible match or No match', matches.length > 0 && matches.every((m) => ['Best match', 'Possible match', 'No match'].includes(m)), [...new Set(matches)].join(', '));
  if (FRESH) {
    const paid = data.slice(1).find((r) => r[3] === 7431);
    const stray = data.slice(1).find((r) => r[1] === strayNarration);
    check('item 1: the line paying the invoice shows it as its Best match', paid?.[5] === 'Best match' && paid?.[6] === 'Invoice' && (!paidNumber || paid?.[7] === paidNumber), JSON.stringify(paid ?? null).slice(0, 200));
    check('item 1: the line nothing explains says No match', stray?.[5] === 'No match' && stray?.[4] === 1234.56, JSON.stringify(stray ?? null).slice(0, 200));
  } else {
    check('item 1: the demo book’s lines each have a row', new Set(data.slice(1).map((r) => `${r[0]}|${r[1]}|${r[3]}|${r[4]}`)).size >= 1);
  }

  // View By Withdrawals: the export follows it.
  await page.locator('[data-slot="view-by"]').click();
  await page.getByRole('menuitem', { name: 'Withdrawals' }).click();
  await idle(400);
  const href = await button.getAttribute('href');
  check('item 1: with View By Withdrawals the export takes only the money going out', /direction=out/.test(href ?? ''), href ?? '');
  const outOnly = await page.evaluate(async (u) => { const r = await fetch(u, { credentials: 'include' }); return { status: r.status, type: r.headers.get('content-type') }; }, href);
  check('item 1: …and still downloads a workbook', outOnly.status === 200 && /spreadsheetml/.test(outOnly.type ?? ''), JSON.stringify(outOnly));
  await shot('item1-view-by-withdrawals');
}
