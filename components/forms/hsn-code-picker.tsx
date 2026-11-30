'use client';

// ─────────────────────────────────────────────────────────────────────────────
// The HSN/SAC box, as Zoho Books has it: type a code (or words) and the
// matching codes appear with what they cover, from the company's own saved
// codes first and then GSTN's HSN/SAC master (GET /api/hsn-codes/search).
// Choosing one fills the code and hands the caller the rate where it is known;
// where it is not, the option says "check the rate". A full code typed and not
// chosen is kept when the list is closed (Enter takes the top match, which for
// a full code is that code).
//
// Used by the item form (goods and services) and every document line.
// ─────────────────────────────────────────────────────────────────────────────

import { useEffect, useMemo, useRef, useState } from 'react';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { api } from '@/lib/api/client';
import { typedCode, withTypedCode } from '@/lib/options';

export interface HsnHit {
  code: string;
  description: string;
  kind: 'hsn' | 'sac';
  ratePct: number | null;
  rateNote: string | null;
  uqc: string | null;
  source: 'company' | 'master';
}

/** A properly formed code: 4, 6 or 8 digits. */
const fullCode = (q: string) => /^\d{4}(\d{2}){0,2}$/.test(q.trim());

/**
 * What a code is, readable: GSTN's master writes its descriptions in capitals
 * ("PARTS AND ACCESSORIES OF THE MOTOR VEHICLES…"); a description printed under
 * an item on an invoice reads better in sentence case. Codes and roman numerals
 * stay as they are. Null when the hit has nothing useful to say.
 */
export function readableHsnDescription(hit: Pick<HsnHit, 'description' | 'source'> | null | undefined): string | null {
  const d = hit?.description?.trim();
  if (!d || /^no description/i.test(d)) return null;
  if (hit!.source === 'company' || d !== d.toUpperCase()) return d;
  const lower = d.toLowerCase().replace(/(i{1,3}|iv|v|vi{0,3}|ix|x)/g, (m) => m.toUpperCase());
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

export function HsnCodePicker({
  value,
  onPick,
  savedOptions,
  kind,
  placeholder = 'Code',
  className,
  contentClassName,
  createLabel = 'Use this code',
  slot,
}: {
  value: string;
  /** The code chosen (empty when cleared), with what the search knows of it when it came from the list. */
  onPick: (code: string, hit: HsnHit | null) => void;
  /** The company's saved codes, shown before anything is typed. */
  savedOptions: ComboboxOption[];
  kind: 'goods' | 'service' | 'both';
  placeholder?: string;
  className?: string;
  contentClassName?: string;
  createLabel?: string;
  slot?: string;
}) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<HsnHit[]>([]);
  const [loading, setLoading] = useState(false);
  const known = useRef(new Map<string, HsnHit>());

  // Asked of the server a moment after typing stops; an older answer arriving
  // late is dropped, so the list always matches what is in the box.
  useEffect(() => {
    const query = q.trim();
    if (!query) { setHits([]); setLoading(false); return; }
    let live = true;
    setLoading(true);
    const t = setTimeout(() => {
      api.get<{ hits: HsnHit[] }>('/api/hsn-codes/search', { q: query, kind: kind === 'both' ? 'all' : kind, limit: 40 })
        .then((r) => {
          if (!live) return;
          for (const h of r.hits) known.current.set(h.code, h);
          setHits(r.hits);
        })
        .catch(() => { if (live) setHits([]); })
        .finally(() => { if (live) setLoading(false); });
    }, 180);
    return () => { live = false; clearTimeout(t); };
  }, [q, kind]);

  const options = useMemo<ComboboxOption[]>(() => {
    if (!q.trim()) return withTypedCode(savedOptions, value);
    const list = hits.map((h) => ({
      value: h.code,
      label: h.code,
      sublabel: h.description,
      meta: h.ratePct !== null ? `${h.ratePct}%` : 'check the rate',
      group: h.source === 'company' ? 'Your saved codes' : 'GST HSN/SAC master',
    }));
    // The chosen code stays visible (and selected) while another is searched.
    return value && !list.some((o) => o.value === value) ? [...withTypedCode(savedOptions, value).filter((o) => o.value === value), ...list] : list;
  }, [q, hits, savedOptions, value]);

  const pick = (code: string) => onPick(code, code ? known.current.get(code) ?? null : null);

  /** A full code typed and left: kept when it is on either list, as Zoho keeps it. */
  const keepTyped = (typed: string) => {
    const c = typedCode(typed);
    if (!fullCode(c)) return;
    const hit = known.current.get(c);
    if (hit || savedOptions.some((o) => o.value === c)) { pick(c); return; }
    // Not seen yet (typed faster than the search answered): ask once for that exact code.
    void api.get<{ hits: HsnHit[] }>('/api/hsn-codes/search', { q: c, kind: kind === 'both' ? 'all' : kind, limit: 1 })
      .then((r) => {
        const exact = r.hits.find((h) => h.code === c);
        if (exact) { known.current.set(c, exact); onPick(c, exact); }
      })
      .catch(() => {});
  };

  return (
    <span data-slot={slot ?? 'hsn-code-picker'} className="contents">
      <Combobox
        options={options}
        value={value}
        onChange={pick}
        filter={!q.trim()}
        onQueryChange={setQ}
        onDismissQuery={keepTyped}
        placeholder={placeholder}
        searchPlaceholder="Type the code or what it is"
        emptyMessage={loading ? 'Searching the HSN/SAC master…' : 'No such code. Check the digits, or use it as typed below.'}
        createLabel={createLabel}
        onCreate={(typed) => { const c = typedCode(typed); if (c) onPick(c, known.current.get(c) ?? null); }}
        matchMode="prefix"
        showAvatar={false}
        clearable
        className={className}
        contentClassName={contentClassName}
      />
    </span>
  );
}
