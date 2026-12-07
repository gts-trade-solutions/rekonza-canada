-- ─────────────────────────────────────────────────────────────────────────────
-- Notices the scheduler sends once, and equal-monthly revenue (2026-12-07).
--
-- A contract entering its notice period, and a maintenance task falling due,
-- are put under the bell of the people concerned (services/notifications.ts).
-- The date each notice went out is kept on the row, so a sweep every day does
-- not send it every day; it goes again only when the contract is renewed (its
-- end moves) or the task is done (its due date moves).
--
-- A revenue schedule spreads a line by the days of its service (migration
-- 145) or, from now, in equal monthly amounts: the same share for every
-- calendar month the service touches, which is what a subscription billed
-- by the month is.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE contracts
  ADD COLUMN notice_notified_on DATE NULL,
  ADD COLUMN notice_notified_end DATE NULL;

ALTER TABLE asset_maintenance_plans
  ADD COLUMN due_notified_on DATE NULL,
  ADD COLUMN due_notified_for VARCHAR(20) NULL;

ALTER TABLE revenue_schedules
  ADD COLUMN method ENUM('days', 'months') NOT NULL DEFAULT 'days';
