import 'server-only';
import hsnData from './hsn.json';
import sacData from './sac.json';
import type { HsnDigits } from '../hsn';

// ─────────────────────────────────────────────────────────────────────────────
// The government's own HSN and SAC master, searched when a code is typed.
//
// Source: GSTN's "HSN/SAC master", the workbook the GST portal and e-invoicing
// validate codes against (https://tutorial.gst.gov.in/downloads/HSN_SAC.xlsx,
// sheets HSN_MSTR and SAC_MSTR; workbook dated 2026-04-24, downloaded
// 2026-11-30). Only the codes and their descriptions are kept: hsn.json holds
// every goods code of 2, 4, 6 and 8 digits, sac.json every service code.
//
// Why bundle it: the picker used to search only the company's own saved codes
// (Settings → HSN and SAC codes), so a new company typing 9983 was told "No
// matches found" — Zoho Books finds the code from the official list. The
// company's saved codes still come first wherever both are shown, because they
// carry the rate the company charges.
//
// Rates. The master has no rates. For services, sac.json gives the rate of
// Notification 11/2017-Central Tax (Rate) as amended up to 15/2025-CT(Rate)
// (in force from 22 September 2025) only where one entry covers the code at one
// rate with no condition; elsewhere it is null and the person is told to check
// it. For goods the rate depends on the goods' description in the rate
// schedules, not on the code alone, so no rate is offered from the master: the
// person is told to check it, unless the company's saved list has the code.
// ─────────────────────────────────────────────────────────────────────────────

export interface HsnMasterHit {
  code: string;
  description: string;
  kind: 'hsn' | 'sac';
  /** The GST rate in percent when it is reliably known for this exact code; null when the person must decide. */
  ratePct: number | null;
  /** Said beside a code whose rate is not filled. */
  rateNote: string | null;
  source: 'master';
}

export const MASTER_SOURCE = { url: (hsnData as { source: string }).source, fetched: (hsnData as { fetched: string }).fetched };
export const GOODS_RATE_NOTE = 'Check the GST rate for this code';
export const SERVICE_RATE_NOTE = 'Check the rate: it depends on the supply';

interface Entry { code: string; raw: string; kind: 'hsn' | 'sac'; ratePct: number | null }

let loaded: { list: Entry[]; byCode: Map<string, Entry> } | null = null;

/** Read once, on the first search, and kept for the life of the server. */
function master() {
  if (loaded) return loaded;
  const list: Entry[] = [];
  for (const [code, raw] of (hsnData as unknown as { entries: [string, string][] }).entries) list.push({ code, raw, kind: 'hsn', ratePct: null });
  for (const [code, raw, rate] of (sacData as unknown as { entries: [string, string, number | null][] }).entries) list.push({ code, raw, kind: 'sac', ratePct: rate });
  loaded = { list, byCode: new Map(list.map((e) => [e.code, e])) };
  return loaded;
}

/** "OTHER", "-" and the like say nothing on their own. */
const GENERIC = /^(other|others|-|–|other\.?)$/i;

/**
 * What a code is, readably. About four thousand 8-digit codes in the master
 * just say "OTHER", so a generic description takes its parent heading's
 * (6 then 4 digits up) after it: "Other — Bumpers and parts thereof".
 */
function describe(e: Entry): string {
  const own = e.raw.trim();
  if (!GENERIC.test(own)) return own;
  const { byCode } = master();
  for (let len = e.code.length - 2; len >= 4; len -= 2) {
    const parent = byCode.get(e.code.slice(0, len));
    if (parent && !GENERIC.test(parent.raw.trim())) return `Other — ${parent.raw.trim()}`;
  }
  return own === '-' ? 'No description in the master' : own;
}

/** Lengths a business may print, given Settings → Items (4, 6 or 8 digits). A SAC has 4 or 6. */
function allowedLength(e: Entry, digits: HsnDigits): boolean {
  const n = e.code.length;
  if (e.kind === 'sac') return (n === 4 || n === 6) && n >= Math.min(digits, 6);
  return (n === 4 || n === 6 || n === 8) && n >= digits;
}

const toHit = (e: Entry): HsnMasterHit => ({
  code: e.code,
  description: describe(e),
  kind: e.kind,
  ratePct: e.ratePct,
  rateNote: e.ratePct === null ? (e.kind === 'sac' ? SERVICE_RATE_NOTE : GOODS_RATE_NOTE) : null,
  source: 'master',
});

/** The master's entry for one exact code, of any length, or null when the code does not exist. */
export function lookupHsnMaster(code: string): HsnMasterHit | null {
  const e = master().byCode.get(code.trim());
  return e ? toHit(e) : null;
}

/**
 * Codes for what was typed. Digits search by code — the exact code first, then
 * the longer codes under it, shortest first (heading before sub-heading before
 * tariff item), which is how anyone who knows their codes narrows down. Words
 * search the descriptions, every word having to appear. Only codes of the
 * lengths the business prints are offered; a shorter prefix still lists the
 * qualifying codes beneath it. A goods item is offered HSNs, a service SACs.
 */
export function searchHsnMaster(
  q: string,
  opts: { kind?: 'goods' | 'service' | null; digits?: HsnDigits; limit?: number } = {},
): HsnMasterHit[] {
  const query = q.trim();
  if (!query) return [];
  const digits = opts.digits ?? 4;
  const limit = Math.max(1, Math.min(opts.limit ?? 30, 200));
  const wantKind = opts.kind === 'goods' ? 'hsn' : opts.kind === 'service' ? 'sac' : null;
  const { list } = master();
  const fits = (e: Entry) => (wantKind ? e.kind === wantKind : true) && allowedLength(e, digits);

  if (/^\d+$/.test(query)) {
    const hits = list.filter((e) => fits(e) && e.code.startsWith(query));
    hits.sort((a, b) => (a.code === query ? -1 : b.code === query ? 1 : a.code.length - b.code.length || a.code.localeCompare(b.code)));
    return hits.slice(0, limit).map(toHit);
  }

  const words = query.toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
  if (!words.length) return [];
  const hits = list.filter((e) => {
    if (!fits(e)) return false;
    const text = e.raw.toLowerCase();
    return words.every((w) => text.includes(w));
  });
  hits.sort((a, b) => a.code.length - b.code.length || a.code.localeCompare(b.code));
  return hits.slice(0, limit).map(toHit);
}
