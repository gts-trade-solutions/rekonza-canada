# Performance

Written for whoever sizes the server and signs off the release.

## Targets

| What | Target | Script |
|---|---|---|
| Processing | A year's 100,000 transactions inside an hour: at least 28 a second, one after another (an import, or a year's catch-up) | `npm run perf:transactions` |
| Reports on a busy year | Trial balance, P&L, balance sheet and ledgers each under 3 seconds | `npm run perf:transactions`, `npm run bench:reports` |
| Many people at once | 25 users at once: no errors, 95% of requests under 1.5 s, 99% under 3 s | `npm run test:load` (against a running copy) |

## What the scripts do

- **`scripts/perf-transactions.ts`** pushes transactions through the same services the screens use: sales invoices with HST, bills, receipts, expenses and manual journals. Each is validated, taxed, numbered and posted, in its own database transaction as a person saving it would. It runs in a throwaway Canadian company that is wiped at the end. Then it times the reports.
- **`scripts/bench-reports.ts`** loads 100,000 vouchers directly and times the reports against them.
- **`scripts/load-test.mjs`** signs in as the Indian and the Canadian demo companies and has many virtual users open the dashboard, lists, search and reports for a minute. It reports p50/p95/p99.

## Results (development laptop, local MySQL 8, 2026-12-03)

| Run | Result |
|---|---|
| 2,000 transactions | **PASS**: 48 a second. Reports 0.02–0.4 s. |
| 100,000 transactions | **Stopped at 20,000** to free the machine for release checks. The rate held steady at 34–45 a second (5,000 in 145 s, 10,000 in 285 s, 15,000 in 427 s, 20,000 in 538 s). That projects 100,000 at about 45–50 minutes, inside the one-hour target. (Run in full on the development laptop on 2026-12-08, below. A run on the production-sized server before go-live is still advised: the live server shares its host with another app, so it was not loaded for this.) |
| Load test (20 users, 30 s) | **PASS**: 1,577 requests (52.6 a second), 0 errors, p50 22 ms, p95 60 ms, p99 166 ms, max 276 ms. |

## Results (development laptop, local MySQL 8, 2026-12-08)

| Run | Result |
|---|---|
| 100,000 transactions, first full run | **FAIL on one report.** Processing passed: 100,000 in 32.1 min (52 a second, 270,000 ledger lines). Trial balance 2.43 s, P&L 1.84 s, balance sheet 1.75 s, bank ledger 0.05 s. But **a month of the receivables ledger took 377.78 s**. |
| 100,000 transactions, after the fix below | **PASS**: 100,000 in 31.4 min (53 a second). Trial balance 2.07 s, P&L 1.63 s, balance sheet 1.66 s, bank ledger 0.01 s, **receivables ledger 2.11 s**. |
| Load test (25 users, 60 s) | **PASS**: 3,928 requests (65.5 a second), 0 errors, p50 22 ms, p95 52 ms, p99 90 ms, max 463 ms. |

### The receivables ledger: a query that grew with the square of the book

A 20,000-transaction book took 16.78 s for the same report, and the 100,000 one took 378 s: five times the data, twenty-two times the time. MySQL's plan showed why. For each ledger line, the general ledger asks which entry reversed it, as `(SELECT r.id … WHERE r.reversal_of_entry_id = <entry> ORDER BY r.id LIMIT 1)`. With `ORDER BY id LIMIT 1`, MySQL chose to walk the primary key in id order, to avoid a sort, instead of the `reversal_of_entry_id` index. When nothing reverses the entry, which is nearly always, it walked every entry in the table, twice for every line (once for the id, once for the number). Asking for `MIN(r.id)` instead means the same thing and uses the index: on the 20,000 book, those two subqueries went from 15.5 s to 0.1 s and the whole report from 16.78 s to 0.20 s. All 59 reversed entries in the development books gave the same answer both ways (`lib/server/reports/statements.ts`, generalLedger). No other query has that shape.

The full run of 3 December would have found it; it had been stopped at 20,000 transactions, before the reports were timed.

### A lesson from the first attempt

A first version of the script ran all the transactions inside one database transaction and rolled it back. Throughput fell from 49 to 31 a second as it went. MySQL's statement timings showed why: the document-number counter update averaged 14 ms. The cause was one counter row updated tens of thousands of times inside a single transaction, carrying its own version history. The app never writes like that, because each document commits on its own. The script was rewritten to do the same, and the rate then held flat.

## Sizing guidance

- One transaction posts about 3 ledger lines and 6–10 rows in all. 100,000 transactions a year is about 300,000 ledger lines, comfortably small for MySQL 8 with a 1 GB buffer pool.
- Give the database a buffer pool at least as large as the data (`innodb_buffer_pool_size`). Keep `innodb_flush_log_at_trx_commit=1` for durability. Every save then waits for one disk flush, which is what sets the per-transaction time measured here.
