-- ─────────────────────────────────────────────────────────────────────────────
-- Expense claims in a Canadian company (2026-12-02).
--
-- An employee's claim is repaid with the next Canadian pay run, beside net pay
-- and outside gross pay: a repaid expense is not income, so no CPP, EI or tax
-- is taken from it and it is not on the T4 or RL-1.
--
-- The receipts' GST or HST (and QST, in Quebec) are kept on the claim, in the
-- province the expense was incurred in. A registrant claims them back as input
-- tax credits (Excise Tax Act s.175), half of it on meals and entertainment
-- (s.67.1), and they count in the GST/HST and QST returns of the pay day's
-- period. The rest is the expense.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE reimbursement_claims
  ADD COLUMN province CHAR(2) NULL AFTER description,
  ADD COLUMN gst_amount DECIMAL(19,4) NOT NULL DEFAULT 0 AFTER amount,
  ADD COLUMN qst_amount DECIMAL(19,4) NOT NULL DEFAULT 0 AFTER gst_amount,
  ADD COLUMN ca_pay_run_id BIGINT NULL AFTER paid_in_run_id,
  ADD KEY ix_claims_ca_run (ca_pay_run_id);

ALTER TABLE ca_pay_lines
  ADD COLUMN reimbursement DECIMAL(19,4) NOT NULL DEFAULT 0 AFTER other_deductions;
