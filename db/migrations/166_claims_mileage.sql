-- ─────────────────────────────────────────────────────────────────────────────
-- Expense claims by the kilometre (2026-12-07).
--
-- A claim for a journey in the employee's own car carries the distance and
-- the rate a kilometre: the amount is their product, at the CRA's reasonable
-- allowance rate for the year unless the company pays another. No GST/HST
-- is inside it, because nobody charged any.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE reimbursement_claims
  ADD COLUMN distance_km DECIMAL(9,1) NULL,
  ADD COLUMN rate_per_km DECIMAL(8,4) NULL;
