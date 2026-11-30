// The client's query list, item 1: banking's Best Matches and Possible Matches
// as an Excel sheet with a "Match" column to filter
// (lib/server/services/bank-match-export.ts, GET /api/banking/accounts/:id/best-matches),
// and the .xlsx writer's AutoFilter (lib/xlsx.ts).
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/qlist-item1.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import readXlsxFile from 'read-excel-file/node';
import { db, type Trx } from '../../lib/server/db';
import { installChartOfAccounts, accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { createInvoice } from '../../lib/server/services/sales';
import { importStatement } from '../../lib/server/services/banking';
import { bestMatchesWorkbook, matchSheetRows, MATCH_SHEET_HEADER, uncategorisedWithMatches } from '../../lib/server/services/bank-match-export';
import { autoFilterRef, workbook } from '../../lib/xlsx';
import { rankCandidates, type Candidate } from '../../lib/bank-match-score';

test.after(() => db.destroy());

const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('utf8');
const readSheet = async (bytes: Uint8Array) => ((await readXlsxFile(Buffer.from(bytes))) as unknown as { sheet: string; data: unknown[][] }[])[0];

// ── The writer's AutoFilter ──────────────────────────────────────────────────

test('a sheet asked for an AutoFilter gets one over the header and every row, and the hidden name Excel keeps', async () => {
  const rows = [['Date', 'Match', 'Amount'], ['2026-08-31', 'Best match', 7000], ['2026-09-01', 'No match', 12.5]];
  assert.equal(autoFilterRef({ name: 'S', rows, autoFilter: true }), 'A1:C3');
  const bytes = workbook([{ name: 'Best matches', rows, autoFilter: true }]);
  const xml = text(bytes); // a stored zip: the parts are there as written
  assert.match(xml, /<\/sheetData><autoFilter ref="A1:C3"\/><\/worksheet>/);
  assert.match(xml, /<definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">&apos;Best matches&apos;!\$A\$1:\$C\$3<\/definedName>|<definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'Best matches'!\$A\$1:\$C\$3<\/definedName>/);
  assert.match(xml, /state="frozen"/, 'the header row stays in view');
  const sheet = await readSheet(bytes);
  assert.deepEqual(sheet.data[0], ['Date', 'Match', 'Amount']);
  assert.equal(sheet.data[2][2], 12.5);
});

test('a sheet without it is written as before: no filter, no defined name', () => {
  const xml = text(workbook([{ name: 'Plain', rows: [['A'], [1]] }]));
  assert.doesNotMatch(xml, /autoFilter|definedName/);
  assert.equal(autoFilterRef({ name: 'Plain', rows: [['A']] }), null);
});

// ── The rows, without a database ─────────────────────────────────────────────

const line = { date: '2026-08-31', amountPaise: 700_000, direction: 'in' as const,
  narration: 'NEFT-BARBT26243366117-BONITAA SKIN AND HAIR CARE--35530500001444-BARB0TRICOI', reference: 'UTR123' };
const inv = (id: number, amount: number): Candidate => ({
  key: `invoice:${id}`, type: 'invoice', id: String(id), number: `INV/26-27/000${id}`, party: 'bonita', contactId: '54',
  date: '2026-08-20', amountPaise: amount, names: ['bonita'],
});

test('one row per candidate: best matches marked "Best match", the rest "Possible match", a line with nothing "No match"', () => {
  const ranked = rankCandidates(line, [inv(1, 700_000), inv(2, 250_000)]);
  assert.equal(ranked.best.length, 1);
  assert.equal(ranked.possible.length, 1);
  const rows = matchSheetRows([
    { id: 1, ...line, ...ranked },
    { id: 2, date: '2026-09-02', amountPaise: 12_345, direction: 'out', narration: 'ATM WDL 4471', reference: null, best: [], possible: [] },
  ]);
  assert.deepEqual(rows[0], [...MATCH_SHEET_HEADER]);
  assert.equal(rows[0].length, 13, 'A to M');
  assert.equal(rows.length, 4);
  const [, best, possible, none] = rows;
  assert.deepEqual(best.slice(0, 9), ['2026-08-31', line.narration, 'UTR123', 7000, null, 'Best match', 'Invoice', 'INV/26-27/0001', 'bonita']);
  assert.equal(best[10], 7000);
  assert.ok(typeof best[11] === 'number' && best[11] > 0, 'the score');
  assert.match(String(best[12]), /Same amount/);
  assert.equal(possible[5], 'Possible match');
  assert.equal(possible[7], 'INV/26-27/0002');
  assert.equal(none[5], 'No match');
  assert.equal(none[3], null);
  assert.equal(none[4], 123.45, 'money out, in rupees');
  assert.equal(none[6], null);
});

// ── In the books ─────────────────────────────────────────────────────────────

async function withFixture(fn: (f: { trx: Trx; orgId: number; branchId: number; customerId: number; itemId: number; bankId: number }) => Promise<void>) {
  const rollback = Symbol('rollback');
  try {
    await db.transaction().execute(async (trx) => {
      const orgId = Number((await trx.insertInto('organizations').values({ name: 'Match Sheet Co' }).executeTakeFirstOrThrow()).insertId);
      const branchId = Number((await trx.insertInto('branches').values({ org_id: orgId, name: 'HQ', state_code: '33', is_primary: 1 }).executeTakeFirstOrThrow()).insertId);
      await installChartOfAccounts(trx, orgId);
      const acc = await accountIds(trx, orgId);
      const customerId = Number((await trx.insertInto('contacts').values({ org_id: orgId, kind: 'customer', display_name: 'Bonita Skin Care', gst_treatment: 'registered', state_code: '33' } as never).executeTakeFirstOrThrow()).insertId);
      const bankId = Number((await trx.insertInto('bank_accounts').values({
        org_id: orgId, kind: 'bank', name: 'ICICI Current', ledger_account_id: acc[CODE.BANK_DEFAULT], opening_balance: '0.0000', is_primary: 1,
      }).executeTakeFirstOrThrow()).insertId);
      const itemId = Number((await trx.insertInto('items').values({
        org_id: orgId, kind: 'goods', name: 'Widget', sku: 'W-1', hsn_sac: '8708', uqc: 'NOS', sale_price: '1000.0000', purchase_price: '600.0000',
        gst_rate_pct: 18, sale_account_id: acc[CODE.SALES], purchase_account_id: acc[CODE.PURCHASES],
      }).executeTakeFirstOrThrow()).insertId);
      await fn({ trx, orgId, branchId, customerId, itemId, bankId });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

test('the account’s uncategorised lines with their matches, as a workbook whose Match column filters', async () => {
  await withFixture(async (f) => {
    // ₹5,932.20 + 18% = ₹7,000.00: the line from Bonita for that much is its best match.
    const made = await createInvoice(f.trx, f.orgId, null, {
      branchId: f.branchId, customerId: f.customerId, date: '2026-08-20', dueDate: '2026-09-30', status: 'approved', lines: [{ itemId: f.itemId, qty: 1, ratePaise: 593_220 }],
    });
    await importStatement(f.trx, f.orgId, null, f.bankId, 'aug.csv', [
      { date: '2026-08-31', narration: line.narration, depositPaise: 700_000 },
      { date: '2026-09-02', narration: 'ATM WDL 4471 ANNA NAGAR', withdrawalPaise: 12_345 },
    ]);

    const { account, lines } = await uncategorisedWithMatches(f.trx, f.orgId, f.bankId);
    assert.equal(account.name, 'ICICI Current');
    assert.equal(lines.length, 2);
    assert.equal(lines[0].best.length, 1);
    assert.equal(lines[1].best.length + lines[1].possible.length, 0);

    const out = await bestMatchesWorkbook(f.trx, f.orgId, f.bankId);
    assert.match(out.filename, /^ICICI Current best matches \d{4}-\d{2}-\d{2}\.xlsx$/);
    assert.deepEqual([out.lines, out.best, out.possible, out.none], [2, 1, 0, 1]);
    assert.match(text(out.bytes), /<autoFilter ref="A1:M3"\/>/);
    const sheet = await readSheet(out.bytes);
    assert.equal(sheet.sheet, 'Best matches');
    assert.deepEqual(sheet.data[0], [...MATCH_SHEET_HEADER]);
    const match = sheet.data.slice(1).map((r) => r[5]);
    assert.deepEqual(match, ['Best match', 'No match']);
    assert.equal(sheet.data[1][6], 'Invoice');
    assert.equal(sheet.data[1][7], (made as unknown as { number: string }).number, 'the invoice number is carried');
    assert.equal(sheet.data[1][8], 'Bonita Skin Care');
    assert.equal(sheet.data[1][3], 7000);
    assert.equal(sheet.data[2][4], 123.45);

    // View By Withdrawals: only the money going out.
    const outOnly = await bestMatchesWorkbook(f.trx, f.orgId, f.bankId, { direction: 'out' });
    assert.deepEqual([outOnly.lines, outOnly.none], [1, 1]);

    // Another company's account is not found.
    await assert.rejects(() => bestMatchesWorkbook(f.trx, f.orgId + 999_999, f.bankId), /not found/);
  });
});
