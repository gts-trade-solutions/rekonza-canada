# US GAAP copy of Rekonza

This folder is a full copy of Rekonza (every module) with the US GAAP financial statements added: a classified balance sheet, a multi-step income statement, cash flows by the indirect method and changes in stockholders' equity. Open them from **Reports → US GAAP**, or with the **US GAAP** button on the Profit and Loss and Balance Sheet pages.

It is its own project:

- **Git:** its own repository with no remote, so it cannot push to Rekonza's GitHub.
- **Database:** its own MySQL, on port 3311.
- **Port:** 5101 (Rekonza uses 5001).

Nothing here changes Rekonza.

## Run it

```powershell
powershell -File scripts/local-mysql.ps1 start   # this copy's MySQL (port 3311)
npm run dev                                      # http://localhost:5101
```

Sign in with `arun@raceautospares.in` and the password `Rekonza@2026`. This is the demo company, seeded as at 30 Nov 2026. Stop the database with `powershell -File scripts/local-mysql.ps1 stop`.

## Database

The data lives in `.local/mysql`, which git ignores. The connection settings are in `.env.local`: database `usgaap`, user `usgaap_user`. To set it up from nothing on another PC:

1. Initialise the data folder:
   ```powershell
   & "C:\Program Files\MySQL\MySQL Server 8.0\bin\mysqld.exe" --no-defaults --initialize-insecure --basedir="C:\Program Files\MySQL\MySQL Server 8.0" --datadir="$PWD\.local\mysql" --console
   ```
2. Start it with `powershell -File scripts/local-mysql.ps1 start`.
3. Create the database and user. Use the password you put in `.env.local`:
   ```sql
   CREATE DATABASE usgaap;
   CREATE USER 'usgaap_user'@'localhost' IDENTIFIED BY '…';
   GRANT ALL ON usgaap.* TO 'usgaap_user'@'localhost';
   ```
4. Build the schema with `npm run db:migrate`.
5. Seed the demo company with `npm run db:seed`. On the 1st of a month, run it with `DEMO_AS_OF` set to the last day of the previous month, because the seed refuses future-dated entries.

## Tests

- `npm run test:unit`: the full Rekonza suite plus `scripts/tests/us-gaap.test.ts`.
- `BASE=http://localhost:5101 node scripts/e2e/us-gaap.mjs`: 41 browser checks of the US GAAP page.

## Canada edition (in progress)

Being built from "Accounting Software Checklist – Canada", in stages. A company is now in a country: India, as before, or Canada.

**Stage 1, the Canadian base, is done (migration 140):**

- **Company:** choose Canada at sign-up or under New company. Books are in CAD from 1 January, with a Canadian chart of accounts.
- **Sales tax by province:** GST 5%, HST (ON 13%, NS 14%, NB/NL/PE 15%), PST (BC 7%, MB 7%, SK 6%) and QST 9.975%. Rates are dated in `lib/tax/canada.ts`.
- **Sales:** taxed by the province the supply is made in; exports are zero-rated. PST and QST are charged only in a province the company is registered in (Settings → Statutory).
- **Purchases:** GST/HST is claimed back as input tax credits, and QST as input tax refunds when registered. PST is part of the cost.
- **Returns:** Sales Tax → GST/HST return (GST34 lines), QST return and PST returns, each checked against the ledger.
- **Screens:** amounts in dollars; provinces, GST/HST numbers and postal codes; India's GST, TDS, e-invoice, payroll and Tally screens are hidden.

**Stage 2, Canadian payroll, is done (migration 141):**

