import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// The "Uncategorised" tab of Payments Made and Payments Received.
//
// The client asked for banking's uncategorised lines where the payments are
// kept: a payment clerk looks at Purchases → Payments Made, not at each bank
// account in turn, and the money that left the bank without a payment against
// it is exactly what they still have to record. So the tab lists, across every
// bank, cash and card account, the statement lines still unmatched (banking's
// own "uncategorised"), money out on Payments Made and money in on Payments
// Received, each with banking's best match (bank-match.ts scores it; nothing is
// scored twice here).
//
// "Record as payment" saves the payment through the ordinary payment form and,
// in the same database transaction, matches the line to it with banking's own
// matchLine(): the payment posts its one entry, the match posts nothing, and
// banking afterwards shows the line matched to that payment exactly as if it
// had been matched there. If the two do not agree (another account, another
// amount, already matched), nothing is saved at all.
//
// Banking is company-wide: these lines are refused (the /api/banking area) to
// someone who sees only their own records, and the payment route refuses a
// bank line from them too.
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor, Trx } from '../db';
import { toPaiseFromSql } from '../money-sql';
import { ApiError, badRequest, notFound } from '../http';
import { bestMatchesFor, bankLine, matchLine } from './bank-match';
import type { ScoredCandidate } from '../../bank-match-score';

export type MoneyDirection = 'in' | 'out';

export interface UncategorisedLine {
  id: string;
  date: string;
  bankAccountId: string;
  bankName: string;
  bankKind: string;
  narration: string;
  reference: string | null;
  amountPaise: number;
  direction: MoneyDirection;
  /** Banking's confident matches for the line, best first (empty when none). */
  best: Pick<ScoredCandidate, 'type' | 'id' | 'number' | 'party' | 'date' | 'amountPaise' | 'score' | 'reasons'>[];
}

const ymd = (d: unknown) => (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);

/**
 * Every unmatched statement line in one direction, newest first, with its best
 * matches. `limit` bounds the rows; `count` and `totalPaise` are over all of them.
 */
export async function uncategorisedLines(
  ex: Executor, orgId: number, direction: MoneyDirection, opts: { limit?: number } = {},
): Promise<{ lines: UncategorisedLine[]; count: number; totalPaise: number }> {
  const amountCol = direction === 'in' ? 't.deposit' : 't.withdrawal';
  const rows = await ex.selectFrom('bank_transactions as t')
    .innerJoin('bank_accounts as b', 'b.id', 't.bank_account_id')
    .select(['t.id', 't.txn_date', 't.narration', 't.reference', 't.deposit', 't.withdrawal', 't.bank_account_id', 'b.name as bank_name', 'b.kind as bank_kind'])
    .where('t.org_id', '=', orgId)
    .where('t.status', '=', 'unmatched')
    .where(amountCol, '>', '0')
    .orderBy('t.txn_date', 'desc').orderBy('t.id', 'desc')
    .execute();
  const totalPaise = rows.reduce((t, r) => t + toPaiseFromSql(direction === 'in' ? r.deposit : r.withdrawal), 0);
  const shown = rows.slice(0, opts.limit ?? 500);
  const best = await bestMatchesFor(ex, orgId, shown.map((r) => r.id));
  return {
    count: rows.length,
    totalPaise,
    lines: shown.map((r) => ({
      id: String(r.id),
      date: ymd(r.txn_date),
      bankAccountId: String(r.bank_account_id),
      bankName: r.bank_name,
      bankKind: String(r.bank_kind),
      narration: r.narration,
      reference: r.reference ?? null,
      amountPaise: toPaiseFromSql(direction === 'in' ? r.deposit : r.withdrawal),
      direction,
      best: (best.get(r.id) ?? []).slice(0, 3).map((c) => ({
        type: c.type, id: c.id, number: c.number, party: c.party, date: c.date, amountPaise: c.amountPaise, score: c.score, reasons: c.reasons,
      })),
    })),
  };
}

/**
 * Before a payment is saved against a bank line: the line exists, is still
 * uncategorised, is money in the payment's direction and went through the
 * account the payment names. Said in plain words now, rather than as
 * banking's matching refusal after the payment was half made.
 */
export async function assertLineFitsPayment(
  ex: Executor, orgId: number, bankLineId: number, payment: { kind: 'received' | 'made'; bankAccountId: string | number },
): Promise<void> {
  const line = await bankLine(ex, orgId, bankLineId).catch(() => { throw notFound('That bank line does not exist.'); });
  if (line.status === 'matched') throw new ApiError(409, 'That bank line is already matched or categorised. Refresh the Uncategorised tab.', 'conflict');
  if (line.status === 'excluded') throw badRequest('That bank line is excluded. Restore it in Banking first.');
  const wanted: MoneyDirection = payment.kind === 'received' ? 'in' : 'out';
  if (line.direction !== wanted) {
    throw badRequest(`That bank line is money ${line.direction}, so it cannot be a payment ${payment.kind}.`);
  }
  if (Number(payment.bankAccountId) !== line.bankAccountId) {
    throw badRequest(`That bank line is on ${line.bankName}: record the payment through ${line.bankName}.`);
  }
}

/**
 * Match a bank line to the payment just saved, inside the same transaction,
 * through banking's own matchLine (bank-match.ts). The payment already posted
 * its entry; the match only links the line, so nothing is posted twice.
 */
export async function matchLineToNewPayment(trx: Trx, orgId: number, userId: number | null, bankLineId: number, paymentId: number, _paymentNumber?: string): Promise<void> {
  try {
    await matchLine(trx, orgId, userId, bankLineId, [{ type: 'payment', id: paymentId }]);
  } catch (e) {
    // The amounts differ: say it about the payment, not about banking's picks.
    if (e instanceof ApiError && e.code === 'difference') {
      const line = await bankLine(trx, orgId, bankLineId);
      throw new ApiError(409,
        `The bank line is ${(line.amountPaise / 100).toFixed(2)} but this payment does not come to that in the bank. `
          + 'Make the payment the same amount as the line (bank charges included) and save again. Nothing was saved.',
        'amount_mismatch');
    }
    throw e;
  }
}
