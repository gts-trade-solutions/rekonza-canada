-- ─────────────────────────────────────────────────────────────────────────────
-- A company on trial (2026-12-03).
--
-- trial_until is the last day of a trial. Past it, everyone in the company
-- can still sign in, read everything and export it, but nothing can be
-- posted or changed until the date is moved on (by the platform's operator,
-- in the database or through /api/companies action 'trial') or cleared.
-- NULL means the company is not on trial. The audit trail records who set it.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE organizations
  ADD COLUMN trial_until DATE NULL;
