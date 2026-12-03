-- ─────────────────────────────────────────────────────────────────────────────
-- Part XIII (non-resident) tax held back by a Canadian company (2026-12-02,
-- with migration 142): it is owed to the CRA under the non-resident account,
-- apart from payroll deductions, so it has a payable of its own. The account
-- an Indian company uses for TCS (code 2310) serves, renamed, as the Canadian
-- chart's other tax accounts do; ledger/chart-canada.ts names it the same way
-- for a new Canadian company.
-- ─────────────────────────────────────────────────────────────────────────────

UPDATE accounts a JOIN organizations o ON o.id = a.org_id
   SET a.name = 'Non-Resident Tax Payable (Part XIII)', a.is_active = 1,
       a.description = 'Part XIII tax held back from rent, royalties, management fees, interest or dividends paid to non-residents, until remitted to the CRA by the 15th of the next month.'
 WHERE o.country = 'CA' AND a.code = '2310';
