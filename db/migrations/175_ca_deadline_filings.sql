-- ─────────────────────────────────────────────────────────────────────────────
-- A Canadian return marked as filed (2026-12-09).
--
-- Tax Deadlines (lib/server/tax/canada-calendar.ts) knows a payroll remittance
-- is done from what Payroll records, but the returns themselves (GST/HST, QST,
-- T4 and RL-1, NR4, T5018, the T2 and its balance of tax) are filed with the
-- CRA and Revenu Québec outside Rekonza, which does not hear back. So a return
-- dropped off the list once its day passed, filed or not.
--
-- Now whoever files it can say so: the day it went in and, if they have it,
-- the confirmation number the CRA gave. A return marked filed stays on the
-- list as done; one past its day and not marked is listed as not marked filed
-- rather than overdue, since Rekonza still cannot know. One row per return,
-- named by the calendar's own key (gsthst:2026-07-01, t4:2026, t2:2026, ...).
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE ca_deadline_filings (
  id                    BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id                BIGINT NOT NULL,
  deadline_key          VARCHAR(40) NOT NULL,
  filed_on              DATE NOT NULL,
  confirmation          VARCHAR(40) NULL,
  recorded_by_user_id   BIGINT NULL,
  created_at            TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ca_deadline_filing (org_id, deadline_key),
  CONSTRAINT fk_ca_deadline_filing_org FOREIGN KEY (org_id) REFERENCES organizations(id)
);
