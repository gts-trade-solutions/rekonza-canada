# User acceptance test script — Canada edition

Written for: the client's accountant and bookkeeper who will accept the Canada edition, and whoever runs the session with them. Each scenario is one sitting of ten to twenty minutes. Tick the expected result or write down what happened instead.

Before the session: a copy of the application with the Canadian demo company (Maple Leaf Auto Parts Inc., sign in as `canada.demo@example.com`), today's date set as the book expects, and a second browser for the second person where a scenario needs one.

Legend: **Do** is what the tester does; **Expect** is what must be seen; **Pass** is ticked only when every Expect line held.

## 1. Sales tax engine

| # | Do | Expect |
|---|---|---|
| 1.1 | Sales → Invoices → New. Customer in Ontario, one line $1,000. | HST 13% ($130) on the invoice, total $1,130. Printed invoice shows the business number (RT0001) and "HST". |
| 1.2 | Same, customer in British Columbia, ship-to in BC. | GST 5% and PST 7% as separate lines; total $1,120. |
| 1.3 | Same, customer in Quebec. | GST 5% and QST 9.975%; total $1,149.75. |
| 1.4 | Same, customer outside Canada (Outside Canada as the province). | No tax; the invoice says zero-rated export. |
| 1.5 | Sales Tax → GST/HST Return for the quarter. | Lines 101, 103, 105, 106, 108, 109 filled from the invoices and bills; the Q3 figures agree with the General Ledger of the tax accounts. |
| 1.6 | Sales Tax → PST Returns. | One return per registered province with its sales and tax. |

Pass: ☐

## 2. Marketplace sales (Amazon)

| # | Do | Expect |
|---|---|---|
| 2.1 | Contacts: the Amazon customer has "Marketplace collects tax" set to "by law". | Saved; the contact shows the setting. |
| 2.2 | Sales → Marketplace Settlements. Paste the sample settlement (docs/samples or the one the client brings). Preview. | Orders listed with gross, tax collected by the marketplace, fees; totals shown; orders already booked flagged. |
| 2.3 | Choose the bank account and the deposit date; Book. | One invoice per order (approved, marketplace tax recorded as collected by the marketplace); one expense for the fees; a receipt into the marketplace clearing account; a transfer of the net to the bank on the deposit date. |
| 2.4 | Banking → the bank account. | One line for the net amount, matching the bank feed. |
| 2.5 | Paste the same report again; Book. | Every order skipped as already booked; nothing posted twice. |

Pass: ☐

## 3. Approval matrix

