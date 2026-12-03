import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// A review of the audit trail (the Canada checklist's stage 6): who did what,
// read for the patterns an auditor looks for, and a short written review.
//
// The rules, over audit_log for a period, in the company's own time zone:
//
//   off_hours        work done at night (22:00–06:00) or at the weekend
//   undo_heavy       many deletions and voids by one person in a day, or a
//                    large share of everything they did
//   create_undo      a document made and then deleted or voided by the same
//                    person within a day, again and again
//   self_approval    an approval given by the person who made the document
//   privileged       changes to users, roles, approval rules, locks, sign-in
//                    and company settings, API keys and webhooks
//   bulk_export      many exports in a day, and exports of personal data
//   failed_signins   repeated failed sign-ins
//   many_addresses   one person signing in from many addresses
//
// Each finding is a pattern worth a look, not a wrong: a night's work before a
// deadline is innocent. The journal-level checks (round sums, backdating,
// Benford's law) are on Risk & Anomalies (analytics/risk.ts) and not repeated.
//
// The written review. With an AI model set up (OPENAI_API_KEY) and the
// assistant on, the findings are sent to it with every person's name replaced
// by "User 1", "User 2"… and no addresses, document names or details: only
// what was done, how often and when. The names are put back in its answer
// here, so the model never sees who anyone is. It is charged to the AI credits
// like any other use. Without a model, the review is written by the rules and
// says so.
// ─────────────────────────────────────────────────────────────────────────────

import { db, transaction, type Executor } from '../db';
import { ApiError } from '../http';
import { aiMode, creditCostUsd } from '../ai/config';
import { createProvider } from '../ai/assistant';
import { costMicroUsd, millicreditsFor, MIN_CHARGE_MC, priceFor } from '../ai/pricing';
import { aiSettingsFor } from '../ai/settings';
import { prepareWallet, spendCredits, walletView } from '../billing/wallet';

export type Severity = 'high' | 'medium' | 'low';
export type FindingKind = 'off_hours' | 'undo_heavy' | 'create_undo' | 'self_approval' | 'privileged' | 'bulk_export' | 'failed_signins' | 'many_addresses';

export interface AuditRow {
  id: number; at: Date; action: string; targetType: string | null; targetId: string | null; targetLabel: string | null;
  userId: number | null; user: string | null; detail: string | null; ip: string | null;
}

export interface Finding {
  kind: FindingKind; severity: Severity; title: string; why: string;
  userId: string | null; user: string | null; count: number;
  examples: { id: string; at: string; action: string; target: string; detail: string | null }[];
}

export const KIND_LABEL: Record<FindingKind, string> = {
  off_hours: 'Work out of hours', undo_heavy: 'Many deletions and voids', create_undo: 'Made, then undone', self_approval: 'Approved their own document',
  privileged: 'Changes to access and controls', bulk_export: 'Exports', failed_signins: 'Failed sign-ins', many_addresses: 'Sign-ins from many addresses',
};

/** Target types whose change alters who may do what, or the controls themselves. */
const PRIVILEGED = new Set([
  'user', 'custom_role', 'role', 'approval_rule', 'transaction_lock', 'organization', 'api_key', 'webhook', 'sso', 'policy', 'policies',
  'sign_in_rule', 'integration', 'backup', 'workflow', 'period_close', 'admin_request',
]);
const PERSONAL = new Set(['contact', 'employee', 'personal_data', 'payroll', 'ca_employee']);
const UNDO = new Set(['delete', 'void']);

const PROVINCE_ZONE: Record<string, string> = {
  ON: 'America/Toronto', QC: 'America/Toronto', NB: 'America/Moncton', NS: 'America/Halifax', PE: 'America/Halifax', NL: 'America/St_Johns',
  MB: 'America/Winnipeg', SK: 'America/Regina', AB: 'America/Edmonton', BC: 'America/Vancouver', YT: 'America/Whitehorse', NT: 'America/Yellowknife', NU: 'America/Iqaluit',
};

