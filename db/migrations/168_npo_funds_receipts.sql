-- ─────────────────────────────────────────────────────────────────────────────
-- Not-for-profit accounting: funds and donation receipts (2026-12-07).
--
-- A not-for-profit (migration 161: a charity, a school, a healthcare
-- organisation, a church) accounts by fund (CPA Canada Handbook, Part III,
-- Section 4400): what it may spend as it sees fit (unrestricted), what a
-- donor gave for a purpose (restricted), and what must be kept and only its
-- income spent (endowment). A fund is a value of the "Fund" reporting tag, so
-- every invoice, bill, expense and journal can say whose money it is, and the
-- statement of operations is drawn up fund by fund from the tags.
--
-- A registered charity issues official donation receipts (Income Tax
-- Regulations 3501): serially numbered, naming the charity and its
-- registration number, the donor, the day the gift was received, its amount,
-- any advantage received for it and the eligible amount, and for a gift in
-- kind a description and who appraised it. A receipt once issued is never
-- deleted: it is cancelled (and kept) or replaced by one that says which it
-- replaces.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE funds (
  id              BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id          BIGINT NOT NULL,
  name            VARCHAR(120) NOT NULL,
  kind            ENUM('unrestricted', 'restricted', 'endowment') NOT NULL DEFAULT 'unrestricted',
  purpose         VARCHAR(300) NULL,
  tag_option_id   BIGINT NULL,
  is_active       TINYINT NOT NULL DEFAULT 1,
  created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fund_name (org_id, name),
  CONSTRAINT fk_fund_org FOREIGN KEY (org_id) REFERENCES organizations(id),
  CONSTRAINT fk_fund_option FOREIGN KEY (tag_option_id) REFERENCES reporting_tag_options(id)
);

CREATE TABLE donation_receipts (
  id                  BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id              BIGINT NOT NULL,
  number              VARCHAR(40) NOT NULL,
  donor_id            BIGINT NOT NULL,
  received_on         DATE NOT NULL,
  issued_on           DATE NOT NULL,
  kind                ENUM('cash', 'in_kind') NOT NULL DEFAULT 'cash',
  amount              DECIMAL(19,4) NOT NULL,
  advantage           DECIMAL(19,4) NOT NULL DEFAULT 0,
  eligible            DECIMAL(19,4) NOT NULL,
  description         VARCHAR(300) NULL,
  appraiser           VARCHAR(150) NULL,
  fund_id             BIGINT NULL,
  payment_id          BIGINT NULL,
  place_issued        VARCHAR(120) NULL,
  status              ENUM('issued', 'cancelled', 'replaced') NOT NULL DEFAULT 'issued',
  replaces_id         BIGINT NULL,
  cancel_reason       VARCHAR(300) NULL,
  issued_by_user_id   BIGINT NULL,
  created_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_receipt_number (org_id, number),
  KEY idx_receipts_donor (org_id, donor_id),
  CONSTRAINT fk_receipt_org FOREIGN KEY (org_id) REFERENCES organizations(id),
  CONSTRAINT fk_receipt_donor FOREIGN KEY (donor_id) REFERENCES contacts(id),
  CONSTRAINT fk_receipt_fund FOREIGN KEY (fund_id) REFERENCES funds(id),
  CONSTRAINT fk_receipt_payment FOREIGN KEY (payment_id) REFERENCES payments(id)
);
