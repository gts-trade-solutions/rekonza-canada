-- ─────────────────────────────────────────────────────────────────────────────
-- Employer payroll taxes in a Canadian company (2026-12-02): Quebec's Health
-- Services Fund, labour standards (CNT), skills fund (WSDRF) and CNESST;
-- Ontario's and BC's Employer Health Tax, Manitoba's levy, Newfoundland and
-- Labrador's HAPSET; workers' compensation elsewhere.
--
-- They are worked out from the pay runs, year to date, so an exemption or a
-- notch falls where the law puts it (lib/payroll/canada-employer-taxes.ts).
-- A month is posted once: what the year owes to its end, less what earlier
-- months posted, so a late pay run is caught up in the next month posted.
-- Payments to each authority clear what is owed.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE ca_employer_tax_accruals (
  id                 BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id             BIGINT NOT NULL,
  period             CHAR(7) NOT NULL,
  amounts            JSON NOT NULL,
  total              DECIMAL(19,4) NOT NULL,
  journal_entry_id   BIGINT NULL,
  created_by_user_id BIGINT NULL,
  created_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ca_employer_tax_period (org_id, period),
  CONSTRAINT fk_ca_eta_org FOREIGN KEY (org_id) REFERENCES organizations(id)
);

CREATE TABLE ca_employer_tax_payments (
  id                 BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id             BIGINT NOT NULL,
  liability          ENUM('eht', 'quebec', 'wcb') NOT NULL,
  paid_on            DATE NOT NULL,
  amount             DECIMAL(19,4) NOT NULL,
  bank_account_id    BIGINT NOT NULL,
  reference          VARCHAR(60) NULL,
  note               VARCHAR(300) NULL,
  journal_entry_id   BIGINT NULL,
  created_by_user_id BIGINT NULL,
  created_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_ca_etp_org (org_id, paid_on),
  CONSTRAINT fk_ca_etp_org FOREIGN KEY (org_id) REFERENCES organizations(id)
);
