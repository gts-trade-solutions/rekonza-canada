-- ─────────────────────────────────────────────────────────────────────────────
-- The Canada checklist's stage 5 (2026-12-02): an approval matrix, contract
-- management, asset maintenance schedules, franchise accounting and CRM.
--
-- Approval matrix. A rule (approval_rules) already says: documents of at least
-- this amount need this role's approval. Now it can name further steps, each
-- another role, approved one after the other by different people; the
-- document posts (or the batch is released) at the last step. Which step a
-- document is at is read from its approval history (approval_actions), so no
-- document table changes.
--
-- Contracts. A contract with a customer or a vendor: its term, its value, how
-- it renews and the notice it needs, the documents raised under it (what has
-- been billed or bought against its value) and its history.
--
-- Asset maintenance. Plans for a fixed asset — every so many days or months,
-- or kilometres or hours of use — each service done (its cost, and the bill or
-- expense it came on), and the meter readings usage plans are due by.
--
-- Franchise accounting, as the franchisor. A franchisee's agreement: its
-- royalty and marketing fund rates, a minimum royalty, how often it reports
-- its sales, and the initial fee (invoiced and recognized over the term,
-- migration 145). Each sales report raises the royalty invoice.
--
-- CRM. Deals (opportunities) through their stages to won or lost, a won one
-- becoming a quote; and the record a CRM keeps of a contact or deal (its
-- source and its own id), so a sync from it updates rather than duplicates.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE approval_rule_steps (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  rule_id BIGINT NOT NULL,
  -- The rule's own approver_role is step 1; these are steps 2 onwards.
  step TINYINT NOT NULL,
  approver_role ENUM('admin', 'accountant', 'sales', 'staff', 'viewer') NOT NULL,
  UNIQUE KEY uq_rule_step (rule_id, step),
  CONSTRAINT fk_rule_steps_rule FOREIGN KEY (rule_id) REFERENCES approval_rules (id) ON DELETE CASCADE
);

CREATE TABLE contracts (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  number VARCHAR(40) NOT NULL,
  title VARCHAR(200) NOT NULL,
  kind ENUM('customer', 'vendor') NOT NULL,
  party_id BIGINT NOT NULL,
  branch_id BIGINT NULL,
  start_date DATE NOT NULL,
  -- None: open-ended, until terminated.
  end_date DATE NULL,
  -- The total contract value, when it has one.
  value DECIMAL(19,4) NULL,
  billing ENUM('none', 'monthly', 'quarterly', 'annual', 'milestones') NOT NULL DEFAULT 'none',
  auto_renew TINYINT(1) NOT NULL DEFAULT 0,
  renewal_months INT NULL,
  notice_days INT NOT NULL DEFAULT 30,
  status ENUM('draft', 'active', 'expired', 'terminated') NOT NULL DEFAULT 'draft',
  owner_user_id BIGINT NULL,
  terms TEXT NULL,
  terminated_on DATE NULL,
  termination_reason VARCHAR(300) NULL,
  created_by_user_id BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_contract_number (org_id, number),
  KEY idx_contracts_org (org_id, status, end_date),
  CONSTRAINT fk_contracts_org FOREIGN KEY (org_id) REFERENCES organizations (id),
  CONSTRAINT fk_contracts_party FOREIGN KEY (party_id) REFERENCES contacts (id)
);

CREATE TABLE contract_documents (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  contract_id BIGINT NOT NULL,
  doc_type ENUM('invoice', 'credit_note', 'estimate', 'sales_order', 'bill', 'vendor_credit', 'purchase_order') NOT NULL,
  doc_id BIGINT NOT NULL,
  linked_by_user_id BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_contract_doc (contract_id, doc_type, doc_id),
  KEY idx_contract_docs_doc (org_id, doc_type, doc_id),
  CONSTRAINT fk_contract_docs_contract FOREIGN KEY (contract_id) REFERENCES contracts (id) ON DELETE CASCADE
);

CREATE TABLE contract_events (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  contract_id BIGINT NOT NULL,
  event ENUM('created', 'activated', 'amended', 'renewed', 'terminated', 'expired') NOT NULL,
  detail VARCHAR(500) NULL,
  from_date DATE NULL,
  to_date DATE NULL,
  user_id BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_contract_events (contract_id),
  CONSTRAINT fk_contract_events_contract FOREIGN KEY (contract_id) REFERENCES contracts (id) ON DELETE CASCADE
);

