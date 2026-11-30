import 'server-only';
import type { Executor } from '../db';
import { getPolicies } from './org-settings';
import { searchHsnMaster, GOODS_RATE_NOTE, SERVICE_RATE_NOTE } from '../../tax/hsn-master';
import { isHsnDigits, type HsnDigits } from '../../tax/hsn';

// ─────────────────────────────────────────────────────────────────────────────
// One search for the HSN/SAC box on the item form and on every document line.
//
// The company's own saved codes (Settings → HSN and SAC codes) come first: they
// carry the rate this company charges, and a rate history where the rate has
// changed. Then the government's master (lib/tax/hsn-master), so a code the
// company has never saved is still found, as Zoho Books finds it. A code on
// both lists is shown once, as the company's.
// ─────────────────────────────────────────────────────────────────────────────

export interface HsnSearchHit {
  code: string;
  description: string;
  kind: 'hsn' | 'sac';
  ratePct: number | null;
  rateNote: string | null;
  uqc: string | null;
  source: 'company' | 'master';
}

export async function searchHsnCodes(
  conn: Executor,
  orgId: number,
  q: string,
  opts: { kind?: 'goods' | 'service' | null; limit?: number } = {},
): Promise<{ hits: HsnSearchHit[]; digits: HsnDigits }> {
  const query = q.trim();
  const limit = Math.max(1, Math.min(opts.limit ?? 30, 200));
  const policies = await getPolicies(conn, orgId);
  const digits: HsnDigits = isHsnDigits(policies.hsn?.digits) ? policies.hsn.digits : 4;
  if (!query) return { hits: [], digits };

  let own = conn.selectFrom('hsn_codes')
    .select(['code', 'kind', 'description', 'gst_rate_pct', 'uqc'])
    .where('org_id', '=', orgId).where('is_active', '=', 1);
  if (opts.kind === 'goods') own = own.where('kind', '=', 'hsn');
  if (opts.kind === 'service') own = own.where('kind', '=', 'sac');
  if (/^\d+$/.test(query)) own = own.where('code', 'like', `${query}%`);
  else {
    const words = query.split(/\s+/).filter((w) => w.length >= 2);
    for (const w of words) own = own.where('description', 'like', `%${w}%`);
  }
  const saved = await own.orderBy('code').limit(limit).execute();

  const hits: HsnSearchHit[] = saved
    .sort((a, b) => (a.code === query ? -1 : b.code === query ? 1 : a.code.localeCompare(b.code)))
    .map((h) => ({
      code: h.code,
      description: h.description,
      kind: h.kind as 'hsn' | 'sac',
      ratePct: Number(h.gst_rate_pct),
      rateNote: null,
      uqc: h.uqc ?? null,
      source: 'company' as const,
    }));
  const seen = new Set(hits.map((h) => h.code));
  for (const m of searchHsnMaster(query, { kind: opts.kind ?? null, digits, limit })) {
    if (hits.length >= limit) break;
    if (seen.has(m.code)) continue;
    hits.push({ ...m, uqc: null });
  }
  // The exact code typed leads, whichever list it is on, so Enter takes it.
  const exact = hits.findIndex((h) => h.code === query);
  if (exact > 0) hits.unshift(...hits.splice(exact, 1));
  return { hits, digits };
}

export { GOODS_RATE_NOTE, SERVICE_RATE_NOTE };