/** The company's time zone: India's, or the Canadian province of its primary branch. */
export async function orgTimeZone(ex: Executor, orgId: number): Promise<string> {
  const o = await ex.selectFrom('organizations').select('country').where('id', '=', orgId).executeTakeFirst();
  if (o?.country !== 'CA') return 'Asia/Kolkata';
  const b = await ex.selectFrom('branches').select('state_code').where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirst();
  return PROVINCE_ZONE[b?.state_code ?? ''] ?? 'America/Toronto';
}

/** The local day, hour and weekday of a moment in a time zone. */
export function localTime(at: Date, timeZone: string): { day: string; hour: number; weekend: boolean } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(at).map((p) => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) % 24, weekend: parts.weekday === 'Sat' || parts.weekday === 'Sun' };
}

const example = (r: AuditRow) => ({
  id: String(r.id), at: r.at.toISOString(), action: r.action, target: [r.targetType, r.targetLabel ?? r.targetId].filter(Boolean).join(' '), detail: r.detail,
});
/** "1 act", "3 acts"; and the words whose plural is not an s on the end. */
const IRREGULAR: Record<string, string> = { 'deletion or void': 'deletions or voids', 'audit entry': 'audit entries' };
const plural = (n: number, w: string) => `${n} ${n === 1 ? w : IRREGULAR[w] ?? `${w}s`}`;

