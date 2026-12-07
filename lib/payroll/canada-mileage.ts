// ─────────────────────────────────────────────────────────────────────────────
// The CRA's reasonable per-kilometre allowance (Income Tax Regulations 7306):
// what an employer may pay an employee for the business use of their own car
// without it being a taxable benefit. A higher rate for the first 5,000 km of
// the year, a lower one after, and four cents more in the territories.
//
//   2026: 73¢ / 67¢ (Department of Finance, January 2026)
//   2025: 72¢ / 66¢
//   2024: 70¢ / 64¢
//
// A year not listed takes the latest. A company may pay another rate; the
// claim then carries the rate it chose. No GST/HST is inside a mileage
// amount: nobody charged any.
// ─────────────────────────────────────────────────────────────────────────────

export interface KmRates { first: number; after: number; north: number; firstKm: number }

export const CRA_KM_RATES: Record<number, KmRates> = {
  2024: { first: 70, after: 64, north: 4, firstKm: 5000 },
  2025: { first: 72, after: 66, north: 4, firstKm: 5000 },
  2026: { first: 73, after: 67, north: 4, firstKm: 5000 },
};

export const TERRITORIES = ['YT', 'NT', 'NU'];

export function kmRatesFor(year: number): KmRates {
  const years = Object.keys(CRA_KM_RATES).map(Number).sort((a, b) => a - b);
  const pick = years.filter((y) => y <= year).at(-1) ?? years[0];
  return CRA_KM_RATES[pick];
}

/** The rate a kilometre, in cents, for the next kilometre after `kmBefore` already driven in the year. */
export function craKmRateCents(year: number, province: string | null | undefined, kmBefore = 0): number {
  const r = kmRatesFor(year);
  const north = TERRITORIES.includes((province ?? '').toUpperCase()) ? r.north : 0;
  return (kmBefore < r.firstKm ? r.first : r.after) + north;
}

/**
 * What a journey comes to at the CRA rate, splitting it across the 5,000 km
 * line when it straddles it: the amount in cents and the blended rate a
 * kilometre it works out to.
 */
export function craMileage(km: number, year: number, province: string | null | undefined, kmBefore = 0): { amountCents: number; rateCents: number } {
  const r = kmRatesFor(year);
  const north = TERRITORIES.includes((province ?? '').toUpperCase()) ? r.north : 0;
  const atFirst = Math.max(0, Math.min(km, r.firstKm - kmBefore));
  const atAfter = km - atFirst;
  const amountCents = Math.round(atFirst * (r.first + north) + atAfter * (r.after + north));
  return { amountCents, rateCents: km > 0 ? Math.round((amountCents / km) * 100) / 100 : r.first + north };
}
