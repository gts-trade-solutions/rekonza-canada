-- ─────────────────────────────────────────────────────────────────────────────
-- Purchase orders in the approval matrix (2026-12-07).
--
-- A rule can cover purchase orders, as it covers bills: an order of at least
-- the rule's amount is saved as a draft and goes to its approvers, step by
-- step (migrations 146 and 159), and is issued (open) only at the last
-- approval. An order changed after it was approved goes back for approval if
-- its amount changed. A draft order cannot be billed or received, so nothing
-- is bought on an order nobody approved.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE approval_rules
  MODIFY COLUMN document_type ENUM('invoice', 'bill', 'journal', 'payment_batch', 'credit_note', 'purchase_order') NOT NULL;

ALTER TABLE approval_actions
  MODIFY COLUMN document_type ENUM('invoice', 'bill', 'journal', 'payment_batch', 'credit_note', 'purchase_order') NOT NULL;

ALTER TABLE purchase_orders
  ADD COLUMN approval_status ENUM('none', 'pending', 'approved', 'rejected') NOT NULL DEFAULT 'none',
  ADD COLUMN submitted_by_user_id BIGINT NULL,
  ADD COLUMN submitted_at TIMESTAMP NULL,
  ADD COLUMN approved_by_user_id BIGINT NULL,
  ADD COLUMN approved_at TIMESTAMP NULL,
  ADD COLUMN rejection_reason VARCHAR(500) NULL,
  ADD KEY idx_po_approval (org_id, approval_status);
