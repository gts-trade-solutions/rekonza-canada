// "Users see only their own records; the admin sees all" on the sales side
// (lib/server/own-records.ts, own-rows.ts): invoices, quotes and the other
// sales documents, recurring profiles, print/clone, payments received and what
// they settle, attachments, the customer page and statement, import history,
// the per-module exports and the AI assistant's lookups. Each check runs as
// someone who sees only their own records (withOwnerScope), and as an admin
// (scope null), who sees exactly what they saw before.
//
//   npx tsx --conditions=react-server --env-file=.env.local --test scripts/tests/own-records-sales.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../../lib/server/db';
import { withOwnerScope, COMPANY_WIDE_MESSAGE } from '../../lib/server/own-records';
import { assertOwnedRow } from '../../lib/server/own-rows';
import { installChartOfAccounts, accountIds, CODE } from '../../lib/server/ledger/chart-of-accounts';
import { addUser } from '../../lib/server/services/users';
import { createInvoice } from '../../lib/server/services/sales';
import { createEstimate } from '../../lib/server/services/sales-documents';
import { invoiceDetail } from '../../lib/server/services/invoice-detail';
import { salesDocRecord } from '../../lib/server/services/sales-doc-record';
import { printableDocument } from '../../lib/server/services/document-print';
import { cloneDocument } from '../../lib/server/services/clone-document';
import { receivePayment } from '../../lib/server/services/payments';
import { createProfile } from '../../lib/server/services/recurring-profiles';
import { attachmentRow, listAttachments, canSeeFile } from '../../lib/server/files/attachments';
import { listLibrary, findTargets } from '../../lib/server/files/library';
import { contactTransactions, contactIncome } from '../../lib/server/services/contact-activity';
import { partyStatement } from '../../lib/server/reports/party-statement';
import { importBatch, listImportBatches } from '../../lib/server/services/import-history';
import { exportModule } from '../../lib/server/services/data-export';
import { runTool, toolSpecsFor } from '../../lib/server/ai/tools';
import { wipeOrganizations } from '../../lib/server/seed/wipe';
import { collectionsWorkbench } from '../../lib/server/services/collections';

let orgId = 0;
let branchId = 0;
let bankId = 0;
let customer = 0;
let alice = 0;
let bob = 0;
let admin = 0;
const inv: Record<'alice' | 'bob', { id: number; number: string }> = {} as never;
const est: Record<'alice' | 'bob', { id: number; number: string }> = {} as never;
const file: Record<'alice' | 'bob' | 'adminOnAlice', number> = {} as never;
const batch: Record<'alice' | 'bob', number> = {} as never;
const goods = (rupees: number) => [{ description: 'Brake pads', qty: 1, ratePaise: rupees * 100, gstRatePct: 0 }];
const notFound = (e: unknown) => (e as { status?: number }).status === 404 && /not found/i.test((e as Error).message);

test.before(async () => {
  orgId = Number((await db.insertInto('organizations').values({ name: `Own Sales Test ${Date.now()}`, fiscal_year_start_month: 4, base_currency: 'INR' } as never).executeTakeFirstOrThrow()).insertId);
  branchId = Number((await db.insertInto('branches').values({ org_id: orgId, name: 'Shop', state_code: '33', is_primary: 1 } as never).executeTakeFirstOrThrow()).insertId);
  await db.transaction().execute(async (trx) => {
    await installChartOfAccounts(trx, orgId);
    const acc = await accountIds(trx, orgId);
    bankId = Number((await trx.insertInto('bank_accounts').values({ org_id: orgId, kind: 'bank', name: 'Current', ledger_account_id: acc[CODE.BANK_DEFAULT], opening_balance: '0.0000' } as never).executeTakeFirstOrThrow()).insertId);
    customer = Number((await trx.insertInto('contacts').values({ org_id: orgId, kind: 'customer', display_name: 'Shared Customer', state_code: '33', gst_treatment: 'unregistered' } as never).executeTakeFirstOrThrow()).insertId);
    alice = (await addUser(trx, orgId, { name: 'Alice Sales', email: `alice-s-${orgId}@example.test`, role: 'sales' })).id;
    bob = (await addUser(trx, orgId, { name: 'Bob Sales', email: `bob-s-${orgId}@example.test`, role: 'sales' })).id;
    admin = (await addUser(trx, orgId, { name: 'Ada Admin', email: `ada-s-${orgId}@example.test`, role: 'admin' })).id;
  });
  // A document of each kind, as each would raise it.
  for (const [who, uid, rupees] of [['alice', alice, 1000], ['bob', bob, 2000]] as const) {
    await db.transaction().execute(async (trx) => {
      const i = await createInvoice(trx, orgId, uid, { branchId, customerId: customer, date: '2026-07-01', dueDate: '2026-07-31', status: 'approved', lines: goods(rupees) });
      inv[who] = { id: i.id, number: i.number };
      const e = await createEstimate(trx, orgId, uid, { branchId, customerId: customer, date: '2026-07-02', expiryDate: '2026-12-31', lines: goods(rupees) });
      est[who] = { id: e.id, number: e.number };
      file[who] = Number((await trx.insertInto('files').values({ org_id: orgId, filename: `${who}.pdf`, content_type: 'application/pdf', size_bytes: 1, storage_key: `test/${who}-${orgId}`, attached_to_type: 'invoice', attached_to_id: i.id, uploaded_by_user_id: uid } as never).executeTakeFirstOrThrow()).insertId);
      batch[who] = Number((await trx.insertInto('import_batches').values({ org_id: orgId, module: 'invoices', kind: 'invoices', mode: 'all', rows_total: 1, imported: 1, skipped: 0, failed: 0, errors: '[]', created_ids: '{}', status: 'imported', created_by_user_id: uid } as never).executeTakeFirstOrThrow()).insertId);
    });
  }
  // The admin attaches the signed copy to Alice's invoice: it hangs on her record, so she sees it.
  file.adminOnAlice = Number((await db.insertInto('files').values({ org_id: orgId, filename: 'signed-by-customer.pdf', content_type: 'application/pdf', size_bytes: 1, storage_key: `test/signed-${orgId}`, attached_to_type: 'invoice', attached_to_id: inv.alice.id, uploaded_by_user_id: admin } as never).executeTakeFirstOrThrow()).insertId);
});

