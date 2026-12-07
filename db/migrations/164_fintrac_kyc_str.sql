-- ─────────────────────────────────────────────────────────────────────────────
-- FINTRAC: know-your-client records and suspicious transactions (2026-12-07).
--
-- A reporting entity verifies the identity of the person it receives a large
-- cash payment from (and, by sector, every client it does business with),
-- keeps a record of how (which document, its number, its issuer and expiry;
-- a credit file; the dual-process method), whether a third party is acting,
-- and whether the client is a politically exposed person. The document's
-- number is sealed at rest (crypto/fields.ts) and its last four shown.
--
-- A suspicious transaction report has no threshold: a transaction someone has
-- reasonable grounds to suspect is logged with the grounds, reviewed, and
-- either reported (with FINTRAC's reference) or recorded as considered and
-- not reported. Either way the record is kept five years.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE fintrac_kyc (
  id                   BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id               BIGINT NOT NULL,
  contact_id           BIGINT NOT NULL,
  method               ENUM('government_id', 'credit_file', 'dual_process', 'affiliate') NOT NULL DEFAULT 'government_id',
  id_type              ENUM('passport', 'drivers_licence', 'provincial_id', 'permanent_resident', 'citizenship', 'other') NULL,
  id_number            VARCHAR(255) NULL,
  id_last4             VARCHAR(8) NULL,
  issuer               VARCHAR(80) NULL,
  expires_on           DATE NULL,
  verified_on          DATE NOT NULL,
  verified_by_user_id  BIGINT NULL,
  third_party          TINYINT NOT NULL DEFAULT 0,
  third_party_name     VARCHAR(150) NULL,
  pep                  TINYINT NOT NULL DEFAULT 0,
  relationship         VARCHAR(200) NULL,
  notes                VARCHAR(500) NULL,
  created_at           TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_fintrac_kyc_contact (org_id, contact_id),
  CONSTRAINT fk_fintrac_kyc_org FOREIGN KEY (org_id) REFERENCES organizations(id),
  CONSTRAINT fk_fintrac_kyc_contact FOREIGN KEY (contact_id) REFERENCES contacts(id)
);

CREATE TABLE fintrac_suspicious (
  id                   BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id               BIGINT NOT NULL,
  contact_id           BIGINT NULL,
  payment_id           BIGINT NULL,
  txn_date             DATE NOT NULL,
  amount               DECIMAL(19,4) NOT NULL DEFAULT 0,
  description          VARCHAR(300) NOT NULL,
  grounds              VARCHAR(1000) NOT NULL,
  status               ENUM('under_review', 'reported', 'not_reported') NOT NULL DEFAULT 'under_review',
  reported_on          DATE NULL,
  reference            VARCHAR(60) NULL,
  decision_note        VARCHAR(500) NULL,
  decided_by_user_id   BIGINT NULL,
  created_by_user_id   BIGINT NULL,
  created_at           TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_fintrac_str_org (org_id, status, txn_date),
  CONSTRAINT fk_fintrac_str_org FOREIGN KEY (org_id) REFERENCES organizations(id),
  CONSTRAINT fk_fintrac_str_contact FOREIGN KEY (contact_id) REFERENCES contacts(id)
);
