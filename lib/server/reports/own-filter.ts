import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// The document reports, narrowed to the restricted person's own documents.
//
// Most reports here are raw SQL templates rather than kysely builders, so
// ownedBy() cannot reach them. These fragments do the same job inside a
// template: for a request that sees all (an admin, someone ticked "Sees all
// records", or no request at all: the scheduler, scripts, tests) they are
// empty, so the query and its answer are exactly what they were; for a
// restricted person they add "and I created it". A report is added to
// OWN_REPORTS (own-records.ts) only once every figure in it goes through one.
// ─────────────────────────────────────────────────────────────────────────────

import { sql, type RawBuilder } from 'kysely';
import { ownerScope } from '../own-records';

/** `AND <column> = <me>` for a restricted request; nothing when it sees all. */
export function ownAnd(column: string): RawBuilder<unknown> {
  const scope = ownerScope();
  return scope === null ? sql`` : sql`AND ${sql.ref(column)} = ${scope}`;
}

/**
 * For a report read off the journal: only lines of entries the person posted
 * themselves (their own bills, expenses and journals post as them). `entryIdColumn`
 * is the line's entry id, e.g. `jl.entry_id`.
 */
export function ownEntryAnd(entryIdColumn: string): RawBuilder<unknown> {
  const scope = ownerScope();
  return scope === null
    ? sql``
    : sql`AND EXISTS (SELECT 1 FROM journal_entries own_je WHERE own_je.id = ${sql.ref(entryIdColumn)} AND own_je.posted_by_user_id = ${scope})`;
}

/**
 * Projects a restricted person may see: the ones they created and the ones they
 * are a member of (staff log their own time against a project someone else set
 * up, so membership has to open it). `projectIdColumn` is e.g. `pr.id`.
 */
export function ownProjectAnd(projectIdColumn: string, creatorColumn: string): RawBuilder<unknown> {
  const scope = ownerScope();
  return scope === null
    ? sql``
    : sql`AND (${sql.ref(creatorColumn)} = ${scope} OR EXISTS (SELECT 1 FROM project_users own_pu WHERE own_pu.project_id = ${sql.ref(projectIdColumn)} AND own_pu.user_id = ${scope}))`;
}