CREATE TABLE asset_maintenance_plans (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  asset_id BIGINT NOT NULL,
  task VARCHAR(150) NOT NULL,
  interval_value INT NOT NULL,
  interval_unit ENUM('days', 'months', 'km', 'hours') NOT NULL,
  -- Where the plan starts from, or the last service.
  last_done_on DATE NULL,
  last_reading DECIMAL(14,2) NULL,
  next_due_on DATE NULL,
  next_due_reading DECIMAL(14,2) NULL,
  vendor_id BIGINT NULL,
  estimated_cost DECIMAL(19,4) NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  notes VARCHAR(500) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_maint_plans (org_id, is_active, next_due_on),
  CONSTRAINT fk_maint_plans_asset FOREIGN KEY (asset_id) REFERENCES fixed_assets (id) ON DELETE CASCADE
);

CREATE TABLE asset_maintenance_logs (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  asset_id BIGINT NOT NULL,
  plan_id BIGINT NULL,
  done_on DATE NOT NULL,
  description VARCHAR(300) NOT NULL,
  reading DECIMAL(14,2) NULL,
  cost DECIMAL(19,4) NOT NULL DEFAULT 0,
  vendor_id BIGINT NULL,
  bill_id BIGINT NULL,
  expense_id BIGINT NULL,
  created_by_user_id BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_maint_logs (org_id, asset_id, done_on),
  CONSTRAINT fk_maint_logs_asset FOREIGN KEY (asset_id) REFERENCES fixed_assets (id) ON DELETE CASCADE
);

CREATE TABLE asset_meter_readings (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  asset_id BIGINT NOT NULL,
  read_on DATE NOT NULL,
  reading DECIMAL(14,2) NOT NULL,
  unit ENUM('km', 'hours') NOT NULL,
  created_by_user_id BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_meter (org_id, asset_id, read_on),
  CONSTRAINT fk_meter_asset FOREIGN KEY (asset_id) REFERENCES fixed_assets (id) ON DELETE CASCADE
);

CREATE TABLE franchise_agreements (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  franchisee_id BIGINT NOT NULL,
  branch_id BIGINT NOT NULL,
  unit_name VARCHAR(150) NOT NULL,
  territory VARCHAR(150) NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  royalty_pct DECIMAL(7,4) NOT NULL,
  marketing_pct DECIMAL(7,4) NOT NULL DEFAULT 0,
  -- The least royalty a period owes, whatever the sales.
  minimum_royalty DECIMAL(19,4) NULL,
  frequency ENUM('monthly', 'quarterly') NOT NULL DEFAULT 'monthly',
  -- The sales tax rate on the royalty invoices; NULL takes the province's (Canada) or none.
  tax_rate_pct DECIMAL(7,3) NULL,
  initial_fee DECIMAL(19,4) NULL,
  initial_fee_invoice_id BIGINT NULL,
  revenue_schedule_id BIGINT NULL,
  status ENUM('active', 'ended', 'terminated') NOT NULL DEFAULT 'active',
  notes VARCHAR(500) NULL,
  created_by_user_id BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_franchise_org (org_id, status),
  CONSTRAINT fk_franchise_org FOREIGN KEY (org_id) REFERENCES organizations (id),
  CONSTRAINT fk_franchise_franchisee FOREIGN KEY (franchisee_id) REFERENCES contacts (id)
);

CREATE TABLE franchise_sales_reports (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  agreement_id BIGINT NOT NULL,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  gross_sales DECIMAL(19,4) NOT NULL,
  royalty DECIMAL(19,4) NOT NULL,
  marketing DECIMAL(19,4) NOT NULL DEFAULT 0,
  invoice_id BIGINT NULL,
  reported_on DATE NOT NULL,
  notes VARCHAR(300) NULL,
  created_by_user_id BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_franchise_period (agreement_id, period_start),
  KEY idx_franchise_reports_org (org_id),
  CONSTRAINT fk_franchise_reports_agreement FOREIGN KEY (agreement_id) REFERENCES franchise_agreements (id) ON DELETE CASCADE
);

CREATE TABLE crm_deals (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  contact_id BIGINT NULL,
  title VARCHAR(200) NOT NULL,
  amount DECIMAL(19,4) NOT NULL DEFAULT 0,
  stage ENUM('lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost') NOT NULL DEFAULT 'lead',
  probability_pct INT NOT NULL DEFAULT 10,
  expected_close DATE NULL,
  owner_user_id BIGINT NULL,
  source VARCHAR(40) NULL,
  external_ref VARCHAR(100) NULL,
  estimate_id BIGINT NULL,
  closed_on DATE NULL,
  lost_reason VARCHAR(300) NULL,
  notes VARCHAR(1000) NULL,
  created_by_user_id BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_deal_ref (org_id, source, external_ref),
  KEY idx_deals_org (org_id, stage),
  CONSTRAINT fk_deals_org FOREIGN KEY (org_id) REFERENCES organizations (id)
);

ALTER TABLE contacts
  ADD COLUMN crm_source VARCHAR(40) NULL,
  ADD COLUMN crm_ref VARCHAR(100) NULL,
  ADD UNIQUE KEY uq_contacts_crm (org_id, crm_source, crm_ref);