| # | Do | Expect |
|---|---|---|
| 3.1 | Settings → Approvals: a rule for bills over $10,000 with three steps: Department Head (the cost centre's head), Finance Manager (custom role), CFO (a named person). | Rule saved with its three steps. |
| 3.2 | As a staff member, enter a $12,000 bill on a cost centre that has a head. | Bill saved as waiting for approval; the department head sees it under the bell. |
| 3.3 | Approve as the head, then as a finance manager, then as the CFO (three sign-ins). | Each step recorded with who and when; after the third the bill is open; a fourth person cannot approve. |
| 3.4 | Try to approve as the person who entered the bill. | Refused. |

Pass: ☐

## 4. Purchase requisitions

| # | Do | Expect |
|---|---|---|
| 4.1 | Purchases → Purchase Requisitions → New: two lines, a vendor, needed by next week; Submit. | Requisition numbered PR/…; status submitted; approvers notified. |
| 4.2 | As an approver, Approve. As the requester, try to approve your own. | Approved by the first; the requester is refused. |
| 4.3 | Make order. | A purchase order with the two lines; the requisition shows the order's number and status ordered. |
| 4.4 | Settings → Approvals: a rule for purchase orders over $5,000 (accountant, then admin). Raise a $12,000 order. | Saved as a draft, "Waiting for approval" on the list; Mark as open is refused; it cannot be billed. |
| 4.5 | Approve it as the accountant, then as an admin. | Issued (open) at the second approval; "Approved" on the list. Edit it to $15,000: it goes back for approval. |

Pass: ☐

## 5. Expense claims and mileage

| # | Do | Expect |
|---|---|---|
| 5.1 | Payroll → Expense Claims: a meal in Ontario, $113 with HST $13. | Claim recorded; the ITC shown is half the HST (meals). |
| 5.2 | A mileage claim: 120 km, no rate given. | Amount 120 × $0.73 = $87.60 (2026 CRA rate; $0.67 once the employee passes 5,000 km in the year). |
| 5.3 | Open the claim on a phone; Take a photo. | The camera opens; the photo is attached as a receipt. |
| 5.4 | Approve the claims; run the next pay run. | Both repaid with the pay run, outside gross pay, not on the T4. |
| 5.5 | Put an employee's sign-in email on their employee record. Sign in as them; open My Expense Claims (bottom of the menu). Submit a taxi receipt and photograph it. | The claim shows as waiting; payroll is notified; the employee sees only their own claims and can withdraw one still waiting, not an approved one. |

Pass: ☐

## 6. Payroll, remittances and year-end slips

| # | Do | Expect |
|---|---|---|
| 6.1 | Payroll → Pay Runs: prepare the next bi-weekly run. | CPP, CPP2, EI and federal and provincial tax as the CRA's T4127 tables give for each employee's TD1 claims; a Quebec employee has QPP, QPIP and Quebec tax instead. |
| 6.2 | Post and pay the run. | The journal: salaries, employer contributions, deductions payable, the bank. |
| 6.3 | Remittances tab. | The month's CRA (and Revenu Québec) remittance due the 15th of the next month; record it; it goes from payable. |
| 6.4 | Employer Taxes tab. | Ontario EHT (or Quebec HSF/CNESST) accrued for the month. |
| 6.5 | T4 Slips for the year; e-file. | One slip per employee; a T619/T4 XML file downloads. ROE for a leaver: ROE Web XML. |
| 6.5a | RL-1 Slips (Quebec) for the year. | One slip per employee working in Quebec (boxes A to I). The RLZ-1.S summary: source deductions against what was remitted, then the employer contributions (HSF at the year's rate, CNT, WSDRF) equal to the Employer Taxes tab's, and the balance due. The RL-1 itself is keyed into Revenu Québec's service: its XML needs certified software. |
| 6.6 | Reports → Cash-flow Forecast. | The coming pay runs at the last run's net pay, and the remittances on the 15th, in the weeks ahead. |

Pass: ☐

## 7. Year-end returns

| # | Do | Expect |
|---|---|---|
| 7.1 | Tax Returns → T5018. | Each subcontractor paid $500 or more in the period, with the total; XML e-file. |
| 7.2 | Tax Returns → NR4. | The US landlord's rent with Part XIII tax withheld at 25%; XML e-file. |
| 7.3 | Tax Returns → CCA. | Each class with opening UCC, additions (half-year or AII), CCA and closing UCC. |
| 7.4 | Tax Returns → GIFI and Schedule 1 & Tax. | GIFI codes with the statement figures; Schedule 1 reconciles book income to taxable income; the estimate uses the federal and provincial rates for the year. |

Pass: ☐

## 8. Leases and revenue recognition

| # | Do | Expect |
|---|---|---|
| 8.1 | Accountant → Leases: the showroom lease (IFRS 16). | Right-of-use asset and liability on commencement; each period's interest and depreciation; the schedule agrees with the ledger. |
| 8.2 | Settings → Controls: Leases at month end ON. Wait for the sweep (or run the cron endpoint). | The next lease bill and period entry post themselves, audited as "Scheduler". |
| 8.3 | Accountant → Revenue Recognition: spread a 12-month support invoice line, Equal monthly amounts. | Twelve equal months; Deferred Revenue holds the balance; Recognize to date posts the months due. |
| 8.4 | Settings → Controls: Revenue recognition at month end ON. | The month due is recognized by the scheduler on its own. |

Pass: ☐

## 9. Contracts, CRM and maintenance

| # | Do | Expect |
|---|---|---|
| 9.1 | Contracts: a contract ending in 50 days with a 60-day notice period. | After the daily sweep, the owner has a bell notice "ends … : decide on renewal", once. Renew it: the notice goes again before the new end. |
| 9.2 | CRM: move a deal to Approved, then Win → invoice. | A draft invoice for the deal's amount; the deal shows the invoice's number. |
| 9.3 | Asset Maintenance: the delivery van's service every 10,000 km; record a reading 9,600 km. | The task is "due soon"; after the sweep whoever keeps the assets has a bell notice; at 10,000 km it is "due". |

Pass: ☐

## 10. FINTRAC

| # | Do | Expect |
|---|---|---|
| 10.1 | Two cash receipts of $6,000 and $5,000 from the Ottawa franchisee on one day. | Accountant → FINTRAC: the day listed, due in 15 days; "Identity not verified". |
| 10.2 | Identity (KYC) tab: record the franchisee's driver's licence. | The verification listed with the last four characters only; the register no longer asks. |
| 10.3 | Record the report with FINTRAC's reference. | Reported; kept five years. |
| 10.4 | Suspicious transactions: log one with its grounds; decide "not reported" with why. | The record kept with the reasoning; the audit trail shows both steps. |

Pass: ☐

## 11. Privacy (PIPEDA)

| # | Do | Expect |
|---|---|---|
| 11.1 | Settings → Privacy: log an access request; extend it once by 30 days. | Due date moves; a second extension is refused. |
| 11.2 | Log a breach and assess it as a real risk of significant harm. | Steps to report to the Commissioner and to notify the people; the record is kept 24 months. |
| 11.3 | Seal customers' and vendors' personal details: ON (server has FIELD_ENCRYPTION_KEY). | Contacts' emails and phones read as before on every screen; in the database they start with `enc:v1:`; searching an email typed in full finds the contact. |

Pass: ☐

## 12. Not-for-profit

| # | Do | Expect |
|---|---|---|
| 12.1 | Settings → Organization Profile: type "Church", charity number 123456789RR0001. | Funds General, Building, Missions, Benevolence, Endowment appear under Not-for-profit → Funds; the accounts Offerings and Tithes etc. in the chart. |
| 12.2 | An invoice or a journal tagged Fund = Building Fund. | Reports → Statement of Operations by Fund shows it in the Building Fund column; net assets move. |
| 12.3 | Donation Receipts: issue one for $500 cash; one with a $120 advantage on a $500 gift. | Receipts DR/2026/0001 and 0002; the second's eligible amount $380; the printed receipt carries the registration number and the CRA notice. |
| 12.4 | Replace the first; cancel the second. | The first is marked replaced and the new one names it; the second is cancelled and kept; neither can be deleted. |

Pass: ☐

## 13. Consolidation and branches

| # | Do | Expect |
|---|---|---|
| 13.1 | Reports → Consolidated statements with two Canadian companies whose business numbers appear on each other's contacts. | Inter-company balances and sales eliminated without linking by hand. |
| 13.2 | Reports → Statements by Branch. | A column per branch and the total; the total agrees with the ordinary Profit and Loss and Balance Sheet. |

Pass: ☐

## 14. Security and operations

| # | Do | Expect |
|---|---|---|
| 14.1 | Sign in with MFA; SSO through the identity provider; a SCIM-provisioned user signs in. | All three work; a SCIM-deactivated user cannot sign in. |
| 14.2 | Settings → Backups: take a backup; restore it to a scratch database (docs/disaster-recovery.md). | Restore completes within the RTO (4 hours) and the figures match. |
| 14.3 | `npm run test:security` against the copy. | Every check passes. |
| 14.4 | Settings → Developer → API documentation. | The OpenAPI document opens; a call with an API key to `/api/invoices` returns the invoices. |

Pass: ☐

## Sign-off

| Role | Name | Date | Result |
|---|---|---|---|
| Accountant | | | ☐ Accepted ☐ Accepted with the notes below ☐ Not accepted |
| Bookkeeper | | | |
| Project owner | | | |

Notes:
