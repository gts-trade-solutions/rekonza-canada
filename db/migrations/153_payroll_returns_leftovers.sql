-- ─────────────────────────────────────────────────────────────────────────────
-- Canadian payroll and returns, the rest (2026-12-03).
--
--   * A commission employee who files Form TD1X: the year's estimated
--     remuneration and commission expenses. Their tax is worked out on the
--     year's figures and spread over each commission payment (T4127, the
--     commission option).
--   * Part XIII tax held back on an expense paid to a non-resident, as on a
--     bill (migration 142): the NR4 code, the rate and the tax.
--   * The details the CRA's and Service Canada's XML files carry that the
--     books did not: the people's addresses, held on the employee.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE employees
  ADD COLUMN ca_td1x_income DECIMAL(19,4) NULL,
  ADD COLUMN ca_td1x_expenses DECIMAL(19,4) NULL;

ALTER TABLE expenses
  ADD COLUMN tds_section VARCHAR(20) NULL,
  ADD COLUMN tds_rate_pct DECIMAL(7,3) NULL,
  ADD COLUMN tds_amount DECIMAL(19,4) NOT NULL DEFAULT 0;
