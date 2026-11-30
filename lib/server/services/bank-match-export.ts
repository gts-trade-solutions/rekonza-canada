import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// A bank account's best and possible matches, as an Excel sheet to filter.
//
// The client asked for the matching banking already does on screen (Best
// Matches and Possible Matches under each uncategorised line, bank-match.ts) in
// a spreadsheet, so a whole statement can be worked through, and shared with
// whoever knows what each payment was, with Excel's own filter: every
// uncategorised line, each with what it could be in the books.
//
// One row per line and candidate, so the "Match" column (Best match, Possible
// match, No match) filters the sheet down to the lines that are ready to match
// with one click, those that need a look, and those nothing in the books
// explains yet. A line with no candidate still gets its one row, "No match", so
// the sheet accounts for every line. The sheet's AutoFilter is switched on when
// it opens.
//
// The scoring is bank-match.ts's own (candidatePool, rankCandidates,
// groupMatches), never a second copy, so the sheet says what the screen says.
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor } from '../db';
import { toPaiseFromSql } from '../money-sql';
import { notFound } from '../http';
import { workbook, type Cell } from '../../xlsx';
import {
  groupMatches, rankCandidates,
  type BankLineFacts, type Candidate, type CandidateType, type GroupMatch, type ScoredCandidate,
} from '../../bank-match-score';
import { candidatePool, takenTargets } from './bank-match';

export const MATCH_SHEET_HEADER = [
  'Date', 'Description', 'Reference', 'Money in', 'Money out', 'Match',
  'Matched document type', 'Number', 'Party', 'Document date', 'Document amount', 'Score', 'Why',
] as const;

export type MatchLabel = 'Best match' | 'Possible match' | 'No match';

export interface MatchSheetLine extends BankLineFacts {
  id: number;
  best: ScoredCandidate[];
  possible: ScoredCandidate[];
  /** Several open documents of one party that add up to the line, offered only when no single best match is. */
  groups?: GroupMatch[];
}

const rupees = (p: number) => Math.round(p) / 100;

/** What a candidate is, in the words of the documents' own pages. */
export function documentTypeLabel(type: CandidateType, direction: 'in' | 'out'): string {
  switch (type) {
    case 'invoice': return 'Invoice';
    case 'bill': return 'Bill';
    case 'payment': return direction === 'in' ? 'Payment received' : 'Payment made';
    case 'expense': return 'Expense';
    case 'transfer': return 'Transfer';
    case 'journal': return 'Journal';
  }
}

/**
 * The sheet's rows, the header first: each line's best matches, then its
 * possible ones (and any group of documents that adds up to it), or one
 * "No match" row when the books hold nothing it could be.
 */
export function matchSheetRows(lines: MatchSheetLine[]): Cell[][] {
  const rows: Cell[][] = [[...MATCH_SHEET_HEADER]];
  for (const l of lines) {
    const lineCells: Cell[] = [
      l.date, l.narration, l.reference ?? '',
      l.direction === 'in' ? rupees(l.amountPaise) : null,
      l.direction === 'out' ? rupees(l.amountPaise) : null,
    ];
    const one = (label: MatchLabel, c: ScoredCandidate) => rows.push([
      ...lineCells, label, documentTypeLabel(c.type, l.direction), c.number, c.party ?? '', c.date,
      rupees(c.amountPaise), c.score, c.reasons.join('; '),
    ]);
    for (const c of l.best) one('Best match', c);
    for (const c of l.possible) one('Possible match', c);
    for (const g of l.groups ?? []) {
      const first = g.members[0];
      rows.push([
        ...lineCells, 'Possible match',
        `${g.members.length} ${first?.type === 'bill' ? 'bills' : 'invoices'} together`,
        g.members.map((m) => m.number).join(', '), g.party ?? '',
        g.members.map((m) => m.date).sort()[0] ?? '', rupees(g.amountPaise),
        Math.min(...g.members.map((m) => m.score)), g.reasons.join('; '),
      ]);
    }
    if (!l.best.length && !l.possible.length && !(l.groups ?? []).length) {
      rows.push([...lineCells, 'No match', null, null, null, null, null, null, 'Nothing open or recorded in the books has this amount, party or reference.']);
    }
  }
  return rows;
}

const ymd = (d: unknown) => (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);
const todayIst = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

export interface MatchExportOptions {
  direction?: 'in' | 'out' | null;
  from?: string | null;
  to?: string | null;
}

/** Each uncategorised line of the account with its ranked matches, oldest first. */
export async function uncategorisedWithMatches(ex: Executor, orgId: number, bankAccountId: number, opts: MatchExportOptions = {}): Promise<{
  account: { id: number; name: string };
  lines: MatchSheetLine[];
}> {
  const account = await ex.selectFrom('bank_accounts').select(['id', 'name', 'ledger_account_id'])
    .where('id', '=', bankAccountId).where('org_id', '=', orgId).executeTakeFirst();
  if (!account) throw notFound('That bank account was not found.');

  let q = ex.selectFrom('bank_transactions')
    .select(['id', 'txn_date', 'narration', 'reference', 'deposit', 'withdrawal'])
    .where('org_id', '=', orgId).where('bank_account_id', '=', bankAccountId).where('status', '=', 'unmatched');
  if (opts.from) q = q.where('txn_date', '>=', opts.from);
  if (opts.to) q = q.where('txn_date', '<=', opts.to);
  if (opts.direction === 'in') q = q.where('deposit', '>', '0');
  if (opts.direction === 'out') q = q.where('withdrawal', '>', '0');
  const raw = await q.orderBy('txn_date', 'asc').orderBy('id', 'asc').execute();

  // One pool per direction, as the list's own Best Matches pill loads it.
  const taken = await takenTargets(ex, orgId);
  const pools: Partial<Record<'in' | 'out', Candidate[]>> = {};
  const lines: MatchSheetLine[] = [];
  for (const r of raw) {
    const deposit = toPaiseFromSql(r.deposit);
    const direction: 'in' | 'out' = deposit > 0 ? 'in' : 'out';
    pools[direction] ??= await candidatePool(ex, orgId, { id: account.id, ledgerAccountId: account.ledger_account_id }, direction, taken);
    const facts: BankLineFacts = {
      date: ymd(r.txn_date), narration: r.narration, reference: r.reference,
      amountPaise: deposit || toPaiseFromSql(r.withdrawal), direction,
    };
    const { best, possible } = rankCandidates(facts, pools[direction]!);
    const groups = best.length ? [] : groupMatches(facts, [...possible]);
    lines.push({ id: r.id, ...facts, best, possible, groups });
  }
  return { account: { id: account.id, name: account.name }, lines };
}

/** The workbook to download, its file name, and how its lines fell. */
export async function bestMatchesWorkbook(ex: Executor, orgId: number, bankAccountId: number, opts: MatchExportOptions = {}): Promise<{
  filename: string; bytes: Uint8Array; lines: number; best: number; possible: number; none: number;
}> {
  const { account, lines } = await uncategorisedWithMatches(ex, orgId, bankAccountId, opts);
  const rows = matchSheetRows(lines);
  const bytes = workbook([{
    name: 'Best matches', rows, autoFilter: true,
    widths: [12, 44, 18, 12, 12, 15, 20, 18, 28, 13, 15, 8, 60],
  }]);
  const best = lines.filter((l) => l.best.length).length;
  const possible = lines.filter((l) => !l.best.length && (l.possible.length || (l.groups ?? []).length)).length;
  const safe = account.name.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Bank account';
  return { filename: `${safe} best matches ${todayIst()}.xlsx`, bytes, lines: lines.length, best, possible, none: lines.length - best - possible };
}
