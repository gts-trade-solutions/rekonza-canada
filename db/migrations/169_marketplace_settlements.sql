-- ─────────────────────────────────────────────────────────────────────────────
-- Marketplace settlements (2026-12-07): an Amazon (or other marketplace)
-- settlement report booked in one go.
--
-- The marketplace sells the company's goods, collects the money and the tax
-- it is made to collect (migration 147), keeps its fees and pays over the
-- rest. One settlement becomes: an invoice to the marketplace for each order
-- (the sale, with the tax the marketplace collected recorded as collected by
-- it), the fees as an expense, the gross received into a clearing account
-- against the invoices, and the net moved from clearing to the bank on the
-- day it landed, so the bank feed matches one line. Each order is booked
-- once: a report uploaded again skips the orders already in the books.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE marketplace_settlements (
  id                        BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id                    BIGINT NOT NULL,
  marketplace_id            BIGINT NOT NULL,
  bank_account_id           BIGINT NOT NULL,
  clearing_bank_account_id  BIGINT NOT NULL,
  settlement_ref            VARCHAR(60) NULL,
  file_name                 VARCHAR(200) NULL,
  period_from               DATE NULL,
  period_to                 DATE NULL,
  deposited_on              DATE NOT NULL,
  gross                     DECIMAL(19,4) NOT NULL DEFAULT 0,
  marketplace_tax           DECIMAL(19,4) NOT NULL DEFAULT 0,
  fees                      DECIMAL(19,4) NOT NULL DEFAULT 0,
  net                       DECIMAL(19,4) NOT NULL DEFAULT 0,
  orders                    INT NOT NULL DEFAULT 0,
  skipped                   INT NOT NULL DEFAULT 0,
  receipt_payment_id        BIGINT NULL,
  fee_expense_id            BIGINT NULL,
  transfer_entry_id         BIGINT NULL,
  created_by_user_id        BIGINT NULL,
  created_at                TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_settlements_org (org_id, deposited_on),
  CONSTRAINT fk_settlement_org FOREIGN KEY (org_id) REFERENCES organizations(id),
  CONSTRAINT fk_settlement_marketplace FOREIGN KEY (marketplace_id) REFERENCES contacts(id),
  CONSTRAINT fk_settlement_bank FOREIGN KEY (bank_account_id) REFERENCES bank_accounts(id)
);

CREATE TABLE marketplace_settlement_orders (
  id              BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id          BIGINT NOT NULL,
  settlement_id   BIGINT NOT NULL,
  marketplace_id  BIGINT NOT NULL,
  order_ref       VARCHAR(80) NOT NULL,
  order_date      DATE NOT NULL,
  invoice_id      BIGINT NULL,
  gross           DECIMAL(19,4) NOT NULL DEFAULT 0,
  marketplace_tax DECIMAL(19,4) NOT NULL DEFAULT 0,
  fees            DECIMAL(19,4) NOT NULL DEFAULT 0,
  UNIQUE KEY uq_settlement_order (org_id, marketplace_id, order_ref),
  CONSTRAINT fk_settlement_order FOREIGN KEY (settlement_id) REFERENCES marketplace_settlements(id) ON DELETE CASCADE,
  CONSTRAINT fk_settlement_order_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id)
);
