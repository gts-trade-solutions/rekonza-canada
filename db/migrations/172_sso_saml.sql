-- ─────────────────────────────────────────────────────────────────────────────
-- Single sign-on by SAML 2.0 beside OpenID Connect (2026-12-07).
--
-- A company's identity provider speaks one or the other. For SAML, `issuer`
-- holds the provider's entity ID (the Issuer its assertions carry), the
-- provider's single sign-on URL is where the browser is sent, and its signing
-- certificate checks every assertion. This app's own entity ID, assertion
-- consumer URL and metadata are worked out from the site and the company, so
-- nothing about them is stored. client_id belongs to OpenID only.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE sso_configs
  ADD COLUMN protocol ENUM('oidc', 'saml') NOT NULL DEFAULT 'oidc' AFTER org_id,
  ADD COLUMN saml_entry_point VARCHAR(500) NULL,
  ADD COLUMN saml_idp_cert TEXT NULL,
  MODIFY COLUMN client_id VARCHAR(300) NULL;
