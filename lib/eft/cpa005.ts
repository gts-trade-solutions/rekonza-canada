// ─────────────────────────────────────────────────────────────────────────────
// Canadian EFT credit files: Payments Canada Standard 005 (CPA-005), the
// 1464-character fixed-width layout Canadian banks take for direct deposits
// and supplier payments (migration 147).
//
// Laid out as RBC's "CPA-005 Credit File" specification gives it (April 2021);
// the other banks take the same standard, each with its own client numbers,
// processing centres and, sometimes, a routing line. Nothing here has been
// checked against a live bank account: the screen says so, and asks for one
// test file (file number TEST) to go through the bank first.
//
//   Every record is 1464 characters. Numeric fields are right-justified and
//   zero-filled; alphanumeric ones left-justified and space-filled; unused
//   numeric fields hold zeros, unused alphanumeric ones spaces.
//
//   A  header     1 'A' · 2–10 record count 000000001 · 11–20 client number ·
//                 21–24 file creation number · 25–30 creation date 0YYDDD ·
//                 31–35 processing centre · 36–55 blank · 56–58 currency ·
//                 59–1464 blank
//   C  credits    1 'C' · 2–10 record count · 11–20 client number · 21–24 file
//                 creation number, then up to six 240-character segments:
//                   transaction code (3) · amount in cents (10) · payment date
//                   0YYDDD (6) · 0 + institution (3) + transit (5) (9) ·
//                   account (12, alphanumeric) · zeros (22) · zeros (3) ·
//                   client short name (15) · payee name (30) · client long
//                   name (30) · client number (10) · customer number, our
//                   cross-reference (19) · zeros (9) · blank (12) · sundry
//                   information (15) · blank (22) · blank (2) · blank (11)
//                 an unused segment is blank
//   Z  trailer    1 'Z' · 2–10 record count · 11–20 client number · 21–24 file
//                 creation number · 25–38 total debits (zeros) · 39–46 number
//                 of debits (zeros) · 47–60 total credits in cents · 61–68
//                 number of credits · 69–1464 zeros
//
// The transaction code says what kind of payment it is (Payments Canada
// Standard 007): 460 is Accounts Payable, 450 Miscellaneous Payments, 729
// Commercial Accounts Payable. The bank says which it wants.
//
//   D  debits     the same as C, for pre-authorized debits (PADs) drawn
//                 from customers' accounts under Payments Canada Rule H1; the
//                 trailer carries their total and count in 25–38 and 39–46.
//                 A debit's transaction code is the PAD type (700 Business
//                 PAD is usual; the bank confirms it).
//   E / F         returned credits and debits, in the bank's returns file: the
//                 same segment, with the item's trace number in field 6 and
//                 the reason in the last field (readReturns below).
//
// RBC's web transfer puts a routing line before the header,
// $$AA01CPA1464[PROD[NL$$ (or [TEST[ for a test file); offered as an option.
// The file is plain ASCII with CRLF line ends.
// ─────────────────────────────────────────────────────────────────────────────

export const RECORD_LENGTH = 1464;
const SEGMENT_LENGTH = 240;
const SEGMENTS_PER_RECORD = 6;

export const PROCESSING_CENTRES: { code: string; label: string }[] = [
  { code: '00320', label: 'Toronto' }, { code: '00310', label: 'Montreal' }, { code: '00330', label: 'Halifax' },
  { code: '00278', label: 'Regina' }, { code: '00370', label: 'Winnipeg' }, { code: '00390', label: 'Calgary' }, { code: '00300', label: 'Vancouver' },
];

export const TRANSACTION_CODES: { code: string; label: string }[] = [
  { code: '460', label: '460 Accounts Payable' }, { code: '450', label: '450 Miscellaneous Payments' }, { code: '729', label: '729 Commercial Accounts Payable' },
];

/** Pre-authorized debit types; the bank says which it wants. */
export const DEBIT_TRANSACTION_CODES: { code: string; label: string }[] = [
  { code: '700', label: '700 Business PAD' }, { code: '701', label: '701 Personal PAD' }, { code: '430', label: '430 Bill payment' },
];

/** Why the payor's or payee's bank sent an item back (Payments Canada return reasons). */
export const RETURN_REASONS: Record<string, string> = {
  '900': 'Edit reject', '901': 'Not sufficient funds', '902': 'Cannot trace', '903': 'Payment stopped or recalled', '904': 'Post-dated or stale-dated',
  '905': 'Account closed', '906': 'Account transferred', '907': 'No chequing privileges', '908': 'Funds not cleared', '909': 'Currency or account mismatch',
  '910': 'Payor or payee deceased', '911': 'Account frozen', '912': 'Invalid or incorrect account number', '914': 'Incorrect payor or payee name',
  '915': 'Refused by payor or payee', '916': 'Not in accordance with the agreement (PAD)', '917': 'Agreement revoked (PAD)', '918': 'No pre-notification (PAD)',
  '919': 'Not in accordance with the agreement, business PAD', '920': 'Agreement revoked, business PAD', '921': 'No pre-notification, business PAD',
};

