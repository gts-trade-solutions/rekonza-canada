// How fast the books process transactions: 100,000 of them through the same
// services the screens use (each checked, taxed, numbered and posted to the
// ledger, each in its own database transaction, as a person saving it would),
// in a throwaway Canadian company that is wiped at the end.
//
//   npm run perf:transactions              100,000 transactions
//   npm run perf:transactions -- 5000      any other number
//   PERF_KEEP=1 npm run perf:transactions  leave the company there to look at
//
// The mix is a trading business's: of every ten, four sales invoices (two
// lines, HST), two purchase bills, two customer receipts against earlier
// invoices, one expense and one manual journal. Then the reports people open
// every day are timed against what was posted.
//
// Targets (docs/performance.md): a year's 100,000 transactions processed
// inside an hour (at least 28 a second, one after another, as an import or a
// year's catch-up would), and every report in under 3 seconds on top of them.
//
// (A first version ran everything in one transaction and rolled it back. That
// is not how the app writes: a counter row updated 40,000 times inside one
// transaction slows down with its own history, and the test measured that.)

import { db } from '../lib/server/db';
import { bootstrap } from '../lib/server/seed/bootstrap';
import { wipeOrganizations } from '../lib/server/seed/wipe';
import { accountIds, CODE } from '../lib/server/ledger/chart-of-accounts';
import { createBankAccount } from '../lib/server/services/banking';
import { createInvoice } from '../lib/server/services/sales';
import { createBill, createExpense } from '../lib/server/services/purchases';
import { receivePayment } from '../lib/server/services/payments';
import { postEntry } from '../lib/server/ledger/posting';
import { balanceSheet, generalLedger, profitAndLoss, trialBalance } from '../lib/server/reports/statements';
import { withOrgMoney } from '../lib/server/money-context';

const TOTAL = Number(process.argv[2]) || 100_000;
const TARGET_RUN_MS = 60 * 60_000;
const TARGET_RATE = 28;
const TARGET_REPORT_MS = 3_000;

const day = (i: number) => new Date(Date.UTC(2026, 0, 1) + Math.floor((i / TOTAL) * 364) * 86_400_000).toISOString().slice(0, 10);

