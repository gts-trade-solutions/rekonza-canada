// ─────────────────────────────────────────────────────────────────────────────
// The General Ledger laid out as Zoho Books' Transaction Summary.
//
// The client (query list, 2026-11-30, item 7: "need to show ledgers wise in
// headers name") pointed at Zoho's report for one account: a centred header
// with the company, the report's name, "Basis : Accrual", the LEDGER'S OWN
// NAME as a heading and "From dd/mm/yyyy To dd/mm/yyyy", then the columns
// DATE, ACCOUNT, TRANSACTION DETAILS (the party), TRANSACTION TYPE,
// TRANSACTION#, REFERENCE#, DEBIT, CREDIT and AMOUNT, the running balance
// written with Dr or Cr. Printed or exported, a ledger must still say which
// ledger it is; a page of figures without the account's name is useless in a
// file of working papers.
//
// Pure functions, shared by the screen, the print, the PDF and the Excel
// export, so all four say the same thing.
// ─────────────────────────────────────────────────────────────────────────────

import { isDebitNormal } from './reports';
import type { AccountType } from '../types';

/** 2026-11-04 → 04/11/2026, as Zoho prints dates in India. */
export const ddmmyyyy = (iso: string): string => {
  const d = String(iso).slice(0, 10);
  const [y, m, day] = d.split('-');
  return y && m && day ? `${day}/${m}/${y}` : d;
};

/**
 * A running balance held in the account's normal direction, as Dr or Cr: an
 * asset or expense with a positive balance is Dr, a negative one Cr; income,
 * liabilities and equity the other way round. Zero is written without a side.
 */
export function drCr(runningPaise: number, accountType: string): { paise: number; side: 'Dr' | 'Cr' | '' } {
  if (!runningPaise) return { paise: 0, side: '' };
  const debitSide = isDebitNormal(accountType as AccountType) ? runningPaise > 0 : runningPaise < 0;
  return { paise: Math.abs(runningPaise), side: debitSide ? 'Dr' : 'Cr' };
}

/** "4,50,000.00 Cr": Indian grouping, two places, the side after it. */
export function drCrText(runningPaise: number, accountType: string): string {
  const { paise, side } = drCr(runningPaise, accountType);
  const amount = (paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return side ? `${amount} ${side}` : amount;
}

/** The header block's lines under the company name, in Zoho's order. */
export function ledgerHeaderLines(opts: { report?: string; accountName: string; from: string; to: string; basis?: 'Accrual' | 'Cash' }): {
  report: string; basis: string; ledger: string; period: string;
} {
  return {
    report: opts.report ?? 'General Ledger',
    basis: `Basis : ${opts.basis ?? 'Accrual'}`,
    ledger: opts.accountName,
    period: `From ${ddmmyyyy(opts.from)} To ${ddmmyyyy(opts.to)}`,
  };
}

/** A source kind in words, capital first: stock_adjustment → Stock adjustment; payment_received → Customer payment. */
export function transactionType(sourceType: string): string {
  const named: Record<string, string> = {
    payment_received: 'Customer Payment', payment_made: 'Vendor Payment', invoice: 'Invoice', bill: 'Bill',
    credit_note: 'Credit Note', vendor_credit: 'Vendor Credits', expense: 'Expense', journal: 'Journal',
    manual: 'Journal', retainer: 'Retainer Invoice', bank_txn: 'Bank Transaction', transfer: 'Transfer Fund',
  };
  if (named[sourceType]) return named[sourceType];
  const w = sourceType.replaceAll('_', ' ');
  return w.charAt(0).toUpperCase() + w.slice(1);
}

export interface SummaryLine {
  entryNo: number; date: string; description: string | null; memo: string | null; sourceType: string;
  debitPaise: number; creditPaise: number; runningPaise: number; contactName: string | null;
  docNumber?: string | null; reference?: string | null;
}

/** One row in Zoho's columns, as text and rupees (for the screen's cells and the exports alike). */
export function summaryRow(l: SummaryLine, account: { name: string; type: string }) {
  return {
    date: ddmmyyyy(l.date),
    account: account.name,
    details: l.contactName ?? l.description ?? l.memo ?? '',
    type: transactionType(l.sourceType),
    number: l.docNumber ?? `#${l.entryNo}`,
    reference: l.reference ?? '',
    debit: l.debitPaise / 100,
    credit: l.creditPaise / 100,
    amount: drCrText(l.runningPaise, account.type),
  };
}

export const SUMMARY_HEADERS = ['Date', 'Account', 'Transaction details', 'Transaction type', 'Transaction#', 'Reference#', 'Debit', 'Credit', 'Amount'];

/**
 * The whole report as rows for a spreadsheet: the header block first (company,
 * report, basis, the ledger's name, the period), a blank row, then the table
 * with the opening and closing balances. `withHeader` false gives the table
 * alone (a PDF prints the header block itself).
 */
export function transactionSummaryRows(
  gl: { account: { name: string; type: string }; from: string; to: string; openingPaise: number; closingPaise: number; lines: SummaryLine[] },
  org: string,
  withHeader = true,
): (string | number)[][] {
  const h = ledgerHeaderLines({ accountName: gl.account.name, from: gl.from, to: gl.to });
  const head: (string | number)[][] = withHeader ? [[org], [h.report], [h.basis], [h.ledger], [h.period], []] : [];
  return [
    ...head,
    SUMMARY_HEADERS,
    [ddmmyyyy(gl.from), gl.account.name, 'Opening Balance', '', '', '', '', '', drCrText(gl.openingPaise, gl.account.type)],
    ...gl.lines.map((l) => {
      const r = summaryRow(l, gl.account);
      return [r.date, r.account, r.details, r.type, r.number, r.reference, r.debit ? r.debit.toFixed(2) : '', r.credit ? r.credit.toFixed(2) : '', r.amount];
    }),
    [ddmmyyyy(gl.to), gl.account.name, 'Closing Balance', '', '', '', '', '', drCrText(gl.closingPaise, gl.account.type)],
  ];
}
