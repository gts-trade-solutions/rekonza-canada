# SOC 2 controls: what the software does, and what the operator must do

Written for the auditor preparing a SOC 2 (Type I or Type II) report on a company that runs these books, and for that company's compliance lead.

A SOC 2 report is an independent CPA firm's opinion on controls an **organization operates**, not a certificate a piece of software holds. This document does two things:

1. It lists the controls **built into the software**, mapped to the AICPA Trust Services Criteria (2017, revised points of focus 2022), with where the evidence is.
2. It lists the controls the **operator** (the company hosting and running it) must put in place for the auditor to test. The software cannot provide these.

Scope: the application, its MySQL database, the attachment store and the backups. Hosting, network and physical security are the operator's or the cloud provider's (carved out, or covered by the provider's own SOC 2 report).

---

## 1. Controls built into the software

### CC6: Logical and physical access

| Ref | Control | How it works | Evidence |
|---|---|---|---|
| CC6.1-a | Role-based access | Five roles (admin, accountant, sales, staff, viewer) plus custom roles that narrow a base role module by module. Every API route declares the module and action it needs; the request is refused otherwise. | `lib/rbac.ts`; `route()` in `lib/server/http.ts`; Settings → Users / Roles |
| CC6.1-b | Branch and record scoping | A user acts only in branches they are given. A non-admin sees only records they created unless an admin allows more. Company-wide reports are refused to them. | `lib/server/own-records.ts`; `allowedBranchIds` in `lib/server/http.ts`; test `scripts/e2e/data-isolation.mjs` |
| CC6.1-c | Tenant isolation | Every query is scoped to the signed-in company. Another company's record ids answer "not found". | `scripts/e2e/data-isolation.mjs`; `scripts/security-scan.mjs` check 4 |
| CC6.1-d | Encryption of sensitive fields | Bank account numbers, SINs, PANs and MFA secrets are stored with AES-256-GCM under `FIELD_ENCRYPTION_KEY`. | `lib/server/crypto/fields.ts`; `scripts/seal-fields.ts` |
| CC6.2 | Provisioning and de-provisioning | Admins add and switch off users. With SCIM, the identity provider adds and switches off users automatically: a person removed there loses access here at once, and their sessions end. A switched-off user is never deleted, so authorship is kept. | `lib/server/services/users.ts`; `lib/server/auth/scim.ts`; `/api/scim/v2` |
| CC6.3 | Least privilege for integrations | API keys act with a role chosen for them, are stored as SHA-256 only, and can expire or be revoked. They never reach settings, users, keys, sign-in, webhooks, privacy or companies. They are rate limited. | `lib/server/auth/api-keys.ts` (`KEY_FORBIDDEN`) |
| CC6.6-a | Strong authentication | Authenticator-app MFA with recovery codes, which can be required of admins or of everyone. Single sign-on through the company's identity provider (OpenID Connect with PKCE) can be required. Passwords are then refused except to admins. | `lib/server/auth/mfa.ts`; `lib/server/auth/oidc.ts` |
| CC6.6-b | Password policy | Every password must have at least 8 characters, with a lower-case letter, an upper-case letter and a digit. On top of that the company sets a longer minimum, an expiry age and how many earlier passwords may not be reused. A temporary password must be changed at first sign-in. There is no check against lists of breached or common passwords: the operator should rely on SSO or MFA for that strength. | `lib/server/auth/password.ts`; `lib/server/auth/password-policy.ts` |
| CC6.6-c | Brute-force protection | Eight failed sign-ins on an email, or 30 from an address, within 15 minutes lock further tries. The answer is the same for an unknown email, so the form does not reveal who has an account. | `app/api/auth/login/route.ts`; `scripts/security-scan.mjs` check 7 |
| CC6.6-d | Sessions | Opaque server-side tokens (HttpOnly, SameSite=Lax, Secure on https), revocable. Sign-out, password reset, MFA reset and switching a user off end their sessions everywhere. A session limit and a new-device notice apply. | `lib/server/auth/session.ts`; `lib/server/auth/sign-in-rules.ts` |
| CC6.7 | Data in transit | Security headers on every response: HSTS, nosniff, Referrer-Policy and frame-ancestors (no clickjacking). The database can be reached over TLS (`DB_SSL`). | `next.config.*`; `scripts/db-backup.mjs` DB options |
| CC6.8 | Malicious input | Every request body is validated against a schema (zod). Queries are parameterized (Kysely). Uploads are checked by type and size. | `body()`/`query()` in `lib/server/http.ts`; `scripts/security-scan.mjs` checks 5, 6, 9 |

### CC7: System operations (monitoring and incidents)

| Ref | Control | How it works | Evidence |
|---|---|---|---|
| CC7.2-a | Audit trail of every change | Every create, change, void, delete, approval, export, sign-in and settings change is recorded with who, when, from where, before and after, and why. The application only ever inserts. | `lib/server/audit.ts`; Accountant → Audit Trail |
| CC7.2-b | Tamper evidence | Each audit row is sealed into a SHA-256 hash chain, and *Verify integrity* shows exactly where a chain breaks. With `db/protect` installed, the database refuses updates and deletes on the trail and on posted ledger lines. | `lib/server/audit-chain.ts`; `scripts/db-protect.mjs` |
| CC7.2-c | Anomaly review | A rules engine flags unusual activity: out-of-hours and weekend work, mass deletes or voids, create-then-undo, self-approval, changes to users or controls, bulk exports, failed sign-ins. An optional AI-written review pseudonymizes the names it sends. | `lib/server/analytics/audit-review.ts`; Accountant → Audit Review |
| CC7.2-d | Financial anomaly detection | Duplicate payments, outlier bills, round sums, Benford deviations and backdated or night-time manual journals are flagged. | `lib/server/analytics/risk.ts` |
| CC7.3 | Security event notices | A sign-in from a new device sends the user a notice. Locked accounts and refused sign-ins are logged. | `lib/server/auth/sign-in-rules.ts` |
| CC7.4 | Privacy incidents | A breach register with real-risk-of-significant-harm assessment, Privacy Commissioner and individual notification steps, and 24-month retention (PIPEDA). | `lib/server/services/privacy.ts`; Settings → Privacy |

### CC8: Change management (application level)

| Ref | Control | How it works | Evidence |
|---|---|---|---|
| CC8.1-a | Period locks and year-end close | Posting into a locked period or module is refused. Year-end close runs checks and locks every module. Reopening needs an admin and a reason, and is logged. | `lib/server/ledger/posting.ts` (`assertPeriodOpen`); `lib/server/services/year-end.ts`; `period-close.ts` |
| CC8.1-b | Reasons for changes | A company can require a reason for every change. The reason is kept in the audit trail. | `readReason` in `lib/server/http.ts` |
| CC8.1-c | Admin approval to undo posted work | A non-admin's request to void, delete or change posted work waits for an admin's approval. | `lib/server/services/admin-requests.ts` |
| CC8.1-d | Schema changes | Numbered, forward-only SQL migrations, applied by `npm run db:migrate`. | `db/migrations/` |

### PI1: Processing integrity

| Ref | Control | How it works | Evidence |
|---|---|---|---|
| PI1.2-a | Balanced double entry | Every posting is checked to balance and to hit open periods and valid accounts before it is written. | `postEntry` in `lib/server/ledger/posting.ts` |
| PI1.2-b | Approval matrix (maker-checker) | Invoices, bills, credit notes, held journals and payment batches over an amount go through up to five approval steps, each by a different person, never the maker. A bill posts only at the last step. | `lib/server/services/approvals.ts` |
| PI1.2-c | Duplicate prevention | The same supplier invoice number from the same vendor is refused. Look-alike bills need a reason and go on a review list. | `lib/server/services/bill-duplicates.ts`; `duplicate-reviews.ts` |
| PI1.3 | Idempotent writes | A request repeated under its idempotency key returns the first answer instead of posting twice. | `lib/server/idempotency.ts` |
| PI1.4 | Integration and reconciliation checks | Subledgers are checked against the ledger: receivables, payables, stock, GST/HST and payroll. | `lib/server/services/integration-check.ts`; Accountant → Integration Check |

### A1: Availability

| Ref | Control | How it works | Evidence |
|---|---|---|---|
| A1.2-a | Encrypted daily backups | A consistent mysqldump of the database and the attachments, each gzipped and encrypted with AES-256-GCM, with a SHA-256 manifest. Each run is recorded. | `scripts/db-backup.mjs`; `docs/backups.md`; Settings → Backups |
| A1.2-b | Monitoring of backups | Settings → Backups warns when the newest backup or the last proved restore is overdue. | `backup_runs` table |
| A1.3 | Restore tested | The drill restores the newest backup into a scratch database and proves it matches. RTO is 4 hours and RPO 24 hours. | `npm run db:backup -- drill`; `docs/disaster-recovery.md` |

### C1 / P: Confidentiality and privacy

| Ref | Control | How it works | Evidence |
|---|---|---|---|
| C1.1 | Retention and disposal | Retention policy by record class. The legal minimum is enforced: 6 years in Canada, 8 in India. Legal hold blocks disposal. Each disposal is logged. | `lib/server/files/retention.ts`; Documents → Retention |
| P1–P8 | Privacy rights | Consent records per person and purpose, access and correction requests with deadlines and one extension, and the breach register. Under PIPEDA or India's DPDP Act, depending on the company's country. | `lib/server/services/privacy.ts` |
| P6 | Disclosure to sub-processors | The AI features send only pseudonymized text, and only when the company has turned AI on. | `lib/server/analytics/audit-review.ts`; `lib/server/ai/config.ts` |

---

## 2. Controls the operator must run

The auditor tests these at the company. The software helps with some of them; none can be met by the software alone.

| Criteria | What the operator must have | Where the software helps |
|---|---|---|
| CC1 Control environment | Code of conduct, an org chart with security roles, background checks, security awareness training (annual, with records) | — |
| CC2 Communication | Security policies published to staff, a way to report incidents, customer-facing commitments (terms, privacy notice) | Privacy officer contact in Settings → Privacy |
| CC3 Risk assessment | An annual risk assessment, including fraud risk, with treatment plans | Risk analytics (`risk.ts`) feed the fraud-risk part |
| CC4 Monitoring | Internal audit or a periodic control review, deficiencies tracked to closure | Audit Review and Integration Check give evidence to review |
| CC5 Control activities | Written procedures for the controls in section 1, with owners | This document |
| CC6.4 Physical access | Data-centre physical security (usually the cloud provider's SOC 2 report) | — |
| CC6.5 Media disposal | Secure wiping of disks and retired backups | Encrypted backups are unreadable without `BACKUP_KEY` |
| CC6.x Key management | `FIELD_ENCRYPTION_KEY`, `BACKUP_KEY` and the session secret kept in a secrets manager, rotated, never on the backup disk | Keys are read from the environment only |
| CC6.x Access reviews | A quarterly review of every user's role and branches, signed off; leavers removed within 24 hours | Settings → Users lists roles, last sign-in, MFA; SCIM automates leavers |
| CC7.1 Vulnerability management | Dependency updates, `npm audit` in CI, an annual external penetration test | `scripts/security-scan.mjs` before each release; `docs/security-testing.md` |
| CC7.3–7.5 Incident response | An incident response plan with roles, a tested runbook and post-incident reviews | Audit trail and breach register supply the facts |
| CC8.1 Change management | Code review before merge, CI tests green (unit, e2e, smoke), separation of developer and deployer, release records | `npm run test:unit`, `scripts/e2e/*`, `scripts/smoke.mjs` |
| CC9 Vendor risk | Due diligence and contracts with the host, email provider, OpenAI (if AI is on) and payment processors | — |
| A1.1 Capacity | Monitoring of CPU, memory, disk and database growth, with alerts | `docs/performance.md` gives the measured headroom |
| A1.2 Backup operation | A daily schedule (Task Scheduler or cron), off-site copies in the required region, a monthly restore drill | `scripts/db-backup.mjs`, `docs/backups.md` |

## 3. For a Type II period

Evidence the auditor will sample over the period (usually 6 or 12 months):

- **Users:** the user list at quarter ends and the sign-off of each access review. Leavers and the date access ended (SCIM audit rows: actor "SCIM provisioning").
- **Audit trail:** an integrity verification run at least monthly (Accountant → Audit Trail → Verify integrity), with its result kept.
- **Backups:** daily backup rows and monthly drill results from `backup_runs` (Settings → Backups, exportable).
- **Period close:** year-end and month-end lock records, and any reopen with its reason.
- **Approvals:** samples of bills and payment batches over the approval threshold, with their approval actions.
- **Changes:** pull requests with reviews and green test runs for each release. Migrations applied, with dates.
- **Security:** `scripts/security-scan.mjs` output (`.local/security-scan.json`) for each release, and the external penetration test report with remediation evidence.
