-- ─────────────────────────────────────────────────────────────────────────────
-- Pre-authorized debits (2026-12-03).
--
-- A Canadian company collects open invoices straight from customers' bank
-- accounts with a CPA-005 debit file, under Payments Canada Rule H1: the
-- customer signs a PAD agreement first (the date it was signed is kept, and
-- whether it is a business or personal PAD), and is told of each debit
-- beforehand. A PAD batch is the invoices drawn in one file; when the bank's
-- returns come back, the items it collected become receipts and the ones it
-- returned (not sufficient funds, account closed…) keep their reason.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE contacts
  ADD COLUMN ca_pad_agreed_on DATE NULL,
  ADD COLUMN ca_pad_kind ENUM('business', 'personal') NULL;

ALTER TABLE bank_accounts
  ADD COLUMN eft_debit_transaction_code VARCHAR(3) NULL;

CREATE TABLE pad_batches (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  number VARCHAR(30) NOT NULL,
  bank_account_id BIGINT NOT NULL,
  collect_on DATE NOT NULL,
  status ENUM('draft', 'sent', 'settled', 'cancelled') NOT NULL DEFAULT 'draft',
  eft_file_number INT NULL,
  file_downloaded_at DATETIME NULL,
  settled_on DATE NULL,
  notes VARCHAR(300) NULL,
  created_by_user_id BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_pad_batches_number (org_id, number),
  KEY ix_pad_batches_org (org_id, status),
  CONSTRAINT fk_pad_batches_org FOREIGN KEY (org_id) REFERENCES organizations (id) ON DELETE CASCADE,
  CONSTRAINT fk_pad_batches_bank FOREIGN KEY (bank_account_id) REFERENCES bank_accounts (id)
);

CREATE TABLE pad_batch_lines (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  batch_id BIGINT NOT NULL,
  invoice_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  amount DECIMAL(19,4) NOT NULL,
  status ENUM('pending', 'collected', 'returned') NOT NULL DEFAULT 'pending',
  return_reason VARCHAR(200) NULL,
  payment_id BIGINT NULL,
  KEY ix_pad_lines_batch (batch_id),
  KEY ix_pad_lines_invoice (invoice_id),
  CONSTRAINT fk_pad_lines_batch FOREIGN KEY (batch_id) REFERENCES pad_batches (id) ON DELETE CASCADE,
  CONSTRAINT fk_pad_lines_invoice FOREIGN KEY (invoice_id) REFERENCES invoices (id)
);
