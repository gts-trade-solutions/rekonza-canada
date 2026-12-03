-- ─────────────────────────────────────────────────────────────────────────────
-- An employee's home address (2026-12-03).
--
-- The CRA's T4 XML file (EMPE_ADDR) and Service Canada's ROE file (block 9)
-- carry the employee's mailing address. The books had only the province of
-- employment; this is where the person lives. The country is CAN unless given.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE employees
  ADD COLUMN home_address_line1 VARCHAR(120) NULL,
  ADD COLUMN home_address_line2 VARCHAR(120) NULL,
  ADD COLUMN home_city VARCHAR(60) NULL,
  ADD COLUMN home_province VARCHAR(2) NULL,
  ADD COLUMN home_postal_code VARCHAR(12) NULL,
  ADD COLUMN home_country VARCHAR(3) NULL;