- **Employees:** province of employment, SIN (stored sealed, shown masked), salaried or hourly, pay frequency (weekly, every two weeks, twice a month, monthly), vacation pay %, TD1 claim amounts, CPP/EI exemptions.
- **Pay runs:** CPP (QPP in Quebec), CPP2, EI (Quebec's lower rate), QPIP, and federal and provincial income tax, by the CRA's Payroll Deductions Formulas (T4127). This includes Ontario's surtax and health premium, BC's tax reduction, and Alberta's and Yukon's credits. The year's maximums carry from run to run.
- **Posting:** a run posts gross pay and the employer's share against CPP/QPP, EI, QPIP, income tax and net pay payables. Paying it clears net pay from the bank.
- **Remittances:** each month, to the CRA (CPP, EI, tax) and Revenu Québec (QPP, QPIP, Quebec tax), due the 15th of the next month.
- **Slips:** T4 slips and the T4 Summary, checked against what was remitted. The Record of Employment shows blocks 6, 10–12, 15A–C, 16 and 17A, and says what is still missing.
- **Rates:** 2026 and 2027 tables in `lib/payroll/canada-rates.ts`, from the CRA's T4127 124th edition. Each constant is checked against its brackets in the tests. **Quebec income tax uses Revenu Québec's 2026 figures for 2027 pay** until Quebec publishes its 2027 formulas, and runs say so.
- **Added since:** RL-1 slips and the RLZ-1.S summary (below); T4, T5018 and NR4 XML for CRA Internet filing, and the ROE Web upload (lib/payroll/canada-efile.ts); the CRA's bonus method and commission (TD1X) employees (migration 153); employer payroll taxes, Ontario, BC, Manitoba and NL health taxes, Quebec HSF, CNT, WSDRF and CNESST, and the other boards (migration 150, the Employer taxes tab).
- **Not yet:** Revenu Québec's RL-1 XML file. Revenu Québec accepts it only from software it has certified and given an authorization number, so the slips are keyed into its online service or certified software from the RL-1 tab.

Payroll demo: after `seed-canada.ts`, run `npx tsx --conditions=react-server --env-file=.env.local scripts/seed-canada-payroll.ts` (five employees, ten pay runs from July to November 2026, remittances to October). Test it with `BASE=http://localhost:5101 node scripts/e2e/canada-payroll.mjs`.

**Stage 3, year-end returns, is done (migrations 142, 143):** under **Tax Returns** for a Canadian company.

- **T5018:** flag a vendor as a construction subcontractor. The return lists each one paid more than $500 before GST/HST in the period, with GST/HST and PST in box 22. It is due six months after the period ends.
- **NR4:** a non-resident vendor carries an income code and rate. Each bill holds back Part XIII tax (25%, or a treaty rate) into its own payable. The return shows the slips, the month-by-month remittances (due the 15th) and the balance.
- **CCA (Schedule 8):** capital cost allowance by class from the fixed-asset register, with opening UCC, additions, proceeds, the accelerated-incentive first-year rule, recapture and terminal loss. Asset classes carry their CCA class and rate.
- **GIFI (T2):** Schedules 100 and 125 with every total, four checks against the books, and a code-and-amount export for tax software. An account can be moved to another GIFI item.
- **Added since:** the T5018 and NR4 XML for the CRA's Internet file transfer (lib/payroll/canada-efile.ts), and Part XIII tax held back on expenses as on bills.
- **Not yet:** the T2 return itself (it is filed with certified tax software).
- **Check before filing:** the CCA rules follow the CRA's pages as read on 2 December 2026. Budget 2025's proposed changes (100% for classes 44, 46 and 50; reinstated incentives) are **not** applied, because the CRA still lists them as proposed. The 2026 class 10.1 vehicle limit was not published; the 2025 limit is used and the schedule says so.

Year-end demo: after the other two seeds, run `npx tsx --conditions=react-server --env-file=.env.local scripts/seed-canada-yearend.ts`. Test it with `BASE=http://localhost:5101 node scripts/e2e/canada-yearend.mjs`.

Try it: run `npx tsx --conditions=react-server --env-file=.env.local scripts/seed-canada.ts`, then sign in as `canada.demo@example.com` with `Rekonza@2026` (Maple Leaf Auto Parts Inc., Toronto).

Tests: `scripts/tests/canada.test.ts`, `canada-payroll.test.ts` and `canada-t2.test.ts` (in `npm run test:unit`) and `BASE=http://localhost:5101 node scripts/e2e/canada.mjs`.

**Have a Canadian accountant check before real filings:** the tax rates, the return lines and the BC commission bands were taken from published sources, not confirmed by a professional.

**Canadian sales tax everywhere (checked 2 December 2026):** besides invoices and bills, the province's taxes are now applied in vendor credits (GST/HST and a registered QST reversed, PST back out of cost), expenses, recurring bills and invoices, the bank's categorise and Add Transaction, project billing, the sale of a fixed asset, quick-created items and item groups, landed costs (a PST on freight is cost), and bulk import (provinces, GST/HST numbers, Canadian rates). Quotes, sales orders, credit notes and purchase orders keep totals to the cent, not rounded to the dollar. Printed and shared documents show GST, PST/QST and HST, the GST/HST number and dollars, also in the customer portal and on a shared link; the reports list shows Canada's returns instead of India's; India's GST-on-advance is refused. Settings → Integrations shows a Canadian company what it exchanges with its bank, the CRA and Service Canada by file (statements, PAD and EFT files, T4, T5018, NR4 and ROE), and what is not connected for Canada (bank feeds, online payments, filing returns from the app, RL-1 XML), instead of India's GST portals, Razorpay and Account Aggregator; Razorpay, which asks for rupees, refuses a company keeping its books in another currency. Tests: the last six tests in `scripts/tests/canada.test.ts`, and `BASE=http://localhost:5101 node scripts/e2e/canada-everywhere.mjs`.

**Document numbers carry the company's own year (migration 144):** India's April-to-March "26-27" as before, the calendar year for a company whose year starts in January ("INV/2026/0023"). The Canadian demo's counters moved to "2026" and carry on from the same count; numbers already issued stay. The scheduler raises recurring documents in each company's own context.

**RL-1 slips (Revenu Québec):** a tab of Canadian payroll. Box A employment income, B.A the QPP contribution, B.B the second additional contribution (QPP2), C EI, D RPP, E Quebec income tax, G the QPP pensionable salary (to the additional maximum), H QPIP, I the QPIP salary (to its maximum); the RLZ-1.S totals against what was remitted to Revenu Québec. The summary also carries the employer's own contributions, as the Employer taxes tab works them out: the Health Services Fund at the year's rate on the Quebec payroll, labour standards (CNT) on each employee's pay to its maximum, and the WSDRF less training; their payments clear the oldest owed first. CNESST is not on the RLZ-1.S (it is squared on the CNESST's own statement of wages). The T4's box 26 now stops at the additional maximum (YAMPE), and box 56 at the QPIP maximum, as the CRA's T4 instructions say.

