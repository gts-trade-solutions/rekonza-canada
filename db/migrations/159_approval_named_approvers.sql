-- ─────────────────────────────────────────────────────────────────────────────
-- Approval steps by job, person or department (2026-12-03).
--
-- A step of the approval matrix (migration 146) was a built-in role. It can
-- now also be a custom role ("Finance Manager", "CFO"), one named person, or
-- the head of the document's department (its cost centre): a $12,000 bill can
-- go Department Head → Finance Manager → CFO. A cost centre names its head.
-- A rule says whether an admin may still approve any step (as before) or only
-- the steps they are named in, so the chain cannot be gone round.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE approval_rules
  ADD COLUMN approver_kind ENUM('role', 'custom_role', 'user', 'cost_centre_head') NOT NULL DEFAULT 'role',
  ADD COLUMN approver_custom_role_id BIGINT NULL,
  ADD COLUMN approver_user_id BIGINT NULL,
  ADD COLUMN admin_may_approve TINYINT NOT NULL DEFAULT 1;

ALTER TABLE approval_rule_steps
  ADD COLUMN approver_kind ENUM('role', 'custom_role', 'user', 'cost_centre_head') NOT NULL DEFAULT 'role',
  ADD COLUMN custom_role_id BIGINT NULL,
  ADD COLUMN user_id BIGINT NULL;

ALTER TABLE cost_centres
  ADD COLUMN head_user_id BIGINT NULL;
