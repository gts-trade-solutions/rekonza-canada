-- ─────────────────────────────────────────────────────────────────────────────
-- Purchase requisitions (2026-12-07): procurement before the order.
--
-- Someone who needs something asks for it: what, how many, by when, from whom
-- if they know, and roughly what it costs. The request is submitted, and a
-- person who may approve purchases approves or declines it; an approved one
-- is turned into a purchase order with its lines, and keeps the order it
-- became. Nothing is posted: a requisition is a request, not a commitment.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE purchase_requisitions (
  id                    BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id                BIGINT NOT NULL,
  branch_id             BIGINT NOT NULL,
  number                VARCHAR(40) NOT NULL,
  requested_by_user_id  BIGINT NULL,
  cost_centre_id        BIGINT NULL,
  vendor_id             BIGINT NULL,
  needed_by             DATE NULL,
  purpose               VARCHAR(300) NOT NULL,
  notes                 VARCHAR(1000) NULL,
  status                ENUM('draft', 'submitted', 'approved', 'rejected', 'ordered', 'cancelled') NOT NULL DEFAULT 'draft',
  estimated_total       DECIMAL(19,4) NOT NULL DEFAULT 0,
  submitted_at          DATETIME NULL,
  reviewed_by_user_id   BIGINT NULL,
  reviewed_at           DATETIME NULL,
  review_note           VARCHAR(300) NULL,
  purchase_order_id     BIGINT NULL,
  created_at            TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at            TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_requisition_number (org_id, number),
  KEY idx_requisitions_status (org_id, status),
  CONSTRAINT fk_requisition_org FOREIGN KEY (org_id) REFERENCES organizations(id),
  CONSTRAINT fk_requisition_branch FOREIGN KEY (branch_id) REFERENCES branches(id),
  CONSTRAINT fk_requisition_vendor FOREIGN KEY (vendor_id) REFERENCES contacts(id),
  CONSTRAINT fk_requisition_po FOREIGN KEY (purchase_order_id) REFERENCES purchase_orders(id)
);

CREATE TABLE purchase_requisition_lines (
  id                BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id            BIGINT NOT NULL,
  requisition_id    BIGINT NOT NULL,
  line_no           INT NOT NULL,
  item_id           BIGINT NULL,
  description       VARCHAR(300) NOT NULL,
  qty               DECIMAL(15,3) NOT NULL DEFAULT 1,
  uqc               VARCHAR(10) NULL,
  estimated_rate    DECIMAL(19,4) NOT NULL DEFAULT 0,
  KEY idx_requisition_lines (requisition_id, line_no),
  CONSTRAINT fk_requisition_line FOREIGN KEY (requisition_id) REFERENCES purchase_requisitions(id) ON DELETE CASCADE,
  CONSTRAINT fk_requisition_line_item FOREIGN KEY (item_id) REFERENCES items(id)
);
