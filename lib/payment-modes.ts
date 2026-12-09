// How a payment was made, for both countries (migration 174).
//
// India's ways to move money (NEFT, RTGS, IMPS, UPI) are not Canada's. A
// Canadian company pays and is paid by EFT (direct deposit, and the CPA-005
// files of payment batches), Interac e-Transfer, wire, cheque, card, or its
// bank's online bill payment. Each country is offered its own list; the one
// column holds both, so a payment keeps the way it was actually made.

export const PAYMENT_MODES = [
  'cash', 'cheque', 'neft', 'rtgs', 'imps', 'upi', 'card', 'netbanking', 'other',
  'eft', 'wire', 'etransfer',
] as const;

export type PaymentMode = (typeof PAYMENT_MODES)[number];
export type ModeCountry = 'IN' | 'CA';

const LABEL: Record<PaymentMode, string> = {
  cash: 'Cash', cheque: 'Cheque', neft: 'NEFT', rtgs: 'RTGS', imps: 'IMPS', upi: 'UPI', card: 'Card',
  netbanking: 'Net banking', other: 'Other',
  eft: 'EFT', wire: 'Wire transfer', etransfer: 'Interac e-Transfer',
};

/** What a Canadian calls the same thing: a bank's online bill payment. */
const LABEL_CA: Partial<Record<PaymentMode, string>> = { netbanking: 'Online banking' };

/** The ways offered to a company of each country, most used first. */
const OFFERED: Record<ModeCountry, PaymentMode[]> = {
  IN: ['neft', 'rtgs', 'imps', 'upi', 'cheque', 'cash', 'netbanking', 'card', 'other'],
  CA: ['eft', 'etransfer', 'wire', 'cheque', 'cash', 'netbanking', 'card', 'other'],
};

export const isPaymentMode = (v: unknown): v is PaymentMode => (PAYMENT_MODES as readonly string[]).includes(v as string);

export function modeLabel(mode: string | null | undefined, country: ModeCountry = 'IN'): string {
  if (!mode) return '';
  if (!isPaymentMode(mode)) return mode;
  return (country === 'CA' && LABEL_CA[mode]) || LABEL[mode];
}

/**
 * The modes to offer, as options. A payment already saved with a mode outside
 * the list (an Indian mode in older Canadian books) keeps it on the list, so
 * opening it to edit does not change how it was made.
 */
export function modeOptions(country: ModeCountry = 'IN', keep?: string | null): { value: PaymentMode; label: string }[] {
  const list = [...OFFERED[country]];
  if (keep && isPaymentMode(keep) && !list.includes(keep)) list.push(keep);
  return list.map((m) => ({ value: m, label: modeLabel(m, country) }));
}

/** The usual way money moves between businesses: NEFT in India, EFT in Canada. */
export const defaultMode = (country: ModeCountry = 'IN'): PaymentMode => (country === 'CA' ? 'eft' : 'neft');

/** An electronic transfer between banks, as bank matching and the reports group them. */
export const isBankTransfer = (mode: string | null | undefined) =>
  mode === 'neft' || mode === 'rtgs' || mode === 'imps' || mode === 'upi' || mode === 'netbanking' || mode === 'eft' || mode === 'wire' || mode === 'etransfer';