export interface Cpa005Originator {
  /** The bank's client (originator) number for the account: 10 characters. */
  clientNumber: string;
  processingCentre: string;
  /** The names the payee sees: 15 and 30 characters. */
  shortName: string;
  longName: string;
  transactionCode: string;
  /** The PAD type for debits (700 Business PAD is usual). */
  debitTransactionCode?: string;
  currency: 'CAD' | 'USD';
}

export interface Cpa005Credit {
  amountCents: number;
  /** yyyy-mm-dd */
  payDate: string;
  /** 0 + the institution (3 digits) + the transit (5 digits). */
  routing: string;
  account: string;
  payeeName: string;
  /** Our reference, echoed back by the bank on a return: 19 characters. */
  customerNumber: string;
  sundry: string;
}

/** Plain printable ASCII: accents dropped (é → e), anything else a space. */
export function ascii(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7E]/g, ' ');
}
const alpha = (s: string, n: number) => ascii(s).slice(0, n).padEnd(n, ' ');
const num = (v: number | string, n: number) => {
  const s = String(v);
  if (!/^\d*$/.test(s)) throw new Error(`Not a number: ${s}`);
  if (s.length > n) throw new Error(`${s} does not fit in ${n} digits`);
  return s.padStart(n, '0');
};

/** A date as CPA-005 writes it: 0, the year's last two digits, the day of the year (0YYDDD). */
export function julian(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  const start = Date.UTC(d.getUTCFullYear(), 0, 1);
  const doy = Math.floor((d.getTime() - start) / 86_400_000) + 1;
  return `0${String(d.getUTCFullYear() % 100).padStart(2, '0')}${String(doy).padStart(3, '0')}`;
}

/** What is wrong with the originator settings, or null. */
export function originatorProblem(o: Partial<Cpa005Originator>): string | null {
  if (!o.clientNumber?.trim() || o.clientNumber.trim().length > 10) return 'Give the client (originator) number the bank assigned: up to 10 characters.';
  if (!/^\d{5}$/.test(o.processingCentre ?? '')) return 'Choose the processing centre the bank named for the file (5 digits, e.g. 00320 Toronto).';
  if (!o.shortName?.trim()) return 'Give the short name payees see on their statement (up to 15 characters).';
  if (!o.longName?.trim()) return 'Give the long name (up to 30 characters).';
  if (!/^\d{3}$/.test(o.transactionCode ?? '')) return 'Give the 3-digit transaction code the bank wants (460 Accounts Payable is usual).';
  return null;
}

/** What is wrong with one credit, or null. */
export function creditProblem(c: Cpa005Credit): string | null {
  if (!/^0\d{8}$/.test(c.routing)) return 'needs a 3-digit institution and 5-digit transit number';
  if (!/^[0-9A-Za-z]{1,12}$/.test(c.account)) return 'has an account number that is not 1 to 12 letters and digits';
  if (!Number.isInteger(c.amountCents) || c.amountCents <= 0 || c.amountCents > 9_999_999_999) return 'has an amount a CPA-005 credit cannot carry';
  if (!c.payeeName.trim()) return 'has no payee name';
  return null;
}

function segment(o: Cpa005Originator, c: Cpa005Credit, code: string): string {
  const s = [
    num(code, 3), num(c.amountCents, 10), julian(c.payDate), num(c.routing, 9), alpha(c.account, 12),
    '0'.repeat(22), '0'.repeat(3), alpha(o.shortName, 15), alpha(c.payeeName, 30), alpha(o.longName, 30), alpha(o.clientNumber, 10),
    alpha(c.customerNumber, 19), '0'.repeat(9), ' '.repeat(12), alpha(c.sundry, 15), ' '.repeat(22), ' '.repeat(2), ' '.repeat(11),
  ].join('');
  if (s.length !== SEGMENT_LENGTH) throw new Error(`A segment came out ${s.length} long`);
  return s;
}

/**
 * The file. `fileNumber` is the file creation number (1–9999, different from
 * the last nine sent); `test` writes TEST in its place, for the bank's test.
 */
