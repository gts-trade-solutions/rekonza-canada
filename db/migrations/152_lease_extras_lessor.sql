-- ─────────────────────────────────────────────────────────────────────────────
-- Leases, the rest (2026-12-03; stage 4 left these out).
--
-- As the lessee:
--   * initial direct costs, lease payments made before commencement and lease
--     incentives received go into the right-of-use asset (IFRS 16.24, ASC
--     842-20-30-5): the lessee books them to Lease Commencement Clearing when
--     paid or received, and the commencement entry moves them to the asset;
--   * variable payments not in the liability (a share of sales, a usage
--     charge) are billed as they fall due and expensed;
--   * a modification or remeasurement (a new payment, a longer or shorter
--     term, a new rate) from a period's start: the liability is measured again
--     at the present value of the payments left, the asset adjusted by the same
--     amount (to nil, any excess a gain), and the periods left planned again.
-- As the lessor (role = lessor; the counterparty is then the lessee, a
-- customer):
--   * an operating lease: each payment invoiced as lease income; the asset
--     stays in the books and is depreciated there;
--   * a finance lease (IFRS 16; ASC 842 sales-type or direct financing; ASPE
--     sales-type or direct financing): the asset leased is taken out at its
--     carrying amount and a net investment in the lease put in, the present
--     value of the payments and of any unguaranteed residual value; the
--     difference is the selling profit or loss; each payment is invoiced
--     against the net investment, which earns interest income.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE leases
  ADD COLUMN role ENUM('lessee', 'lessor') NOT NULL DEFAULT 'lessee' AFTER org_id,
  ADD COLUMN initial_direct_costs DECIMAL(19,4) NOT NULL DEFAULT 0 AFTER initial_rou,
  ADD COLUMN prepaid DECIMAL(19,4) NOT NULL DEFAULT 0 AFTER initial_direct_costs,
  ADD COLUMN incentives DECIMAL(19,4) NOT NULL DEFAULT 0 AFTER prepaid,
  ADD COLUMN residual_value DECIMAL(19,4) NOT NULL DEFAULT 0 AFTER incentives,
  ADD COLUMN derecognize_account_id BIGINT NULL AFTER residual_value,
  ADD COLUMN carrying_amount DECIMAL(19,4) NOT NULL DEFAULT 0 AFTER derecognize_account_id,
  ADD COLUMN end_entry_id BIGINT NULL AFTER commencement_entry_id;

CREATE TABLE lease_modifications (
  id                 BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id             BIGINT NOT NULL,
  lease_id           BIGINT NOT NULL,
  effective_date     DATE NOT NULL,
  from_period        INT NOT NULL,
  reason             VARCHAR(300) NOT NULL,
  old_payment        DECIMAL(19,4) NOT NULL,
  new_payment        DECIMAL(19,4) NOT NULL,
  old_term_months    INT NOT NULL,
  new_term_months    INT NOT NULL,
  old_rate_pct       DECIMAL(7,4) NOT NULL,
  new_rate_pct       DECIMAL(7,4) NOT NULL,
  liability_before   DECIMAL(19,4) NOT NULL DEFAULT 0,
  liability_after    DECIMAL(19,4) NOT NULL DEFAULT 0,
  rou_adjustment     DECIMAL(19,4) NOT NULL DEFAULT 0,
  gain               DECIMAL(19,4) NOT NULL DEFAULT 0,
  entry_id           BIGINT NULL,
  created_by_user_id BIGINT NULL,
  created_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_lease_mods (lease_id, effective_date),
  CONSTRAINT fk_lease_mods_lease FOREIGN KEY (lease_id) REFERENCES leases (id) ON DELETE CASCADE
);

CREATE TABLE lease_variable_payments (
  id                 BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id             BIGINT NOT NULL,
  lease_id           BIGINT NOT NULL,
  payment_date       DATE NOT NULL,
  amount             DECIMAL(19,4) NOT NULL,
  description        VARCHAR(300) NOT NULL,
  bill_id            BIGINT NULL,
  invoice_id         BIGINT NULL,
  created_by_user_id BIGINT NULL,
  created_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_lease_var (lease_id, payment_date),
  CONSTRAINT fk_lease_var_lease FOREIGN KEY (lease_id) REFERENCES leases (id) ON DELETE CASCADE
);

-- Each period's invoice, for a lessor's lease.
ALTER TABLE lease_periods ADD COLUMN invoice_id BIGINT NULL AFTER bill_id;
