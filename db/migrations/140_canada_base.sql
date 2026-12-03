-- ─────────────────────────────────────────────────────────────────────────────
-- Canada (2026-12-01, the "Accounting Software Checklist – Canada").
--
-- A company is now in a country: India, as every company so far, or Canada.
-- A Canadian company keeps its books in CAD and charges the sales taxes of the
-- province a supply is made in:
--
--   GST    5%, federal, everywhere outside the HST provinces (CRA)
--   HST    13% Ontario; 15% New Brunswick, Newfoundland and Labrador, Prince
--          Edward Island; 14% Nova Scotia from 1 April 2025 (CRA)
--   PST    7% British Columbia, 7% Manitoba (its RST), 6% Saskatchewan, each
--          collected by the province, on top of the GST
--   QST    9.975% Quebec, collected by Revenu Québec, on top of the GST
--
-- They go in the tax columns every document already has, so posting, totals
-- and the ledger need nothing new: the federal GST in cgst, the provincial
-- PST or QST in sgst, the HST in igst (a single harmonized tax, like IGST).
-- Which province a document's tax is for is its place_of_supply, which for a
-- Canadian company holds the province's two letters (ON, QC, BC …) rather
-- than an Indian state's two digits. A line's gst_rate_pct holds the combined
-- rate (13, 14.975, 12 …), from which the province says how it splits.
--
-- Two new kinds of supply: ca_domestic (a supply made in Canada, taxed by its
-- province) and ca_export (a supply to someone outside Canada, zero-rated).
-- A Canadian company's GST/HST Business Number (123456789RT0001, fifteen
-- characters) goes where an Indian branch keeps its GSTIN.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE organizations
  ADD COLUMN country CHAR(2) NOT NULL DEFAULT 'IN' AFTER legal_name,
  -- The provincial sales taxes it is registered to collect, by province:
  -- {"BC": "PST-1234-5678", "QC": "1234567890TQ0001"}. A company charges PST
  -- or QST only in a province it is registered in.
  ADD COLUMN provincial_registrations JSON NULL,
  MODIFY gst_filing_frequency ENUM('monthly', 'quarterly', 'annual') NOT NULL DEFAULT 'monthly';

-- Whether a provincial sales tax (BC PST, Manitoba RST, Saskatchewan PST)
-- applies to the item. GST/HST and QST follow tax_pref; PST has its own list
-- of what it taxes, mostly goods, so a service starts without it.
ALTER TABLE items
  ADD COLUMN pst_exempt TINYINT(1) NOT NULL DEFAULT 0 AFTER tax_pref;

ALTER TABLE invoices
  MODIFY supply_type ENUM('intra', 'inter', 'export_lut', 'export_with_tax', 'sez', 'nil_or_exempt', 'ca_domestic', 'ca_export') NOT NULL;
ALTER TABLE bills
  MODIFY supply_type ENUM('intra', 'inter', 'export_lut', 'export_with_tax', 'sez', 'nil_or_exempt', 'ca_domestic', 'ca_export') NOT NULL;
ALTER TABLE credit_notes
  MODIFY supply_type ENUM('intra', 'inter', 'export_lut', 'export_with_tax', 'sez', 'nil_or_exempt', 'ca_domestic', 'ca_export') NOT NULL;
ALTER TABLE estimates
  MODIFY supply_type ENUM('intra', 'inter', 'export_lut', 'export_with_tax', 'sez', 'nil_or_exempt', 'ca_domestic', 'ca_export') NOT NULL;
ALTER TABLE sales_orders
  MODIFY supply_type ENUM('intra', 'inter', 'export_lut', 'export_with_tax', 'sez', 'nil_or_exempt', 'ca_domestic', 'ca_export') NOT NULL;
ALTER TABLE purchase_orders
  MODIFY supply_type ENUM('intra', 'inter', 'export_lut', 'export_with_tax', 'sez', 'nil_or_exempt', 'ca_domestic', 'ca_export') NOT NULL;
