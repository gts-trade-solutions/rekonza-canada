-- ─────────────────────────────────────────────────────────────────────────────
-- CRM: an "approved" stage, and a won deal straight to an invoice (2026-12-07).
--
-- A deal the customer has approved but not yet signed sits between
-- negotiation and won. Winning it makes a quote, as before, or an invoice
-- when the work is done and there is nothing to quote; the deal keeps the
-- invoice it made as it keeps its quote.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE crm_deals
  MODIFY COLUMN stage ENUM('lead', 'qualified', 'proposal', 'negotiation', 'approved', 'won', 'lost') NOT NULL DEFAULT 'lead',
  ADD COLUMN invoice_id BIGINT NULL,
  ADD CONSTRAINT fk_deals_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id);
