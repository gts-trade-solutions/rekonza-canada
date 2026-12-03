-- ─────────────────────────────────────────────────────────────────────────────
-- Document numbers carry the company's own fiscal year (2026-12-02): India's
-- April-to-March year as before ("INV/26-27/0042"), and the calendar year for
-- a company whose year starts in January, as a Canadian one's does
-- ("INV/2026/0042"; services/sales.ts fyLabelFor).
--
-- The Canadian companies made before this numbered their 2026 documents under
-- India's "26-27". Their counters move to "2026", so the next document carries
-- on from the same count; the numbers already issued stay as they are.
-- ─────────────────────────────────────────────────────────────────────────────

UPDATE number_series ns
  JOIN organizations o ON o.id = ns.org_id
   SET ns.fy_label = '2026'
 WHERE o.country = 'CA' AND o.fiscal_year_start_month = 1 AND ns.fy_label = '26-27'
   AND NOT EXISTS (
     SELECT 1 FROM (SELECT org_id, branch_id, doc_type FROM number_series WHERE fy_label = '2026') x
      WHERE x.org_id = ns.org_id AND x.branch_id = ns.branch_id AND x.doc_type = ns.doc_type
   );

UPDATE sequences s
  JOIN organizations o ON o.id = s.org_id
   SET s.name = CONCAT(SUBSTRING_INDEX(s.name, ':', 1), ':2026')
 WHERE o.country = 'CA' AND o.fiscal_year_start_month = 1 AND s.name LIKE '%:26-27'
   AND NOT EXISTS (
     SELECT 1 FROM (SELECT org_id, name FROM sequences WHERE name LIKE '%:2026') x
      WHERE x.org_id = s.org_id AND x.name = CONCAT(SUBSTRING_INDEX(s.name, ':', 1), ':2026')
   );
