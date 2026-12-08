-- ─────────────────────────────────────────────────────────────────────────────
-- The statements read their sums from an index alone (2026-12-08).
--
-- Every trial balance, profit and loss and balance sheet adds up journal lines
-- by account over a date range. The (org_id, account_id, entry_date) index
-- found the lines, but MySQL then read each line's row for its debit and
-- credit. With the amounts in the index, it reads only the index: a
-- 100,000-transaction year's trial balance went from 0.74 s to 0.36 s
-- (docs/performance.md).
--
-- The new index begins with the same three columns, so it serves every query
-- the old one did, and replaces it: one index to keep up on each posting, as
-- before. Nothing names the old index.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE journal_lines
  ADD INDEX idx_jl_account_date_amounts (org_id, account_id, entry_date, debit, credit),
  DROP INDEX idx_jl_account_date;
