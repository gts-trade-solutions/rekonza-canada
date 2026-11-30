-- ─────────────────────────────────────────────────────────────────────────────
-- Who set up each recurring invoice profile (2026-11-30, "users see only their
-- own records; the admin sees all", migration 138).
--
-- Every other sales document already says who raised it; a recurring profile
-- did not, so a user who sees only their own records could not be shown their
-- own profiles. From now on the person who creates a profile is kept here.
-- Profiles made before this have no creator (NULL): like any record with no
-- creator, only admins and "sees all" users see them.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE recurring_invoices
  ADD COLUMN created_by_user_id BIGINT NULL,
  ADD INDEX idx_recurring_invoices_creator (org_id, created_by_user_id);
