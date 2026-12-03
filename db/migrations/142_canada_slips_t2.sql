-- ─────────────────────────────────────────────────────────────────────────────
-- Canada, stage 3 (2026-12-02): the year-end returns a Canadian company files
-- besides its sales tax and payroll — the T5018 and NR4 information returns,
-- the capital cost allowance (CCA) of its Schedule 8, and the GIFI financial
-- statements (Schedules 100 and 125) its T2 return carries.
--
--   T5018   a business whose main income is construction reports what it paid
--           each construction subcontractor (more than $500 in the period,
--           GST/HST left out of that test, included in the amount): a
--           subcontractor is flagged on its contact, with a SIN when it is a
--           person rather than a business with a GST/HST number.
--   NR4     rent, royalties, management fees, interest or dividends paid to a
--           non-resident carry 25% Part XIII tax (less under a tax treaty),
--           held back from the payment and remitted by the 15th of the next
--           month. A non-resident vendor carries its NR4 income code, the rate
--           to withhold, and its recipient type; the bill holds back the tax in
--           the withholding columns it already has (tds_amount, tds_section =
--           'NR4-<code>', tds_rate_pct).
--   CCA     an asset class's income-tax block (asset_classes.it_block, it_rate_pct)
--           holds its CCA class and rate for a Canadian company; the
--           undepreciated capital cost each class starts the books with is here.
--   GIFI    each account can be given its GIFI code; left empty, the code is
--           worked out from the account (lib/tax/canada-t2.ts).
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE contacts
  ADD COLUMN ca_t5018 TINYINT(1) NOT NULL DEFAULT 0,
  -- A subcontractor or non-resident who is a person: their SIN, sealed at rest.
  ADD COLUMN ca_sin VARCHAR(160) NULL,
  ADD COLUMN ca_nr4_code CHAR(2) NULL,
  ADD COLUMN ca_nr4_rate DECIMAL(6,3) NULL,
  -- NR4 box 11: 1 individual, 2 joint account, 3 corporation, 4 other, 5 government.
  ADD COLUMN ca_recipient_type TINYINT NULL;

ALTER TABLE organizations
  -- More than half its business income is from construction: it files T5018s.
  ADD COLUMN ca_construction TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN ca_t5018_period ENUM('calendar', 'fiscal') NOT NULL DEFAULT 'calendar',
  -- The non-resident account number its Part XIII remittances and NR4 return are filed under.
  ADD COLUMN ca_nr_account VARCHAR(15) NULL;

ALTER TABLE accounts
  ADD COLUMN gifi_code CHAR(4) NULL;

CREATE TABLE ca_cca_opening (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  -- The CCA class: 1, 8, 10, 10.1, 50 …
  class_code VARCHAR(5) NOT NULL,
  -- The tax year (by the year its fiscal year ends in) this is the opening UCC of.
  tax_year SMALLINT NOT NULL,
  opening_ucc DECIMAL(19,4) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ca_cca_opening (org_id, class_code, tax_year),
  CONSTRAINT fk_ca_cca_org FOREIGN KEY (org_id) REFERENCES organizations (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Part XIII tax is remitted to the CRA under the non-resident account, apart from payroll.
ALTER TABLE ca_remittances
  MODIFY authority ENUM('CRA', 'RQ', 'NR4') NOT NULL;
