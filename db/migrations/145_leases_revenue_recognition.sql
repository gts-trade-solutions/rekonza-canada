-- ─────────────────────────────────────────────────────────────────────────────
-- Lease accounting and revenue recognition schedules (2026-12-02, the Canada
-- checklist's stage 4).
--
-- A lease, as the lessee keeps it, under the framework the company follows:
--   * IFRS 16 (and Ind AS 116): every lease on the balance sheet — a right-of-
--     use asset depreciated and a lease liability that accrues interest —
--     unless short-term (12 months or less) or of a low-value asset;
--   * US GAAP, ASC 842: a finance lease the same way; an operating lease on
--     the balance sheet too, with one straight-line lease cost; short-term
--     leases off it;
--   * ASPE 3065: a capital lease on the balance sheet; an operating lease is
--     rent.
-- Its schedule is worked out once, when the lease is entered, and frozen in
-- lease_periods, as documents are: each period's payment (raised as a bill
-- from the lessor, so its sales tax and any Part XIII tax are the bill's),
-- interest, depreciation or amortization, and closing balances.
--
-- A revenue schedule spreads one invoice line's revenue over the months its
-- service is given (ASC 606, IFRS 15, ASPE 3400): the line is moved to
-- Deferred Revenue on the invoice date, and each month's share is recognized
-- by its own entry, by the days of the service in that month.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE leases (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  branch_id BIGINT NOT NULL,
  name VARCHAR(150) NOT NULL,
  lessor_id BIGINT NOT NULL,
  standard ENUM('ifrs16', 'asc842', 'aspe') NOT NULL,
  classification ENUM('finance', 'operating', 'short_term', 'low_value') NOT NULL,
  commencement DATE NOT NULL,
  term_months INT NOT NULL,
  payment DECIMAL(19,4) NOT NULL,
  frequency ENUM('monthly', 'quarterly', 'annual') NOT NULL DEFAULT 'monthly',
  timing ENUM('advance', 'arrears') NOT NULL DEFAULT 'advance',
  -- The lessee's incremental borrowing rate (or the rate implicit in the lease), a year.
  rate_pct DECIMAL(7,4) NOT NULL DEFAULT 0,
  -- The sales tax rate on each payment's bill; NULL takes the province's (Canada) or none.
  tax_rate_pct DECIMAL(7,3) NULL,
  initial_liability DECIMAL(19,4) NOT NULL DEFAULT 0,
  initial_rou DECIMAL(19,4) NOT NULL DEFAULT 0,
  status ENUM('draft', 'active', 'ended') NOT NULL DEFAULT 'draft',
  commencement_entry_id BIGINT NULL,
  notes VARCHAR(500) NULL,
  created_by_user_id BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_leases_org (org_id, status),
  CONSTRAINT fk_leases_org FOREIGN KEY (org_id) REFERENCES organizations (id),
  CONSTRAINT fk_leases_lessor FOREIGN KEY (lessor_id) REFERENCES contacts (id)
);

CREATE TABLE lease_periods (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  period INT NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  payment_date DATE NOT NULL,
  payment DECIMAL(19,4) NOT NULL DEFAULT 0,
  interest DECIMAL(19,4) NOT NULL DEFAULT 0,
  -- The right-of-use asset's depreciation (finance, IFRS 16, capital) or amortization (ASC 842 operating).
  rou_charge DECIMAL(19,4) NOT NULL DEFAULT 0,
  -- ASC 842 operating: the period's straight-line lease cost; off the balance sheet: the rent.
  lease_cost DECIMAL(19,4) NOT NULL DEFAULT 0,
  closing_liability DECIMAL(19,4) NOT NULL DEFAULT 0,
  closing_rou DECIMAL(19,4) NOT NULL DEFAULT 0,
  bill_id BIGINT NULL,
  entry_id BIGINT NULL,
  UNIQUE KEY uq_lease_period (lease_id, period),
  KEY idx_lease_periods_org (org_id),
  CONSTRAINT fk_lease_periods_lease FOREIGN KEY (lease_id) REFERENCES leases (id) ON DELETE CASCADE
);

CREATE TABLE revenue_schedules (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  invoice_id BIGINT NOT NULL,
  invoice_line_id BIGINT NOT NULL,
  branch_id BIGINT NOT NULL,
  customer_id BIGINT NOT NULL,
  description VARCHAR(300) NULL,
  revenue_account_id BIGINT NOT NULL,
  amount DECIMAL(19,4) NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  status ENUM('active', 'cancelled') NOT NULL DEFAULT 'active',
  deferral_entry_id BIGINT NULL,
  cancel_reason VARCHAR(300) NULL,
  created_by_user_id BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_rev_sched_org (org_id, status),
  KEY idx_rev_sched_invoice (invoice_id),
  CONSTRAINT fk_rev_sched_org FOREIGN KEY (org_id) REFERENCES organizations (id),
  CONSTRAINT fk_rev_sched_invoice FOREIGN KEY (invoice_id) REFERENCES invoices (id)
);

CREATE TABLE revenue_schedule_lines (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  schedule_id BIGINT NOT NULL,
  period CHAR(7) NOT NULL,
  recognize_on DATE NOT NULL,
  days INT NOT NULL,
  amount DECIMAL(19,4) NOT NULL,
  entry_id BIGINT NULL,
  UNIQUE KEY uq_rev_line (schedule_id, period),
  KEY idx_rev_lines_org (org_id),
  CONSTRAINT fk_rev_lines_sched FOREIGN KEY (schedule_id) REFERENCES revenue_schedules (id) ON DELETE CASCADE
);
