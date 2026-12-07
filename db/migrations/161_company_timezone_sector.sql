-- ─────────────────────────────────────────────────────────────────────────────
-- The company's own clock and what kind of organisation it is (2026-12-07).
--
-- timezone: the IANA zone the company works in (America/Toronto, Asia/Kolkata).
-- Empty, it is taken from the country and the primary branch's province. The
-- fraud rules read it, so "keyed at night" and "keyed on a weekend" mean the
-- company's night and weekend, not India's.
--
-- sector: a business, or a not-for-profit (a charity, a school, a healthcare
-- organisation, a church). A not-for-profit keeps funds and issues donation
-- receipts (migration 168); charity_number is its CRA registration (the
-- business number with RR0001), printed on every official receipt.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE organizations
  ADD COLUMN timezone VARCHAR(64) NULL,
  ADD COLUMN sector ENUM('business', 'npo', 'school', 'healthcare', 'church') NOT NULL DEFAULT 'business',
  ADD COLUMN charity_number VARCHAR(20) NULL;
