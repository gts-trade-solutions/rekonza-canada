-- ─────────────────────────────────────────────────────────────────────────────
-- Who sees whose records inside one company (2026-11-30, the client's ask:
-- "the user should see only what they make or upload; the admin sees all").
--
-- A company's admins see every record. Anyone else sees the documents, files
-- and entries they created themselves, unless an admin ticks "Sees all
-- records" on them (an accountant who keeps the books, an auditor). The
-- company-wide reports (statements, ledgers, GST returns, banking, payroll,
-- the audit trail) add up everyone's work, so they open only for admins and
-- for those users. lib/server/own-records.ts applies it on every request.
--
-- Existing users start without the tick: an admin decides who sees all.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE users
  ADD COLUMN sees_all_records TINYINT(1) NOT NULL DEFAULT 0 AFTER role;