test.after(async () => {
  if (orgId) await wipeOrganizations(db, [orgId]);
  await db.destroy();
});

test("invoices and quotes: one's own opens; another person's is 'not found'; the admin opens both", async () => {
  await withOwnerScope(alice, async () => {
    assert.equal((await invoiceDetail(orgId, inv.alice.id)).number, inv.alice.number);
    await assert.rejects(invoiceDetail(orgId, inv.bob.id), notFound, "Bob's invoice is not found for Alice");
    assert.equal((await salesDocRecord(orgId, 'estimate', est.alice.id)).number ?? est.alice.number, est.alice.number);
    await assert.rejects(salesDocRecord(orgId, 'estimate', est.bob.id), notFound);
    await assert.rejects(printableDocument(db, orgId, 'estimate', est.bob.id), notFound, 'nor printed (so nor emailed or shared)');
    await assert.rejects(db.transaction().execute((trx) => cloneDocument(trx, orgId, alice, 'estimate', est.bob.id)), notFound, 'nor cloned');
    await assert.rejects(assertOwnedRow(db, 'invoices', orgId, inv.bob.id, 'invoice'), notFound, 'nor changed, voided or deleted');
  });
  await withOwnerScope(null, async () => {
    assert.equal((await invoiceDetail(orgId, inv.bob.id)).number, inv.bob.number, 'the admin opens everything');
    assert.ok(await printableDocument(db, orgId, 'estimate', est.alice.id));
  });
});

test('recurring profiles remember who set them up (migration 139); a profile with no creator is the admins\' only', async () => {
  const lines = [{ itemId: null, description: 'AMC', qty: 1, ratePaise: 100_000, gstRatePct: 18, hsnSac: '998713' }];
  const input = { branchId, customerId: customer, name: 'AMC', frequency: 'monthly', every: 1, startDate: '2026-12-01', paymentTerms: 'net_15', lines } as never;
  const mine = await createProfile(db, orgId, input, alice);
  const old = await createProfile(db, orgId, input);
  await withOwnerScope(alice, async () => {
    await assertOwnedRow(db, 'recurring_invoices', orgId, mine, 'recurring invoice');
    await assert.rejects(assertOwnedRow(db, 'recurring_invoices', orgId, old, 'recurring invoice'), notFound);
  });
  await withOwnerScope(bob, async () => {
    await assert.rejects(assertOwnedRow(db, 'recurring_invoices', orgId, mine, 'recurring invoice'), notFound);
  });
});

test("a receipt settles only one's own invoices", async () => {
  const receipt = (target: number) => db.transaction().execute((trx) => receivePayment(trx, orgId, alice, {
    branchId, contactId: customer, date: '2026-07-10', mode: 'neft', amountPaise: 100_00, bankAccountId: bankId,
    allocations: [{ targetType: 'invoice', targetId: target, amountPaise: 100_00 }],
  } as never));
  await withOwnerScope(alice, async () => {
    await assert.rejects(receipt(inv.bob.id), notFound, "Bob's invoice cannot be paid off by Alice's receipt");
    const ok = await receipt(inv.alice.id);
    assert.ok(ok.id);
  });
});