/** The rules, run over the rows of a period. Pure: the tests feed it rows. */
export function detect(rows: AuditRow[], timeZone: string): Finding[] {
  const out: Finding[] = [];
  const who = (r: AuditRow) => (r.userId === null ? 'system' : String(r.userId));
  const byUser = new Map<string, AuditRow[]>();
  for (const r of rows) byUser.set(who(r), [...(byUser.get(who(r)) ?? []), r]);
  const push = (kind: FindingKind, severity: Severity, list: AuditRow[], title: string, why: string, count = list.length) => {
    out.push({ kind, severity, title, why, userId: list[0]?.userId === null ? null : String(list[0]?.userId ?? ''), user: list[0]?.user ?? null, count, examples: list.slice(0, 5).map(example) });
  };

  for (const [uid, list] of byUser) {
    if (uid === 'system') continue;
    const work = list.filter((r) => r.action !== 'login' && r.action !== 'verify');
    const name = list[0].user ?? `User ${uid}`;

    // Out of hours: three or more acts at night or at the weekend.
    const late = work.filter((r) => { const t = localTime(r.at, timeZone); return t.weekend || t.hour >= 22 || t.hour < 6; });
    if (late.length >= 3) {
      const undone = late.filter((r) => UNDO.has(r.action)).length;
      push('off_hours', undone ? 'high' : 'medium', late, `${name}: ${plural(late.length, 'act')} at night or at the weekend`,
        `Work done outside 06:00–22:00 on weekdays${undone ? `, ${plural(undone, 'deletion or void')} among it` : ''}. Often a deadline; sometimes work done when no one is watching.`);
    }

    // Many deletions and voids: five or more in a day, or a third of what they did.
    const undos = work.filter((r) => UNDO.has(r.action));
    const perDay = new Map<string, AuditRow[]>();
    for (const r of undos) { const d = localTime(r.at, timeZone).day; perDay.set(d, [...(perDay.get(d) ?? []), r]); }
    const heavyDays = [...perDay.entries()].filter(([, l]) => l.length >= 5);
    if (heavyDays.length) {
      const l = heavyDays.flatMap(([, x]) => x);
      push('undo_heavy', 'high', l, `${name}: ${plural(l.length, 'deletion or void')} on ${plural(heavyDays.length, 'day')} with five or more`,
        `Deleting or voiding many documents in one day can hide sales or payments, or clear the way for different ones. Days: ${heavyDays.map(([d]) => d).join(', ')}.`);
    } else if (undos.length >= 5 && undos.length / Math.max(work.length, 1) >= 0.3) {
      push('undo_heavy', 'medium', undos, `${name}: ${Math.round((undos.length / work.length) * 100)}% of their work was deleting or voiding`,
        `${plural(undos.length, 'deletion or void')} out of ${plural(work.length, 'act')}.`);
    }

    // Made and undone by the same person within a day, three times or more.
    const made = new Map<string, AuditRow>();
    const pairs: AuditRow[] = [];
    for (const r of [...work].sort((a, b) => a.at.getTime() - b.at.getTime())) {
      if (!r.targetType || !r.targetId) continue;
      const key = `${r.targetType}|${r.targetId}`;
      if (r.action === 'create') made.set(key, r);
      else if (UNDO.has(r.action)) {
        const m = made.get(key);
        if (m && r.at.getTime() - m.at.getTime() <= 24 * 3600_000) pairs.push(r);
      }
    }
    if (pairs.length >= 3) {
      push('create_undo', 'medium', pairs, `${name}: ${plural(pairs.length, 'document')} made and then deleted or voided within a day`,
        'Corrections look like this; so does a document issued to a customer and then taken out of the books.');
    }

    // Approved their own document.
    const self = work.filter((r) => r.action === 'approve' && r.targetType && r.targetId
      && list.some((c) => c.action === 'create' && c.targetType === r.targetType && c.targetId === r.targetId));
    if (self.length) {
      push('self_approval', 'medium', self, `${name}: approved ${plural(self.length, 'document')} they made themselves`,
        'An approval is a second person\'s check. The approval rules stop this; an admin can still do it.');
    }

    // Changes to access and controls: always listed, for the record.
    const priv = work.filter((r) => r.targetType && PRIVILEGED.has(r.targetType) && ['create', 'update', 'delete', 'approve', 'reject'].includes(r.action));
    if (priv.length) {
      const lateOnes = priv.filter((r) => { const t = localTime(r.at, timeZone); return t.weekend || t.hour >= 22 || t.hour < 6; }).length;
      push('privileged', lateOnes ? 'medium' : 'low', priv, `${name}: ${plural(priv.length, 'change')} to users, roles, controls or settings`,
        `Who may do what, and the controls themselves.${lateOnes ? ` ${lateOnes} of them out of hours.` : ' Worth reading once.'}`);
    }

    // Exports: ten or more in a day, and any export of personal data.
    const exports = work.filter((r) => r.action === 'export' || /personal data exported/i.test(r.detail ?? ''));
    const exportDays = new Map<string, AuditRow[]>();
    for (const r of exports) { const d = localTime(r.at, timeZone).day; exportDays.set(d, [...(exportDays.get(d) ?? []), r]); }
    const bulk = [...exportDays.values()].filter((l) => l.length >= 10).flat();
    const personal = exports.filter((r) => (r.targetType && PERSONAL.has(r.targetType)) || /personal data/i.test(r.detail ?? ''));
    if (bulk.length) push('bulk_export', 'medium', bulk, `${name}: ${plural(bulk.length, 'export')} on days with ten or more`, 'Data taken out of the books in bulk.');
    if (personal.length) push('bulk_export', 'low', personal, `${name}: ${plural(personal.length, 'export')} of personal data`, 'Allowed for a request to see one\'s data; otherwise worth knowing about.');

    // Sign-ins.
    const failed = list.filter((r) => r.action === 'login' && /^failed sign-in/i.test(r.detail ?? ''));
    const failedDays = new Map<string, number>();
    for (const r of failed) { const d = localTime(r.at, timeZone).day; failedDays.set(d, (failedDays.get(d) ?? 0) + 1); }
    const worst = Math.max(0, ...failedDays.values());
    if (worst >= 3) {
      push('failed_signins', worst >= 5 ? 'high' : 'medium', failed, `${name}'s account: ${plural(failed.length, 'failed sign-in')}, up to ${worst} in a day`,
        'Someone guessing the password, or the person forgetting it. The account locks after repeated failures.');
    }
    const addresses = new Set(list.filter((r) => r.action === 'login' && r.ip && !/^failed/i.test(r.detail ?? '')).map((r) => r.ip));
    if (addresses.size > 3) {
      push('many_addresses', 'low', list.filter((r) => r.action === 'login' && r.ip).slice(0, 5), `${name}: signed in from ${addresses.size} addresses`,
        'Travel or a mobile connection; or a shared password.', addresses.size);
    }
  }
  const rank: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity] || b.count - a.count);
}

