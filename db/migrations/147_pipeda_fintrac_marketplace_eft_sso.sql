-- ─────────────────────────────────────────────────────────────────────────────
-- The Canada checklist's stage 6 (2026-12-02): PIPEDA, FINTRAC, marketplace
-- sales tax, Canadian EFT (CPA-005) files and single sign-on (OIDC). The
-- review of the audit trail reads audit_log as it is and needs no table.
--
-- PIPEDA. A Canadian company's privacy screen speaks PIPEDA instead of the
-- DPDP Act. An access request may be extended once, by up to 30 days, with the
-- reason told to the person (PIPEDA s.8(4)). A breach is assessed for a real
-- risk of significant harm; where there is one it is reported to the Privacy
-- Commissioner, and the people affected, and any organization that can reduce
-- the harm, are told. Every breach is kept on record for 24 months (Breach of
-- Security Safeguards Regulations, s.6).
--
-- FINTRAC. A reporting entity reports a cash receipt of $10,000 or more, or
-- several from one person within 24 hours that add up to it, within 15
-- calendar days (a large cash transaction report). The register is worked out
-- from the payments received in cash; what is kept here is each report made:
-- when, its FINTRAC reference, and who made it. Kept at least five years.
--
-- Marketplace sales tax. A customer that is a marketplace (an online platform
-- selling for the business) may collect and remit the sales tax itself: none,
-- the provincial tax only (the PST/QST), or all of it (the GST/HST too). An
-- invoice to it then charges only what the marketplace does not, and keeps the
-- tax the marketplace collects instead, for the returns to show separately.
--
-- Canadian EFT. A supplier's Canadian bank details are the institution (3
-- digits) and transit (5 digits) numbers, kept together in bank_ifsc as the
-- 9-digit routing number 0IIITTTTT, beside the sealed account number. The
-- paying bank account carries the originator settings the bank gave for its
-- CPA-005 file: the client number, the processing centre, the short and long
-- names, the transaction code and the last file creation number used.
--
-- Single sign-on. A company may sign its users in through its own identity
-- provider (OpenID Connect, authorization code with PKCE): the provider's
-- issuer, the client id and the sealed client secret, the email domains it
-- signs in, and whether a password is still accepted (admins always may, so a
-- broken provider cannot lock everyone out). sso_states holds a sign-in in
-- progress for the ten minutes it may take.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE privacy_requests
  ADD COLUMN extended_to DATE NULL AFTER due_on,
  ADD COLUMN extension_reason VARCHAR(300) NULL AFTER extended_to;

ALTER TABLE privacy_breaches
  ADD COLUMN real_risk TINYINT(1) NULL AFTER measures,
  ADD COLUMN risk_assessment VARCHAR(1000) NULL AFTER real_risk,
  ADD COLUMN commissioner_reported_at DATETIME NULL AFTER risk_assessment,
  ADD COLUMN orgs_notified_at DATETIME NULL AFTER commissioner_reported_at,
  ADD COLUMN orgs_notified VARCHAR(300) NULL AFTER orgs_notified_at;

CREATE TABLE fintrac_reports (
  id                 BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id             BIGINT NOT NULL,
  contact_id         BIGINT NOT NULL,
  -- The day the cash came in: the 24 hours the receipts are added up over.
  txn_date           DATE NOT NULL,
  amount             DECIMAL(19,4) NOT NULL,
  payment_ids        JSON NOT NULL,
  reported_on        DATE NOT NULL,
  reference          VARCHAR(60) NOT NULL,
  notes              VARCHAR(500) NULL,
  created_by_user_id BIGINT NULL,
  created_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fintrac_day (org_id, contact_id, txn_date),
  CONSTRAINT fk_fintrac_org FOREIGN KEY (org_id) REFERENCES organizations(id),
  CONSTRAINT fk_fintrac_contact FOREIGN KEY (contact_id) REFERENCES contacts(id)
);

ALTER TABLE contacts
  ADD COLUMN ca_marketplace_collects ENUM('provincial', 'all') NULL AFTER crm_ref;

ALTER TABLE invoices
  ADD COLUMN marketplace_collects ENUM('provincial', 'all') NULL,
  ADD COLUMN marketplace_tax DECIMAL(19,4) NOT NULL DEFAULT 0;

ALTER TABLE bank_accounts
  ADD COLUMN eft_client_number VARCHAR(10) NULL,
  ADD COLUMN eft_processing_centre CHAR(5) NULL,
  ADD COLUMN eft_short_name VARCHAR(15) NULL,
  ADD COLUMN eft_long_name VARCHAR(30) NULL,
  ADD COLUMN eft_transaction_code CHAR(3) NULL,
  ADD COLUMN eft_file_number SMALLINT UNSIGNED NOT NULL DEFAULT 0;

ALTER TABLE payment_batches
  ADD COLUMN eft_file_number SMALLINT UNSIGNED NULL AFTER bank_format;

CREATE TABLE sso_configs (
  org_id             BIGINT NOT NULL PRIMARY KEY,
  issuer             VARCHAR(300) NOT NULL,
  client_id          VARCHAR(300) NOT NULL,
  client_secret      VARCHAR(1000) NULL,
  domains            JSON NOT NULL,
  enabled            TINYINT(1) NOT NULL DEFAULT 1,
  enforce            TINYINT(1) NOT NULL DEFAULT 0,
  updated_by_user_id BIGINT NULL,
  updated_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_sso_org FOREIGN KEY (org_id) REFERENCES organizations(id)
);

CREATE TABLE sso_states (
  state_hash     CHAR(64) NOT NULL PRIMARY KEY,
  org_id         BIGINT NOT NULL,
  code_verifier  VARCHAR(128) NOT NULL,
  nonce          VARCHAR(64) NOT NULL,
  redirect_uri   VARCHAR(500) NOT NULL,
  expires_at     DATETIME NOT NULL,
  created_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_sso_states_expiry (expires_at)
);