async function main() {
  const out: { phase: string; ms: number; extra?: string }[] = [];
  const started = Date.now();
  const stamp = Date.now();
  const created = await db.transaction().execute((trx) => bootstrap(trx, {
    minimal: true,
    org: { name: `Performance test ${stamp} (to be wiped)`, email: `perf-${stamp}@example.ca`, country: 'CA', gstRegistrationType: 'regular', filingFrequency: 'quarterly' },
    branch: { name: 'Toronto', stateCode: 'ON', gstin: `${String(stamp).slice(-9)}RT0001`, city: 'Toronto', pincode: 'M5V3L9' },
    admin: { name: 'Perf', email: `perf-admin-${stamp}@example.ca`, password: 'Perf@2026Run' },
  }));
  const orgId = created.orgId;
  const branchId = Object.values(created.branches)[0];
  let failed = false;
  try {
    await withOrgMoney(orgId, async () => {
      const acc = await accountIds(db, orgId);
      const bank = await db.transaction().execute((trx) => createBankAccount(trx, orgId, null, { kind: 'bank', name: 'Chequing' }));
      const mk = (kind: 'customer' | 'vendor', i: number) => db.insertInto('contacts').values({
        org_id: orgId, kind, display_name: `${kind === 'customer' ? 'Customer' : 'Vendor'} ${i + 1}`, state_code: 'ON', gst_treatment: 'registered', currency: 'CAD',
      } as never).executeTakeFirstOrThrow().then((r) => Number(r.insertId));
      const customers: number[] = [];
      for (let i = 0; i < 200; i++) customers.push(await mk('customer', i));
      const vendors: number[] = [];
      for (let i = 0; i < 100; i++) vendors.push(await mk('vendor', i));
      const open: { id: number; customerId: number; total: number }[] = [];
      let head = 0;

      const t0 = Date.now();
      let last = t0;
      for (let i = 0; i < TOTAL; i++) {
        const date = day(i);
        const k = i % 10;
        await db.transaction().execute(async (trx) => {
          if (k < 4) {
            const customerId = customers[i % customers.length];
            const r = await createInvoice(trx, orgId, null, {
              branchId, customerId, date, dueDate: date, status: 'approved',
              lines: [{ description: 'Brake pads', qty: 1 + (i % 4), ratePaise: 4_500 + (i % 37) * 100 }, { description: 'Fitting', qty: 1, ratePaise: 6_000 }],
            });
            open.push({ id: r.id, customerId, total: r.totalPaise });
          } else if (k < 6) {
            await createBill(trx, orgId, null, {
              branchId, vendorId: vendors[i % vendors.length], vendorInvoiceNo: `V-${i}`, date, dueDate: date,
              // Every bill a different amount: the duplicate-bill guard would rightly stop two alike from one vendor a few days apart.
              lines: [{ description: 'Stock', qty: 1, ratePaise: 3_000 + i, gstRatePct: 13 }],
            } as never);
          } else if (k < 8 && head < open.length) {
            const inv = open[head++];
            await receivePayment(trx, orgId, null, {
              branchId, contactId: inv.customerId, date, mode: 'other', amountPaise: inv.total, bankAccountId: bank.id,
              allocations: [{ targetType: 'invoice', targetId: inv.id, amountPaise: inv.total }],
            });
          } else if (k === 8) {
            await createExpense(trx, orgId, null, { branchId, date, accountId: acc[CODE.PROFESSIONAL], paidThroughBankAccountId: bank.id, amountPaise: 11_300 + i, gstRatePct: 13 });
          } else {
            await postEntry(trx, {
              orgId, branchId, date, memo: `Accrual ${i}`, sourceType: 'manual', userId: null, module: 'accountant',
              lines: [{ accountId: acc[CODE.PROFESSIONAL], debit: 25_000 }, { accountId: acc[CODE.UNEARNED], credit: 25_000 }],
            });
          }
        });
        const processed = i + 1;
        if (processed % 5_000 === 0 || processed === TOTAL) {
          const now = Date.now();
          const chunk = processed % 5_000 || 5_000;
          console.log(`  ${processed.toLocaleString('en-CA')} processed · ${((now - t0) / 1000).toFixed(0)}s · last ${chunk.toLocaleString('en-CA')} at ${Math.round(chunk / ((now - last) / 1000))}/s`);
          last = now;
        }
      }
      const runMs = Date.now() - t0;
      out.push({ phase: `${TOTAL.toLocaleString('en-CA')} transactions`, ms: runMs, extra: `${Math.round(TOTAL / (runMs / 1000))}/s` });

      const time = async (phase: string, fn: () => Promise<unknown>) => { const s = Date.now(); await fn(); out.push({ phase, ms: Date.now() - s }); };
      await time('Trial balance', () => trialBalance(db, orgId, '2026-12-31'));
      await time('Profit and loss', () => profitAndLoss(db, orgId, '2026-01-01', '2026-12-31'));
      await time('Balance sheet', () => balanceSheet(db, orgId, '2026-12-31'));
      await time('General ledger (bank)', () => generalLedger(db, orgId, acc[CODE.BANK_DEFAULT], '2026-01-01', '2026-12-31'));
      await time('General ledger (receivables)', () => generalLedger(db, orgId, acc[CODE.AR], '2026-10-01', '2026-10-31'));
      const lines = await db.selectFrom('journal_lines').select((eb) => eb.fn.countAll<string>().as('n')).where('org_id', '=', orgId).executeTakeFirstOrThrow();
      out.push({ phase: 'Ledger lines posted', ms: 0, extra: Number(lines.n).toLocaleString('en-CA') });
    });
  } catch (e) {
    failed = true;
    console.error(e);
  } finally {
    if (process.env.PERF_KEEP) console.log(`\n  Kept: organization ${orgId}.`);
    else {
      const s = Date.now();
      await wipeOrganizations(db, [orgId]);
      console.log(`\n  The throwaway company was wiped in ${((Date.now() - s) / 1000).toFixed(1)}s.`);
    }
  }
  if (failed || !out.length) { await db.destroy(); process.exit(1); }
  console.log('\n  Result');
  for (const r of out) console.log(`  ${r.phase.padEnd(28)} ${r.ms ? `${(r.ms / 1000).toFixed(2)}s`.padStart(10) : ''.padStart(10)}  ${r.extra ?? ''}`);
  const run = out[0];
  const rate = TOTAL / (run.ms / 1000);
  const reportsOk = out.filter((r) => /balance|loss|ledger \(/i.test(r.phase)).every((r) => r.ms < TARGET_REPORT_MS);
  const pass = run.ms <= TARGET_RUN_MS && rate >= TARGET_RATE && reportsOk;
  console.log(`\n  ${pass ? 'PASS' : 'FAIL'}: ${TOTAL.toLocaleString('en-CA')} in ${(run.ms / 60_000).toFixed(1)} min (target ${TARGET_RUN_MS / 60_000} min), ${rate.toFixed(0)}/s (target ${TARGET_RATE}/s), reports ${reportsOk ? 'all' : 'not all'} under ${TARGET_REPORT_MS / 1000}s (${((Date.now() - started) / 60_000).toFixed(1)} min in all)`);
  await db.destroy();
  process.exit(pass ? 0 : 1);
}

main().catch(async (e) => { console.error(e); await db.destroy(); process.exit(1); });