export async function auditRows(ex: Executor, orgId: number, from: string, to: string): Promise<AuditRow[]> {
  // The period's days, widened by a day each side: the company's time zone moves the edges.
  const start = new Date(`${from}T00:00:00Z`); start.setUTCDate(start.getUTCDate() - 1);
  const end = new Date(`${to}T00:00:00Z`); end.setUTCDate(end.getUTCDate() + 2);
  const rows = await ex.selectFrom('audit_log')
    .select(['id', 'created_at', 'action', 'target_type', 'target_id', 'target_label', 'actor_user_id', 'actor_name', 'detail', 'ip'])
    .where('org_id', '=', orgId).where('created_at', '>=', start).where('created_at', '<', end)
    .orderBy('created_at').limit(50_000).execute();
  return rows.map((r) => ({
    id: Number(r.id), at: new Date(r.created_at), action: r.action, targetType: r.target_type, targetId: r.target_id, targetLabel: r.target_label,
    userId: r.actor_user_id === null ? null : Number(r.actor_user_id), user: r.actor_name, detail: r.detail, ip: r.ip,
  }));
}

export async function reviewAuditTrail(ex: Executor, orgId: number, opts: { from: string; to: string }) {
  const timeZone = await orgTimeZone(ex, orgId);
  const rows = (await auditRows(ex, orgId, opts.from, opts.to)).filter((r) => { const d = localTime(r.at, timeZone).day; return d >= opts.from && d <= opts.to; });
  const findings = detect(rows, timeZone);
  const people = new Set(rows.filter((r) => r.userId !== null).map((r) => r.userId));
  return {
    from: opts.from, to: opts.to, timeZone, findings,
    summary: { rows: rows.length, people: people.size, high: findings.filter((f) => f.severity === 'high').length, medium: findings.filter((f) => f.severity === 'medium').length, low: findings.filter((f) => f.severity === 'low').length },
    ai: { mode: aiMode() === 'openai' ? 'openai' as const : 'rules' as const },
  };
}

/** The review written by the rules: what was found, most serious first. */
export function ruleReview(findings: Finding[], period: { from: string; to: string; rows: number }): string {
  if (!findings.length) return `No patterns stood out in ${plural(period.rows, 'audit entry')} from ${period.from} to ${period.to}.`;
  const high = findings.filter((f) => f.severity === 'high');
  const medium = findings.filter((f) => f.severity === 'medium');
  const lines = [
    `${plural(findings.length, 'finding')} in ${plural(period.rows, 'audit entry')} from ${period.from} to ${period.to}: ${high.length} to look at first, ${medium.length} worth a look, ${findings.length - high.length - medium.length} for the record.`,
  ];
  for (const f of [...high, ...medium].slice(0, 8)) lines.push(`• ${f.title}. ${f.why}`);
  if (high.length || medium.length) lines.push('Open each finding\'s entries in the audit trail, and ask the person about them before drawing a conclusion.');
  return lines.join('\n');
}

/**
 * The findings with every person's name replaced by "User 1", "User 2"…, and
 * nothing that names a document, a party or an address. Returns the text sent
 * and the way back from pseudonym to name.
 */
