import 'server-only';
// ─────────────────────────────────────────────────────────────────────────────
// Which expense account a bill line belongs to, suggested from what the books
// already know, best first:
//
//   1. history: the account this supplier's bills have been coded to most
//      (the last 200 lines, an item's purchase account counting for it);
//   2. the same description: the account the same words were coded to before,
//      from any supplier;
//   3. words: a line that says office supplies, fuel, rent, courier and so on
//      goes to the expense account of that name in the chart.
//
// It learns as people code bills: every bill saved is history for the next.
// Nothing is sent anywhere. A person sees the suggestion on the line and can
// change it before saving.
// ─────────────────────────────────────────────────────────────────────────────
import { sql } from 'kysely';
import type { Executor } from '../db';

export interface AccountSuggestion { accountId: number; code: string; name: string; source: 'history' | 'description' | 'keyword'; why: string }

/** Words on a line → the expense account whose name answers to them. */
const KEYWORDS: [RegExp, RegExp][] = [
  [/\b(office|stationery|paper|toner|ink|printer|pens?|folders?|staples)\b/i, /office/i],
  [/\b(fuel|gas(oline)?|petrol|diesel|car wash|parking|tolls?)\b/i, /fuel|vehicle/i],
  [/\b(rent|premises|lease of (the )?(office|shop|warehouse))\b/i, /^rent/i],
  [/\b(phone|mobile|cellular|internet|telecom|wireless|broadband)\b/i, /telephone|internet/i],
  [/\b(electricity|hydro|water|utilit(y|ies)|natural gas|heating)\b/i, /electric|water|utilit/i],
  [/\b(legal|lawyer|notary|accounting|bookkeeping|audit|consult(ing|ant))\b/i, /professional|legal/i],
  [/\b(advertis(ing|ement)|marketing|google ads|facebook|meta ads|promotion|flyers?|signage)\b/i, /advertis|marketing/i],
  [/\b(bank (fee|charge)s?|service charges?|wire fee|nsf fee)\b/i, /bank fees/i],
  [/\b(freight|shipping|courier|delivery|purolator|fedex|ups|canada post|dhl|loomis)\b/i, /freight/i],
  [/\b(commission|brokerage)\b/i, /commission/i],
  [/\b(stock|inventory|parts?|goods for resale|merchandise)\b/i, /^purchases$|cost of goods/i],
  [/\b(repair|maintenance|servicing)\b/i, /repair|maintenance/i],
  [/\b(insurance|premium)\b/i, /insurance/i],
  [/\b(travel|hotel|airfare|flight|train|taxi|uber)\b/i, /travel/i],
  [/\b(meals?|restaurant|catering|coffee)\b/i, /meal|entertain/i],
  [/\b(software|subscription|saas|licen[cs]e|cloud)\b/i, /software|subscription|office/i],
];

const STOP = new Set(['the', 'and', 'for', 'of', 'to', 'a', 'an', 'with', 'on', 'in', 'per', 'qty', 'unit', 'units', 'each']);
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w));

export async function suggestAccount(ex: Executor, orgId: number, o: { vendorId?: number | null; description?: string | null }): Promise<AccountSuggestion | null> {
  const accounts = await ex.selectFrom('accounts').select(['id', 'code', 'name']).where('org_id', '=', orgId).where('type', '=', 'expense').where('is_active', '=', 1).execute();
  if (!accounts.length) return null;
  const byId = new Map(accounts.map((a) => [a.id, a]));

  // 1. This supplier's history.
  if (o.vendorId) {
    const { rows } = await sql<{ account_id: number; n: number }>`
      SELECT t.account_id, COUNT(*) AS n FROM (
        SELECT COALESCE(l.account_id, i.purchase_account_id) AS account_id
          FROM bill_lines l JOIN bills b ON b.id = l.bill_id LEFT JOIN items i ON i.id = l.item_id
         WHERE b.org_id = ${orgId} AND b.vendor_id = ${o.vendorId} AND b.status <> 'void'
         ORDER BY b.bill_date DESC, l.id DESC LIMIT 200
      ) t WHERE t.account_id IS NOT NULL GROUP BY t.account_id ORDER BY n DESC LIMIT 1`.execute(ex);
    const top = rows[0] && byId.get(Number(rows[0].account_id));
    if (top) return { accountId: top.id, code: top.code, name: top.name, source: 'history', why: `This supplier's bills have been coded to ${top.code} ${top.name} ${rows[0].n} time${Number(rows[0].n) === 1 ? '' : 's'}.` };
  }

  const text = (o.description ?? '').trim();
  if (!text) return null;

  // 2. The same words coded before, from any supplier.
  const w = words(text);
  if (w.length) {
    const { rows } = await sql<{ account_id: number; description: string; n: number }>`
      SELECT t.account_id, t.description, COUNT(*) AS n FROM (
        SELECT COALESCE(l.account_id, i.purchase_account_id) AS account_id, l.description
          FROM bill_lines l JOIN bills b ON b.id = l.bill_id LEFT JOIN items i ON i.id = l.item_id
         WHERE b.org_id = ${orgId} AND b.status <> 'void' AND l.description IS NOT NULL
           AND (${sql.join(w.slice(0, 4).map((x) => sql`LOWER(l.description) LIKE ${`%${x}%`}`), sql` OR `)})
      ) t WHERE t.account_id IS NOT NULL
       GROUP BY t.account_id, t.description ORDER BY n DESC LIMIT 50`.execute(ex);
    let best: { id: number; score: number; n: number } | null = null;
    for (const r of rows) {
      const shared = words(r.description).filter((x) => w.includes(x)).length;
      const score = shared / Math.max(w.length, 1);
      if (score >= 0.5 && (!best || score > best.score || (score === best.score && Number(r.n) > best.n))) best = { id: Number(r.account_id), score, n: Number(r.n) };
    }
    const hit = best && byId.get(best.id);
    if (hit) return { accountId: hit.id, code: hit.code, name: hit.name, source: 'description', why: `Lines like "${text.slice(0, 40)}" have been coded to ${hit.code} ${hit.name}.` };
  }

  // 3. The words on the line.
  for (const [said, account] of KEYWORDS) {
    if (!said.test(text)) continue;
    const a = accounts.find((x) => account.test(x.name));
    if (a) return { accountId: a.id, code: a.code, name: a.name, source: 'keyword', why: `"${said.exec(text)![0]}" reads as ${a.name}.` };
  }
  return null;
}
