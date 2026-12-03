-- ─────────────────────────────────────────────────────────────────────────────
-- A Canadian company's capital work-in-progress account is "Construction in
-- Progress", as a Canadian balance sheet names it (2026-12-02). New Canadian
-- companies get the name from chart-canada.ts; this renames it in those that
-- exist, where it still has the Indian name.
-- ─────────────────────────────────────────────────────────────────────────────

UPDATE accounts a
  JOIN organizations o ON o.id = a.org_id
   SET a.name = 'Construction in Progress',
       a.description = 'Cost of assets being built or installed, held until they are put to use; not depreciated, and no CCA claimed, until then.'
 WHERE o.country = 'CA' AND a.code = '1650' AND a.name = 'Capital Work-in-Progress';
