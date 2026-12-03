-- ─────────────────────────────────────────────────────────────────────────────
-- SCIM 2.0 user provisioning (2026-12-03).
--
-- The company's identity provider (Microsoft Entra ID, Okta, Google and the
-- like) creates, changes and switches off its users here through SCIM
-- (RFC 7643, 7644) with a bearer token an admin makes. The token is shown once
-- and kept as its SHA-256; a new one replaces the old. A provisioned user
-- carries the provider's id for them (externalId) and is marked as managed
-- there. A user is never deleted, only switched off: the books keep who did
-- what.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE scim_tokens (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  prefix VARCHAR(16) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  default_role ENUM('accountant', 'sales', 'staff', 'viewer') NOT NULL DEFAULT 'viewer',
  created_by_user_id BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at DATETIME NULL,
  revoked_at DATETIME NULL,
  UNIQUE KEY uq_scim_token_hash (token_hash),
  KEY ix_scim_tokens_org (org_id),
  CONSTRAINT fk_scim_tokens_org FOREIGN KEY (org_id) REFERENCES organizations (id) ON DELETE CASCADE
);

ALTER TABLE users
  ADD COLUMN scim_external_id VARCHAR(255) NULL,
  ADD COLUMN scim_managed TINYINT NOT NULL DEFAULT 0;