export function cpa005File(o: Cpa005Originator, opts: { fileNumber: number; created: string; test?: boolean; routingLine?: boolean }, credits: Cpa005Credit[], debits: Cpa005Credit[] = []) {
  const problem = originatorProblem(o);
  if (problem) throw new Error(problem);
  if (!credits.length && !debits.length) throw new Error('A file needs at least one credit or debit.');
  if (debits.length && !/^\d{3}$/.test(o.debitTransactionCode ?? '')) throw new Error('Give the 3-digit PAD transaction code the bank wants for debits (700 Business PAD is usual).');
  for (const c of credits) { const p = creditProblem(c); if (p) throw new Error(`${c.payeeName || 'A payee'} ${p}.`); }
  for (const c of debits) { const p = creditProblem(c); if (p) throw new Error(`${c.payeeName || 'A payor'} ${p.replace('credit', 'debit')}.`); }
  const fileNo = opts.test ? 'TEST' : num(opts.fileNumber, 4);
  if (!opts.test && !(opts.fileNumber >= 1 && opts.fileNumber <= 9999)) throw new Error('The file creation number is 1 to 9999.');
  const client = alpha(o.clientNumber.trim(), 10);
  let count = 0;
  const head = (type: string) => `${type}${num(++count, 9)}${client}${fileNo}`;
  const records: string[] = [];
  records.push(head('A') + julian(opts.created) + num(o.processingCentre, 5) + ' '.repeat(20) + o.currency + ' '.repeat(RECORD_LENGTH - 58));
  const logical = (type: 'C' | 'D', items: Cpa005Credit[], code: string) => {
    for (let i = 0; i < items.length; i += SEGMENTS_PER_RECORD) {
      const segs = items.slice(i, i + SEGMENTS_PER_RECORD).map((c) => segment(o, c, code));
      while (segs.length < SEGMENTS_PER_RECORD) segs.push(' '.repeat(SEGMENT_LENGTH));
      records.push(head(type) + segs.join(''));
    }
  };
  logical('C', credits, o.transactionCode);
  logical('D', debits, o.debitTransactionCode ?? '');
  const totalCents = credits.reduce((t, c) => t + c.amountCents, 0);
  const debitCents = debits.reduce((t, c) => t + c.amountCents, 0);
  records.push(head('Z') + num(debitCents, 14) + num(debits.length, 8) + num(totalCents, 14) + num(credits.length, 8) + '0'.repeat(RECORD_LENGTH - 68));
  for (const r of records) if (r.length !== RECORD_LENGTH) throw new Error(`A ${r[0]} record came out ${r.length} long`);
  const lines = opts.routingLine ? [`$$AA01CPA1464[${opts.test ? 'TEST' : 'PROD'}[NL$$`, ...records] : records;
  return { text: lines.join('\r\n') + '\r\n', records: records.length, credits: credits.length, totalCents, debits: debits.length, debitCents };
}

// ── The bank's returns file ──────────────────────────────────────────────────

export interface Cpa005Item {
  /** C credit, D debit, E returned credit, F returned debit, I and J reversals. */
  type: 'C' | 'D' | 'E' | 'F' | 'I' | 'J';
  returned: boolean;
  transactionCode: string; amountCents: number; date: string; routing: string; account: string;
  traceNumber: string; payeeName: string; crossReference: string; sundry: string;
  reasonCode: string | null; reason: string | null;
}

const fromJulian = (j: string) => {
  const m = /^0(\d{2})(\d{3})$/.exec(j);
  if (!m) return '';
  const d = new Date(Date.UTC(2000 + Number(m[1]), 0, Number(m[2])));
  return d.toISOString().slice(0, 10);
};

/**
 * The items in a CPA-005 file the bank sent back: a returns file (E and F
 * records), or the bank's echo of one we sent. Reads what the standard puts
 * where and is lenient about the rest (a routing line, blank lines, trailing
 * spaces cut off); the reason is taken from the last field, else any 9xx code
 * in the sundry and filler. Not checked against a live bank's file.
 */
export function readReturns(text: string): { items: Cpa005Item[]; problem: string | null } {
  const rows = text.split(/\r?\n/).filter((l) => /^[ACDEFIJZ]\d{9}/.test(l));
  if (!rows.length) return { items: [], problem: 'This is not a CPA-005 file: no A, C, D, E, F or Z records were found.' };
  const items: Cpa005Item[] = [];
  for (const raw of rows) {
    const type = raw[0] as Cpa005Item['type'];
    if (!'CDEFIJ'.includes(type)) continue;
    const r = raw.padEnd(RECORD_LENGTH, ' ');
    for (let k = 0; k < SEGMENTS_PER_RECORD; k++) {
      const seg = r.slice(24 + k * SEGMENT_LENGTH, 24 + (k + 1) * SEGMENT_LENGTH);
      if (!seg.trim() || /^0+$/.test(seg.trim())) continue;
      const at = (from: number, len: number) => seg.slice(from, from + len);
      const amount = Number(at(3, 10));
      if (!amount) continue;
      const tail = at(229, 11).trim();
      const code = /^9\d{2}/.test(tail) ? tail.slice(0, 3) : (/\b(9\d{2})\b/.exec(`${at(190, 15)} ${at(205, 22)}`)?.[1] ?? null);
      items.push({
        type, returned: type === 'E' || type === 'F', transactionCode: at(0, 3), amountCents: amount, date: fromJulian(at(13, 6)),
        routing: at(19, 9), account: at(28, 12).trim(), traceNumber: at(40, 22).trim(), payeeName: at(80, 30).trim(),
        crossReference: at(150, 19).trim(), sundry: at(190, 15).trim(),
        reasonCode: code, reason: code ? RETURN_REASONS[code] ?? `Returned (code ${code})` : (type === 'E' || type === 'F') ? (tail || 'Returned by the bank') : null,
      });
    }
  }
  return { items, problem: items.length ? null : 'The file has no items in it.' };
}