test("files: one's own upload, and a file on one's own record, open; another person's is 'not found'", async () => {
  await withOwnerScope(alice, async () => {
    assert.equal((await attachmentRow(db, orgId, file.alice)).filename, 'alice.pdf');
    await assert.rejects(attachmentRow(db, orgId, file.bob), notFound, "Bob's upload is not found for Alice");
    assert.equal(await canSeeFile(db, orgId, { attached_to_type: 'invoice', attached_to_id: inv.alice.id, uploaded_by_user_id: admin }), true, 'the admin\'s file on her invoice');
    assert.deepEqual((await listAttachments(db, orgId, 'invoice', inv.alice.id)).map((a) => a.filename).sort(), ['alice.pdf', 'signed-by-customer.pdf']);
    await assert.rejects(listAttachments(db, orgId, 'invoice', inv.bob.id), notFound, "the files on Bob's invoice are not listed");
    const lib = await listLibrary(db, orgId, 'sales', { view: 'all' });
    assert.deepEqual(lib.files.map((f) => f.filename).sort(), ['alice.pdf', 'signed-by-customer.pdf'], 'the Documents library likewise');
    assert.equal(lib.counts.all, 2);
    const targets = await findTargets(db, orgId, 'invoice', '');
    assert.deepEqual(targets.map((t) => t.label), [inv.alice.number], 'attach to: only her own invoices');
  });
  await withOwnerScope(null, async () => {
    assert.equal((await listLibrary(db, orgId, 'admin', { view: 'all' })).files.length, 3, 'the admin sees every file');
  });
});

test("the customer is shared, but its page lists and adds up only one's own documents", async () => {
  await withOwnerScope(alice, async () => {
    const rows = await contactTransactions(db, orgId, customer, { sales: true, purchases: false });
    const numbers = rows.map((r) => r.number);
    assert.ok(numbers.includes(inv.alice.number) && numbers.includes(est.alice.number));
    assert.ok(!numbers.includes(inv.bob.number) && !numbers.includes(est.bob.number), "nothing of Bob's");
    const income = await contactIncome(db, orgId, customer, 'customer', 'last_12', 'accrual', '2026-11-30');
    assert.equal(income.reduce((t, m) => t + m.amountPaise, 0), 1000_00, 'the income chart: her invoice only');
    const st = await partyStatement(db, orgId, customer, 'customer', '2026-04-01', '2026-11-30');
    assert.ok(st.lines.some((l) => l.number === inv.alice.number));
    assert.ok(!st.lines.some((l) => l.number === inv.bob.number), "the statement leaves Bob's invoice out");
  });
  await withOwnerScope(null, async () => {
    const st = await partyStatement(db, orgId, customer, 'customer', '2026-04-01', '2026-11-30');
    assert.ok(st.lines.some((l) => l.number === inv.bob.number), "the admin's statement has everyone's");
  });
});

test("the collections workbench chases only one's own overdue invoices", async () => {
  await withOwnerScope(alice, async () => {
    const rows = await collectionsWorkbench(db, orgId, '2026-11-30');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].overdueInvoices, 1, "her invoice, not Bob's");
  });
  await withOwnerScope(null, async () => {
    assert.equal((await collectionsWorkbench(db, orgId, '2026-11-30'))[0].overdueInvoices, 2, 'the admin chases both');
  });
});

test('import history and the per-module export: only what one ran or raised', async () => {
  await withOwnerScope(alice, async () => {
    assert.deepEqual((await listImportBatches(db, orgId)).map((b) => Number(b.id)), [batch.alice]);
    await assert.rejects(importBatch(db, orgId, batch.bob), notFound);
    const rows = await exportModule('invoices')!.rows(db, orgId, { from: '1900-01-01', to: '2999-12-31' }) as { invoice_no: string }[];
    assert.deepEqual([...new Set(rows.map((r) => r.invoice_no))], [inv.alice.number]);
    const quotes = await exportModule('estimates')?.rows(db, orgId, { from: '1900-01-01', to: '2999-12-31' }) as Record<string, unknown>[] | undefined;
    if (quotes) assert.ok(!JSON.stringify(quotes).includes(est.bob.number));
  });
  await withOwnerScope(null, async () => {
    assert.equal((await listImportBatches(db, orgId)).length, 2);
  });
});

test("the assistant answers a restricted person from their own documents and refuses the company's totals", async () => {
  const ctx = { ex: db, orgId, userId: alice, role: 'sales' as const, today: '2026-11-30', fyStart: '2026-04-01', ownerId: alice };
  const found = await runTool(ctx, { id: 'a', name: 'search_invoices', arguments: '{}' });
  assert.equal(found.ok, true, found.content);
  assert.ok(found.content.includes(inv.alice.number) && !found.content.includes(inv.bob.number), found.content);
  const pl = await runTool(ctx, { id: 'b', name: 'get_receivables', arguments: '{}' });
  assert.equal(pl.ok, false);
  assert.ok(pl.content.includes(COMPANY_WIDE_MESSAGE.slice(0, 40)), pl.content);
  assert.ok(!toolSpecsFor('sales', alice).some((t) => t.name === 'get_receivables'), 'not even offered');
  const all = await runTool({ ...ctx, ownerId: null }, { id: 'c', name: 'search_invoices', arguments: '{}' });
  assert.ok(all.content.includes(inv.bob.number), 'without the restriction, every invoice');
});
