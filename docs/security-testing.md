# Security testing

Written for the release manager and for the firm booked to do the external penetration test.

## Before every release: the automated scan

```
npm start                    # or point it at a staging copy
SCAN_BASE=https://staging.example npm run test:security
```

`scripts/security-scan.mjs` runs the checks an external test starts with, against a running copy. It reads only. The exceptions are failed sign-ins for an address that has no account, and one session it signs out. It writes `.local/security-scan.json` and exits 1 on any failure.

| # | Check |
|---|---|
| 1 | Security headers on pages and API answers (nosniff, Referrer-Policy, frame-ancestors / X-Frame-Options, HSTS on https); no X-Powered-By |
| 2 | Session cookie is HttpOnly, SameSite=Lax/Strict, and Secure on https |
| 3 | Every API route (found from `app/api/**/route.ts`) refuses a caller with no session, except the routes meant to be public |
| 4 | Company A cannot read or delete company B's invoices, customers, bills or files by their ids |
| 5 | 450 SQL-injection and odd-input probes on query strings cause no server error and show no database error. A form-encoded POST is refused. |
| 6 | Path traversal in file ids is refused and leaks nothing |
| 7 | Repeated failed sign-ins are slowed down (429), and a wrong password reads the same for real and unknown emails |
| 8 | A signed-out session, a forged session cookie and a forged SCIM token are all refused |
| 9 | Input put in the sign-in page address is not reflected unescaped |

Run it **after** the browser tests: its sign-in checks count against the 30-failures-per-15-minutes limit for the machine's address.

Regression tests for earlier findings stay in the unit and browser suites: `scripts/tests/security-fixes.test.ts`, `security-more.test.ts`, `scripts/e2e/data-isolation.mjs` and `scripts/auth-flow.mjs`.

## Once a year: the external penetration test

The scan does not replace it. Scope for the firm:

- **Authentication:** password, MFA (TOTP and recovery codes), OpenID Connect SSO, SCIM provisioning tokens, API keys, session handling and fixation, account lockout.
- **Authorization:** role and custom-role permissions on every route; branch scoping; own-records scoping; tenant isolation between companies; the approval matrix (can a step be skipped?).
- **Input handling:** every write route's validation, file uploads (type sniffing, size, stored XSS in filenames), CSV/XLSX imports, OCR-read content, PDF generation.
- **Business logic:** posting into locked periods, reversing posted documents, double payment, duplicate-bill guards, idempotency keys, PAD and payment-batch file generation.
- **Outbound:** webhooks (SSRF), email templates (injection), the AI assistant (prompt injection against the read-only tools).
- **Infrastructure** (operator's environment): TLS configuration, database exposure, backup storage and key handling.

Record each finding, its fix and the retest in the release notes. Keep the report for the SOC 2 auditor (`docs/soc-controls.md`, CC7.1).

## Results

| Date | Build | Scan | Notes |
|---|---|---|---|
| 2026-12-03 | local, release build | 25 passed, 2 failed, 1 info | Fixed and rechecked the same day: pages sent `X-Powered-By: Next.js` (now `poweredByHeader: false`); a malformed `from` date on the invoice list gave a 500 (not an injection: queries are parameterized, and no database error was shown). Dates are now validated (400) on invoices, bills, expenses, journal, payments, bank transactions and sales/purchase documents. |
| 2026-12-08 | local, release build (260d00a, with SAML, self-service claims and the OpenAPI routes) | 27 passed, 0 failed, 1 info | 294 API routes refused or public. The first run reported "error text leaks internals" on the trial balance; it was the scan's own mistake, twice over: it probed `/api/reports/trial-balance`, which is not a route (reports are `/api/reports?report=…`), and its pattern took "inter_" in the 404 page's font class for a MySQL `ER_` code. The scan now probes the real report, refuses to probe a route that is not there, and matches only capital `ER_` codes and real stack-trace lines. The 450 probes then found no server error and no database error. |