**Stage 4, leases and revenue recognition (migration 145):** under Accountant, for any company.
- **Leases** (`lib/leases/schedule.ts`, `lib/server/services/leases.ts`): IFRS 16 (and Ind AS 116), US GAAP (ASC 842) or ASPE 3065. The liability is the payments discounted at the borrowing rate; a finance lease (IFRS 16, ASC 842 finance, ASPE capital) is depreciated and accrues interest; an ASC 842 operating lease has one straight-line cost; short-term, low-value and ASPE operating leases are rent. Each payment is raised as a bill from the lessor (so its GST/HST, PST and Part XIII tax are the bill's; tax not claimed back goes to rent, not into the liability). Disclosures: current and non-current liability, the maturity analysis, the year's costs, checked against the ledger. The US GAAP balance sheet shows right-of-use assets and the liability split into current and non-current; the cash flows leave a new lease out and put finance-lease principal in financing. Not handled: initial direct costs, incentives, prepayments, variable payments, remeasurement or modification, and lessor accounting.
- **Revenue recognition** (`lib/revenue/schedule.ts`, `lib/server/services/revenue-recognition.ts`): a posted invoice line spread over its service by days; deferred on the invoice date to account 2405, recognized month by month; an invoice with a schedule cannot be edited, voided or deleted until the schedule is cancelled (which reverses its entries).
- Demo: `npx tsx --conditions=react-server --env-file=.env.local scripts/seed-canada-leases.ts` (a showroom under IFRS 16, a short-term forklift, a 12-month service plan). Tests: `scripts/tests/leases.test.ts` and `BASE=http://localhost:5101 node scripts/e2e/leases.mjs`.

**Stage 5, approvals, contracts, maintenance, franchise and CRM (migration 146):** for any company.
- **Approval matrix** (`services/approvals.ts`): a rule can add up to four more steps, each a role, taken one after the other by different people (never the maker, never someone who took an earlier step); the document posts, or the payment batch is released, at the last step. A rejection starts the steps over. Covers invoices, bills, credit notes, manual journals and payment batches. Settings on the Approvals screen.
- **Contracts** (`services/contracts.ts`, Sales → Contracts): with customers or vendors; value, term, billing, renewal (on its own, or by notice) and the notice period, flagged when it starts; documents put under a contract measure what has been billed or bought against its value; renew, terminate, history. The daily scheduler renews or expires contracts past their end.
- **Asset maintenance** (`services/asset-maintenance.ts`, Accountant → Asset Maintenance): plans on fixed assets by days or months, or by km or hours of use; services logged (with their cost and the bill or expense), meter readings, what is due and due soon.
- **Franchise accounting** (`services/franchise.ts`, Sales → Franchise), as the franchisor: agreements with royalty and marketing-fund rates and a minimum royalty; each sales report raises the royalty invoice (with the province's tax); the initial fee is invoiced and recognized over the term through the revenue schedules of stage 4; unreported periods and unpaid royalties shown.
- **CRM** (`services/crm.ts`, Sales → CRM): deals through lead, qualified, proposal and negotiation to won or lost, weighted by stage; a won deal becomes a quote. Another CRM pushes contacts and deals to `POST /api/crm` with `action: "sync"` and an API key; records are matched by the CRM's own ids, so a sync updates rather than duplicates. Deal and contract changes are sent out as webhook events.
- Demo: `npx tsx --conditions=react-server --env-file=.env.local scripts/seed-canada-stage5.ts`. Tests: `scripts/tests/stage5.test.ts` and `BASE=http://localhost:5101 node scripts/e2e/stage5.mjs`.
- Not built: a live HubSpot or Salesforce connector (the sync endpoint is what one calls), approval routing by branch or department, contract documents (files) beyond the existing attachments, and franchisee-side accounting.

**Stage 6, privacy, FINTRAC, audit review, marketplace tax, EFT and single sign-on (migration 147):**
- **PIPEDA** (`services/privacy.ts`, Settings → Privacy, for a Canadian company): a privacy officer; records kept six years from the end of the company's own tax year (the CRA's rule); a request answered within 30 days, extendable once by up to 30 more if made before the first 30 are up; a breach assessed for a real risk of significant harm, reported to the Privacy Commissioner, with the people affected and other organizations told; every breach kept on record for 24 months, whatever the assessment; the Commissioner's report written out from the record. An Indian company keeps the DPDP Act screens.
- **FINTRAC** (`services/fintrac.ts`, Accountant → FINTRAC Cash Reports, Canada only): the large cash transaction register, worked out from cash payments received (mode Cash, or into a cash account): $10,000 or more from one payer in a day, single or added up; due in 15 days; each report's FINTRAC reference recorded and kept five years; cash kept just under the threshold pointed out for a person to consider a suspicious transaction report. Whether the business is a reporting entity is its own setting.
- **Audit trail review** (`lib/server/analytics/audit-review.ts`, Accountant → Audit Trail Review, any company): rules over the audit trail in the company's time zone (night and weekend work, many deletions and voids, documents made then undone, self-approval, changes to access and controls, bulk exports, failed sign-ins, many sign-in addresses). The written review is by the AI model when `OPENAI_API_KEY` is set and the assistant is on (charged to AI credits; names replaced by "User 1", "User 2"… before sending, and put back after); otherwise by the rules, and it says so.
- **Marketplace sales tax** (Canada): a customer can be a marketplace collecting the provincial tax (PST/QST) or all the tax. Its invoices charge only the rest (the HST is always the seller's), and keep what the marketplace collects; the GST/HST and PST returns show those sales apart. **Which taxes a marketplace collects depends on the marketplace and the province: confirm before relying on it.**
- **Canadian EFT** (`lib/eft/cpa005.ts`, Purchases → Payment Batches): a supplier's institution and transit numbers (kept with the account number); the paying account's CPA-005 settings (client number, processing centre, names, transaction code, last file number); a released batch downloads as a CPA-005 credit file, 1464-character records, as RBC's specification lays it out, with a TEST file and RBC's routing line as options. **Not checked against a live bank: send a TEST file through the bank first.**
- **Single sign-on** (`lib/server/auth/oidc.ts`, Settings → Sign-ins, admins): OpenID Connect with PKCE, for Microsoft Entra ID, Google Workspace, Okta and the like. Issuer, client id, sealed secret, email domains; the ID token's RS256 signature, issuer, audience, expiry and nonce are checked here. Only existing users can sign in. "Require it" refuses passwords to all but admins. The provider's address must be https (http only on localhost, for testing).
- Demo: `npx tsx --conditions=react-server --env-file=.env.local scripts/seed-canada-stage6.ts`. Tests: `scripts/tests/stage6.test.ts` (with a mock identity provider) and `BASE=http://localhost:5101 node scripts/e2e/stage6.mjs`.
- Not built: SAML, automatic user creation at first sign-in (SCIM), CPA-005 debit files and return files, FINTRAC's electronic reporting itself (reports are made in FINTRAC's own system), and a check of the marketplace rules province by province.

**Still to build:** the lease accounting extras listed above; stage 7, the testing checklist (performance, disaster recovery, security).
