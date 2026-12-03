-- ─────────────────────────────────────────────────────────────────────────────
-- Electronic document retention (2026-12-02): how long each kind of attached
-- file is kept, legal holds, and a record of each file disposed of.
--
-- A file is kept a number of years after the end of the fiscal year of the
-- record it belongs to (settings scope "retention"; the law's minimum: six
-- years in Canada, eight in India). A file under a legal hold, or any file while
-- the company holds everything (an audit, a dispute), is never disposed of.
-- Disposing of a file removes its bytes from storage; file_disposals keeps what
-- it was, what it belonged to, why it could go and who let it go.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE files
  ADD COLUMN legal_hold TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN legal_hold_reason VARCHAR(300) NULL,
  ADD COLUMN legal_hold_at DATETIME NULL,
  ADD COLUMN legal_hold_by_user_id BIGINT NULL;

CREATE TABLE file_disposals (
  id                  BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id              BIGINT NOT NULL,
  file_id             BIGINT NOT NULL,
  filename            VARCHAR(255) NOT NULL,
  checksum_sha256     CHAR(64) NULL,
  size_bytes          BIGINT NOT NULL DEFAULT 0,
  attached_to         VARCHAR(120) NULL,
  retention_class     VARCHAR(20) NOT NULL,
  document_date       DATE NULL,
  kept_until          DATE NOT NULL,
  disposed_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  disposed_by_user_id BIGINT NULL,
  KEY ix_file_disposals_org (org_id, disposed_at),
  CONSTRAINT fk_file_disposals_org FOREIGN KEY (org_id) REFERENCES organizations(id)
);
