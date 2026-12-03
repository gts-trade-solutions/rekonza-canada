-- ─────────────────────────────────────────────────────────────────────────────
-- A non-resident's tax number in their own country (2026-12-03).
--
-- Box 13 of the NR4 slip (fssn_nbr in the CRA's XML): the recipient's foreign
-- tax identification number. The file carries zeros when there is none.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE contacts
  ADD COLUMN ca_foreign_tax_id VARCHAR(20) NULL;
