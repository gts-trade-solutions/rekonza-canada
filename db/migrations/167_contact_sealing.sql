-- ─────────────────────────────────────────────────────────────────────────────
-- Customers' and vendors' personal details sealed at rest (2026-12-07).
--
-- With the privacy setting on (PIPEDA principle 7, safeguards), a contact's
-- email, phone numbers and addresses, and its contact persons' email and
-- phones, are stored sealed with FIELD_ENCRYPTION_KEY (crypto/fields.ts), as
-- bank account numbers already are. A sealed email cannot be searched by
-- LIKE, so its keyed hash is kept beside it for an exact match: the contacts
-- list still finds "amy@example.ca" typed in full.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE contacts
  ADD COLUMN email_hash CHAR(64) NULL,
  ADD KEY idx_contacts_email_hash (org_id, email_hash);