export function pseudonymize(findings: Finding[]): { text: string; names: Map<string, string> } {
  const alias = new Map<string, string>();
  const names = new Map<string, string>();
  const aliasOf = (f: Finding) => {
    const key = f.userId ?? 'none';
    if (!alias.has(key)) { const a = `User ${alias.size + 1}`; alias.set(key, a); if (f.user) names.set(a, f.user); }
    return alias.get(key)!;
  };
  const items = findings.map((f) => ({
    who: aliasOf(f), kind: KIND_LABEL[f.kind], severity: f.severity, count: f.count,
    // Only what was done and when: the action and the kind of record, never its name or details.
    examples: f.examples.map((e) => ({ at: e.at.slice(0, 16), action: e.action, record: e.target.split(' ')[0] })),
  }));
  return { text: JSON.stringify(items), names };
}

/** Put the names back in place of "User 1", "User 2"… in the model's answer. */
export function restoreNames(text: string, names: Map<string, string>): string {
  // Longest first, so "User 12" is not read as "User 1" and a 2.
  const keys = [...names.keys()].sort((a, b) => b.length - a.length);
  let out = text;
  for (const k of keys) out = out.replace(new RegExp(`\\b${k}\\b`, 'g'), names.get(k)!);
  return out;
}

/** The smallest charge for a review: five times the least a call costs. */
export const REVIEW_MIN_MC = 5 * MIN_CHARGE_MC;

/** The written review: by the AI model when one is set up and the assistant is on, else by the rules. */
export async function writtenReview(orgId: number, userId: number, opts: { from: string; to: string }) {
  const review = await reviewAuditTrail(db, orgId, opts);
  const period = { from: opts.from, to: opts.to, rows: review.summary.rows };
  const rules = () => ({ by: 'rules' as const, text: ruleReview(review.findings, period), note: aiMode() === 'openai' ? 'Written by the rules.' : 'Written by the rules: no AI model is set up on this server (OPENAI_API_KEY).' });
  if (aiMode() !== 'openai' || !review.findings.length) return rules();
  const settings = await aiSettingsFor(db, orgId);
  if (!settings.enabled) return { ...rules(), note: 'Written by the rules: the AI assistant is off for this company (Settings → AI).' };
  await transaction((trx) => prepareWallet(trx, orgId, new Date(), { isDemo: settings.isDemo }));
  if ((await walletView(db, orgId)).availableMc < REVIEW_MIN_MC) throw new ApiError(402, 'Not enough AI credits for a written review. Top up in Settings → Billing, or read the rules\' review.', 'out_of_credits');
  const provider = createProvider()!;
  const { text, names } = pseudonymize(review.findings);
  const result = await provider.chat({
    maxOutputTokens: 900,
    messages: [
      { role: 'system', content: 'You are an internal auditor reviewing a company\'s accounting audit trail. You are given findings from automated rules, with people named only as "User 1", "User 2" and so on. Write a short review in plain English (at most 200 words): what stands out, in order of risk, and what to check next for each. Use only the findings given; do not invent facts or accuse anyone, since each pattern can be innocent. Refer to people by their labels exactly as given.' },
      { role: 'user', content: `Period ${opts.from} to ${opts.to}, ${review.summary.rows} audit entries, ${review.summary.people} people. Findings: ${text}` },
    ],
  });
  const cost = costMicroUsd(result.usage, priceFor(provider.model).price);
  const mc = Math.max(REVIEW_MIN_MC, millicreditsFor(cost, creditCostUsd()));
  await transaction((trx) => spendCredits(trx, orgId, userId, mc, { provider: 'audit-review', model: provider.model, note: `Audit trail review ${opts.from} to ${opts.to}`, monthlyCapMc: settings.userMonthlyCapMc }));
  return { by: 'ai' as const, text: restoreNames(result.text.trim(), names), note: `Written by ${provider.model} from the findings, with names withheld from it.` };
}
