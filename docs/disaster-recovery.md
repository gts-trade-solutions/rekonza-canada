# Disaster recovery

Written for whoever is on call for the books in production.

## Targets

| | Target | How it is met |
|---|---|---|
| **Recovery time (RTO)** | **4 hours** from the decision to recover to people working again | A tested restore: the database restore itself takes minutes (see *Drill results*). Most of the four hours is for getting a server and switching the address over. |
| **Recovery point (RPO)** | **24 hours** | A daily encrypted backup (`npm run db:backup`, scheduled as in `docs/backups.md`). For less, ship MySQL binary logs to the same region every few minutes. The daily backup remains the legal copy. |

## What a backup holds

- `<database>-<time>.sql.gz.enc`: the whole database (books, users, audit trail, settings), consistent at one moment, gzipped and encrypted (AES-256-GCM).
- `<database>-files-<time>.bin.gz.enc`: the attachments (bill scans, contracts, receipts), encrypted the same way.
- `<…>.json`: a manifest with sizes and SHA-256 sums.

Nothing can be restored without `BACKUP_KEY`. It lives in the secrets manager, never on the backup disk. Two named people must be able to get it.

## Who does what

| Role | Person | Does |
|---|---|---|
| Incident lead | *(name, phone)* | Declares the disaster, decides restore versus wait, keeps the timeline |
| Restorer | *(name, phone)* | Runs the steps below |
| Communicator | *(name, phone)* | Tells users and, if personal information may be affected, the privacy officer (breach register, PIPEDA steps) |

## Recovery runbook

Times are a guide toward the 4-hour target.

1. **Declare (0:00–0:15).** The incident lead decides that the server or database is lost or corrupt. Start the timeline in the incident log.
2. **Server (0:15–1:30).** Bring up a replacement host: same Node.js major version, MySQL 8, the app's code at the release tag that was live. Follow `docs/vps.md`. Set the environment from the secrets manager: `DB_*`, `FIELD_ENCRYPTION_KEY`, the session secret, `BACKUP_KEY`, `FILE_STORAGE_DIR`, the mail settings.
3. **Fetch the newest good backup (1:30–1:45).** Copy the newest `.sql.gz.enc`, its `-files-` partner and the manifest from off-site storage. Prove them:
   ```
   npm run db:backup -- verify <file.sql.gz.enc>
   ```
4. **Restore (1:45–2:15).**
   ```
   npm run db:backup -- restore <file.sql.gz.enc> --into <database> --files-into <FILE_STORAGE_DIR>
   npm run db:migrate          # brings an older backup up to the code's schema
   node scripts/db-protect.mjs # reinstalls the tamper-proof triggers if they were not in the dump
   ```
5. **Start and check (2:15–3:00).**
   ```
   npm run build && npm start
   node scripts/smoke.mjs        # every screen opens, in each company
   ```
   Then in the app:
   - Accountant → Audit Trail → **Verify integrity**: the hash chain must be whole.
   - Accountant → Integration Check: subledgers agree with the ledger.
   - The trial balance balances.
6. **Switch over (3:00–3:30).** Point the address (DNS or the load balancer) at the new host. Check https and sign in.
7. **Tell people (3:30–4:00).** Tell users what time the books are restored to (the backup's time from the manifest). Anything entered after that time must be entered again. Record the actual RTO and RPO in the incident log.
8. **Afterwards.** Hold a post-incident review within 5 working days. If personal information was exposed, follow the breach steps (Settings → Privacy → Breaches).

## Drill: once a month

```
npm run db:backup            # a fresh backup
npm run db:backup -- drill   # restores the newest into <database>_restore_check, checks its ledger lines (count, total debits, total credits) against the live books, records the time
```

Settings → Backups shows the last backup against the recovery point and the date of the last proved restore, and says when no drill has been run. Write the result below.

## Drill results

| Date | Database size | Backup took | Restore and compare took | Result | By |
|---|---|---|---|---|---|
| 2026-12-08 | 16.1 MB (production, rekonza_canada) | 2 s (257 KB encrypted, 3 attachments) | 26 s into `rekonza_canada_restore_check` | **PASS**: 1,563 journal lines match the live books | Claude |
| 2026-12-08 | 21.3 MB (development laptop, usgaap) | 4 s (466 KB encrypted, 28 attachments) | 32 s into `usgaap_restore_check` | **PASS**: 2,445 journal lines match the live books | Claude |
| *(filled in by each drill)* | | | | | |

On a development copy the database user needs the scratch database once, as root: `CREATE DATABASE <db>_restore_check; GRANT ALL PRIVILEGES ON <db>_restore_check.* TO '<user>'@'127.0.0.1';` (the production server had it already).
