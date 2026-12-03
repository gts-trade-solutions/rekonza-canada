'use client';

// ─────────────────────────────────────────────────────────────────────────────
// The rate picker of a Canadian company's purchase, expense, bank line or
// project (migration 140): the rates charged in a province on a date — the
// HST, or the GST with and without the PST/RST/QST, and none (lib/tax/canada.ts).
// An Indian company gets null and keeps its GST rates.
// ─────────────────────────────────────────────────────────────────────────────

import { useMemo } from 'react';
import { useAppStore } from '@/lib/store';
import { caRateOptions, isProvince } from './canada';

export interface CaRatePicker {
  /** The province the rates are for, or null when the branch has none yet. */
  province: string | null;
  options: { value: string; label: string; ratePct: number }[];
  /** The province's full rate, the default for a taxable line. */
  full: number;
}

/** Rates for a province, as picker options. */
export function caPicker(province: string | null | undefined, date: string): CaRatePicker {
  if (!province || !isProvince(province)) {
    return { province: null, options: [{ value: '0', label: 'No tax (0%)', ratePct: 0 }], full: 0 };
  }
  const options = caRateOptions(province, date).map((o) => ({ value: String(o.ratePct), label: o.label, ratePct: o.ratePct }));
  return { province, options, full: options[0]?.ratePct ?? 0 };
}

/** The picker for something bought or paid at a branch: its province's rates. Null in an Indian company. */
export function useBranchCaRates(branchId: string | number | null | undefined, date: string): CaRatePicker | null {
  const country = useAppStore((s) => s.org?.country);
  const branches = useAppStore((s) => s.branches);
  return useMemo(() => {
    if (country !== 'CA') return null;
    // No branch named: the primary one, where the books post what has no branch of its own.
    const b = (branchId ? branches.find((x) => String(x.id) === String(branchId)) : undefined) ?? branches.find((x) => x.isPrimary) ?? branches[0];
    return caPicker(b?.stateCode, date || new Date().toISOString().slice(0, 10));
  }, [country, branches, branchId, date]);
}

/** Whether the signed-in company is Canadian. */
export function useCanadian(): boolean {
  return useAppStore((s) => s.org?.country) === 'CA';
}
