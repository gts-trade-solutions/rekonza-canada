'use client';

// The signed-in company's ways to pay (lib/payment-modes.ts): India's or Canada's.

import { useAppStore } from '@/lib/store';
import { defaultMode, modeLabel, modeOptions, type ModeCountry, type PaymentMode } from './payment-modes';

export function useModeCountry(): ModeCountry {
  return useAppStore((s) => s.org?.country) === 'CA' ? 'CA' : 'IN';
}

/** The options to offer (keeping a saved payment's own mode), the default, and the label of any mode. */
export function usePaymentModes(keep?: string | null) {
  const country = useModeCountry();
  return {
    country,
    options: modeOptions(country, keep),
    defaultMode: defaultMode(country) as PaymentMode,
    label: (m: string | null | undefined) => modeLabel(m, country),
  };
}

/**
 * A mode's label in the signed-in company's words, for code that is not a
 * component (a table's column definitions): read once, when the cell draws.
 */
export function companyModeLabel(m: string | null | undefined): string {
  return modeLabel(m, useAppStore.getState().org?.country === 'CA' ? 'CA' : 'IN');
}
