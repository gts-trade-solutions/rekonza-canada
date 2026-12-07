-- ─────────────────────────────────────────────────────────────────────────────
-- Room for sealed contact details, and a hash for contact persons (2026-12-07).
--
-- A value sealed at rest (migration 167) is "enc:v1:" and the IV, tag and
-- ciphertext in base64: about 4/3 of the plain text plus 44 characters. A
-- 15-digit phone becomes 67 characters, which a VARCHAR(30) cannot hold, so
-- every sealed column is widened to fit the longest plain value the forms
-- allow (in four-byte characters, the worst case). The forms still check the
-- plain value's own length. Addresses, attention lines and second street
-- lines become TEXT so the row stays well inside InnoDB's row size.
--
-- A contact person's email gets the keyed hash a contact's has, so the
-- portal's sign-in by email still finds a person whose email is sealed.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE contacts
  MODIFY COLUMN email              VARCHAR(512) NULL DEFAULT NULL,
  MODIFY COLUMN phone              VARCHAR(255) NULL DEFAULT NULL,
  MODIFY COLUMN mobile             VARCHAR(255) NULL DEFAULT NULL,
  MODIFY COLUMN billing_phone      VARCHAR(255) NULL DEFAULT NULL,
  MODIFY COLUMN shipping_phone     VARCHAR(255) NULL DEFAULT NULL,
  MODIFY COLUMN billing_fax        VARCHAR(255) NULL DEFAULT NULL,
  MODIFY COLUMN shipping_fax       VARCHAR(255) NULL DEFAULT NULL,
  MODIFY COLUMN billing_address    TEXT NULL,
  MODIFY COLUMN shipping_address   TEXT NULL,
  MODIFY COLUMN billing_street2    TEXT NULL,
  MODIFY COLUMN shipping_street2   TEXT NULL,
  MODIFY COLUMN billing_attention  TEXT NULL,
  MODIFY COLUMN shipping_attention TEXT NULL;

ALTER TABLE contact_persons
  MODIFY COLUMN email  VARCHAR(512) NULL DEFAULT NULL,
  MODIFY COLUMN phone  VARCHAR(255) NULL DEFAULT NULL,
  MODIFY COLUMN mobile VARCHAR(255) NULL DEFAULT NULL,
  ADD COLUMN email_hash CHAR(64) NULL,
  ADD KEY idx_contact_persons_email_hash (org_id, email_hash);
