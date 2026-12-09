// ─────────────────────────────────────────────────────────────────────────────
// An amount in words, the Indian way: lakh and crore, not million; and the
// international way, thousand, million and billion, for any other currency
// and for a Canadian cheque.
//
// Printed on every tax invoice, where it is customary and where a wrong word
// is a document the customer's accountant will send back. Pure, and tested.
// ─────────────────────────────────────────────────────────────────────────────

const ONES = [
  '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
  'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function belowHundred(n: number): string {
  if (n < 20) return ONES[n];
  const t = Math.floor(n / 10);
  const o = n % 10;
  return o ? `${TENS[t]}-${ONES[o]}` : TENS[t];
}

function belowThousand(n: number): string {
  const h = Math.floor(n / 100);
  const rest = n % 100;
  return [h ? `${ONES[h]} Hundred` : '', rest ? belowHundred(rest) : ''].filter(Boolean).join(' ');
}

/** 12,34,56,789 → "Twelve Crore Thirty-Four Lakh Fifty-Six Thousand Seven Hundred Eighty-Nine". */
export function indianWords(value: number): string {
  let n = Math.floor(Math.abs(value));
  if (n === 0) return 'Zero';
  const crore = Math.floor(n / 1_00_00_000);
  n %= 1_00_00_000;
  const lakh = Math.floor(n / 1_00_000);
  n %= 1_00_000;
  const thousand = Math.floor(n / 1_000);
  n %= 1_000;
  return [
    crore ? `${indianWords(crore)} Crore` : '',
    lakh ? `${belowHundred(lakh)} Lakh` : '',
    thousand ? `${belowHundred(thousand)} Thousand` : '',
    n ? belowThousand(n) : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** 17582 paise → "Rupees One Hundred Seventy-Five and Eighty-Two Paise Only". */
export function rupeesInWords(paise: number): string {
  const rupees = Math.floor(Math.abs(paise) / 100);
  const rest = Math.abs(paise) % 100;
  return `Rupees ${indianWords(rupees)}${rest ? ` and ${belowHundred(rest)} Paise` : ''} Only`;
}

/** 1,234,567 → "One Million Two Hundred Thirty-Four Thousand Five Hundred Sixty-Seven": thousand, million, billion. */
export function internationalWords(value: number): string {
  let n = Math.floor(Math.abs(value));
  if (n === 0) return 'Zero';
  const parts: string[] = [];
  for (const [size, name] of [[1_000_000_000_000, 'Trillion'], [1_000_000_000, 'Billion'], [1_000_000, 'Million'], [1_000, 'Thousand']] as const) {
    const k = Math.floor(n / size);
    n %= size;
    if (k) parts.push(`${k >= 1000 ? internationalWords(k) : belowThousand(k)} ${name}`);
  }
  if (n) parts.push(belowThousand(n));
  return parts.join(' ');
}

/** 1250 cents → "Twelve and Fifty", the cents part in words, or none. */
export function centsInWords(cents: number): string {
  const rest = Math.abs(cents) % 100;
  return rest ? belowHundred(rest) : '';
}

/**
 * 123456 cents → "One Thousand Two Hundred Thirty-Four and 56/100 Dollars":
 * the legal amount on a Canadian (or American) cheque, the cents as a fraction
 * of a hundred so nothing can be squeezed in after them.
 */
export function chequeWords(cents: number): string {
  const whole = Math.floor(Math.abs(cents) / 100);
  return `${internationalWords(whole)} and ${String(Math.abs(cents) % 100).padStart(2, '0')}/100 Dollars`;
}
