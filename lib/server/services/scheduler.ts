import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// The scheduler: what posts itself when its day comes.
//
//   post-dated journals    posted on their date (held-journals.ts)
//   recurring journals     run on their next date, if set to run on their own
//   recurring invoices     the same
//   recurring bills and expenses   the same (recurring_purchases)
//   contracts              expired or renewed past their end; the owner told
//                          once when the notice period begins (migration 162)
//   maintenance            whoever keeps the assets told once when a task
//                          falls due, or is about to
//   month end              deferred revenue recognized and leases brought up
//                          to date, for a company that switched it on
//                          (Settings → Controls); once a day per company
//
// Each item runs in its own transaction, as the person it stands in for would,
// so one locked period or missing account stops that item and nothing else.
// What stopped it is kept on the row for the screen to show, and it is tried
// again on the next sweep: unlocking the period is enough to let it through.
//
// A recurring profile more than one period behind is not caught up: the
// scheduler marks it and leaves it, for the same reason "Run now" posts one
// period at a time. Six back-dated invoices arriving at once help nobody.
// ─────────────────────────────────────────────────────────────────────────────

import { db, transaction, type Trx } from '../db';
import { logAudit } from '../audit';
import { indiaToday, releaseHeldJournal } from './held-journals';
import { advancePeriod, runRecurringInvoice, runRecurringJournal, runRecurringPurchase, type Frequency } from './recurring';
import { withOrgMoney } from '../money-context';
import { expireContracts, noticeContracts } from './contracts';
import { noticeMaintenance } from './asset-maintenance';
import { recognizeRevenue } from './revenue-recognition';
import { runLeases } from './leases';

const ACTOR = 'Scheduler';
const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500);

export interface SweepResult { posted: number; held: number; failed: number; behind: number }

/**
 * Run everything due today. `trx` and `orgId` confine the sweep to one
 * transaction and one organisation, which is how the tests drive it.
 */
export async function runScheduledPostings(opts: { now?: Date; trx?: Trx; orgId?: number } = {}): Promise<SweepResult> {
  const today = indiaToday(opts.now);
  const ex = opts.trx ?? db;
  const run = <T>(fn: (trx: Trx) => Promise<T>) => (opts.trx ? fn(opts.trx) : transaction(fn));
  const result: SweepResult = { posted: 0, held: 0, failed: 0, behind: 0 };
  const toEmail: { orgId: number; invoiceId: number }[] = [];

  let held = ex.selectFrom('held_journals').select(['id', 'org_id', 'memo'])
    .where('status', '=', 'held').where('kind', '=', 'post_dated').where('entry_date', '<=', today);
  if (opts.orgId) held = held.where('org_id', '=', opts.orgId);
  for (const h of await held.execute()) {
    try {
      const out = await run(async (trx) => {
        const r = await releaseHeldJournal(trx, h.org_id, null, h.id, today);
        await logAudit({
          trx, orgId: h.org_id, actorUserId: null, actorName: ACTOR, action: 'create',
          targetType: r.posted ? 'journal_entry' : 'held_journal', targetId: r.posted ? r.entry.id : h.id,
          detail: r.posted ? `Post-dated entry posted on its date: ${h.memo}` : `Post-dated entry due today sent for ${r.approverRole} approval: ${h.memo}`,
        });
        return r;
      });
      if (out.posted) result.posted++; else result.held++;
    } catch (err) {
      result.failed++;
      await ex.updateTable('held_journals').set({ last_error: message(err) }).where('id', '=', h.id).execute();
    }
  }

  for (const table of ['recurring_journals', 'recurring_invoices', 'recurring_purchases'] as const) {
    let due = ex.selectFrom(table).select(['id', 'org_id', 'next_run', 'end_date', 'frequency', 'last_error'])
      .where('is_active', '=', 1).where('auto_run', '=', 1).where('next_run', '<=', today);
    if (opts.orgId) due = due.where('org_id', '=', opts.orgId);
    for (const p of await due.execute()) {
      const next = String(p.next_run).slice(0, 10);
      if (p.end_date && next > String(p.end_date).slice(0, 10)) continue;
      // A recurring invoice may repeat every N periods (migration 123): "behind" is more than one of its runs.
      const every = table === 'recurring_invoices'
        ? Number((await ex.selectFrom('recurring_invoices').select('repeat_every').where('id', '=', p.id).executeTakeFirst())?.repeat_every ?? 1)
        : 1;
      if (advancePeriod(next, p.frequency as Frequency, every) <= today) {
        result.behind++;
        const note = `Missed the run due ${next}, and more since. Run the missed periods by hand; the scheduler carries on from the current one.`;
        if (p.last_error !== note) await ex.updateTable(table).set({ last_error: note }).where('id', '=', p.id).execute();
        continue;
      }
      try {
        // In the company's own currency and fiscal year, as a request would be (money-context.ts).
        await withOrgMoney(p.org_id, () => run(async (trx) => {
          if (table === 'recurring_journals') {
            const r = await runRecurringJournal(trx, p.org_id, null, p.id);
            await logAudit({
              trx, orgId: p.org_id, actorUserId: null, actorName: ACTOR, action: 'create',
              targetType: 'recurring_journal', targetId: p.id, targetLabel: r.name,
              detail: `Posted JE #${r.entry.entryNo} for ${(r.amountPaise / 100).toFixed(2)} on ${r.runDate}`,
            });
          } else if (table === 'recurring_purchases') {
            const r = await runRecurringPurchase(trx, p.org_id, null, p.id);
            await logAudit({
              trx, orgId: p.org_id, actorUserId: null, actorName: ACTOR, action: 'create',
              targetType: 'recurring_purchase', targetId: p.id, targetLabel: r.name,
              detail: `${r.made.kind === 'bill' ? 'Raised bill' : 'Recorded expense'} ${r.made.number} for ${(r.made.totalPaise / 100).toFixed(2)}`,
            });
          } else {
            const r = await runRecurringInvoice(trx, p.org_id, null, p.id);
            if (r.autoSent) toEmail.push({ orgId: p.org_id, invoiceId: r.invoice.id });
            await logAudit({
              trx, orgId: p.org_id, actorUserId: null, actorName: ACTOR, action: 'create',
              targetType: 'recurring_invoice', targetId: p.id, targetLabel: r.name,
              detail: `Generated invoice ${r.invoice.number} for ${(r.invoice.totalPaise / 100).toFixed(2)}`,
            });
          }
        }));
        result.posted++;
      } catch (err) {
        result.failed++;
        await ex.updateTable(table).set({ last_error: message(err) }).where('id', '=', p.id).execute();
      }
    }
  }
  // Contracts past their end date renew when they say so, otherwise expire (services/contracts.ts).
  let ended = ex.selectFrom('contracts').select('org_id').distinct().where('status', '=', 'active').where('end_date', 'is not', null).where('end_date', '<', today);
  if (opts.orgId) ended = ended.where('org_id', '=', opts.orgId);
  for (const c of await ended.execute()) {
    try { await run((trx) => expireContracts(trx, c.org_id, today)); } catch (err) { console.error('[scheduler] contracts', c.org_id, message(err)); }
  }
  // Contracts entering their notice period, and maintenance tasks falling due,
  // are notified once (migration 162); and a company's month-end work runs, once a day.
  await runDailyWork(ex, today, opts);
  // Invoices set to send themselves go by email once they are committed (mail/documents.ts).
  if (!opts.trx && toEmail.length) {
    const { mailStatus } = await import('../mail/mailer');
    if (mailStatus().configured) {
      const { emailInvoice } = await import('../mail/documents');
      for (const t of toEmail) await emailInvoice(t.orgId, null, t.invoiceId).catch((err) => console.error('[scheduler] auto-send email', t.invoiceId, message(err)));
    }
  }
  return result;
}

export interface DailyWork { notices: number; revenue: number; leases: number; failed: number }

// The driver hands a JSON column back already parsed; a driver that does not sends the text.
const settingValue = (v: unknown): unknown => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return v; } };

/**
 * The once-a-day sweep: the notices under the bell and the month-end work
 * each company asked for. The day it last ran is kept per company (settings
 * scope 'scheduler'), so a tick every fifteen seconds does the work once.
 * Confined to one company and one transaction when the tests drive it, and
 * then not skipped by the marker when `again` is set.
 */
export async function runDailyWork(ex: Trx | typeof db, today: string, opts: { trx?: Trx; orgId?: number; again?: boolean } = {}): Promise<DailyWork> {
  const out: DailyWork = { notices: 0, revenue: 0, leases: 0, failed: 0 };
  const run = <T>(fn: (trx: Trx) => Promise<T>) => (opts.trx ? fn(opts.trx) : transaction(fn));
  // Which companies have anything to do: an active contract with an end, an active maintenance plan, or month-end work switched on.
  const orgIds = new Set<number>();
  const from = async (q: Promise<{ org_id: number }[]>) => { for (const r of await q) orgIds.add(Number(r.org_id)); };
  const scoped = <Q extends { where: (c: 'org_id', o: '=', v: number) => Q }>(q: Q) => (opts.orgId ? q.where('org_id', '=', opts.orgId) : q);
  await from(scoped(ex.selectFrom('contracts').select('org_id').distinct().where('status', '=', 'active').where('end_date', 'is not', null)).execute());
  await from(scoped(ex.selectFrom('asset_maintenance_plans').select('org_id').distinct().where('is_active', '=', 1)).execute());
  const monthEnd = await scoped(ex.selectFrom('settings').select(['org_id', 'value']).where('scope', '=', 'policy').where('setting_key', '=', 'monthEnd')).execute();
  const wants = new Map<number, { recognizeRevenue?: boolean; runLeases?: boolean }>();
  for (const m of monthEnd) {
    const v = settingValue(m.value) as { recognizeRevenue?: boolean; runLeases?: boolean } | null;
    if (v && typeof v === 'object' && (v.recognizeRevenue || v.runLeases)) { wants.set(Number(m.org_id), v); orgIds.add(Number(m.org_id)); }
  }
  for (const orgId of orgIds) {
    const ran = await ex.selectFrom('settings').select('value').where('org_id', '=', orgId).where('scope', '=', 'scheduler').where('setting_key', '=', 'dailyRanOn').executeTakeFirst();
    if (!opts.again && ran && settingValue(ran.value) === today) continue;
    try {
      await withOrgMoney(orgId, () => run(async (trx) => {
        out.notices += await noticeContracts(trx, orgId, today);
        out.notices += await noticeMaintenance(trx, orgId, today);
        const w = wants.get(orgId);
        if (w?.recognizeRevenue) {
          const r = await recognizeRevenue(trx, orgId, null, today);
          if (r.entries) {
            out.revenue += r.entries;
            await logAudit({ trx, orgId, actorUserId: null, actorName: ACTOR, action: 'create', targetType: 'revenue_schedule', targetId: orgId, targetLabel: 'Revenue recognition',
              detail: `Revenue recognized up to ${today} at month end: ${r.entries} month(s), ${(r.amountPaise / 100).toFixed(2)}` });
          }
        }
        if (w?.runLeases) {
          const r = await runLeases(trx, orgId, null, today);
          if (r.bills.length || r.entries) {
            out.leases += r.bills.length + r.entries;
            await logAudit({ trx, orgId, actorUserId: null, actorName: ACTOR, action: 'create', targetType: 'lease', targetId: orgId, targetLabel: 'Leases',
              detail: `Leases brought up to ${today} at month end: ${r.bills.length} bill(s), ${r.entries} entr${r.entries === 1 ? 'y' : 'ies'}` });
          }
        }
        await trx.insertInto('settings').values({ org_id: orgId, scope: 'scheduler', setting_key: 'dailyRanOn', value: JSON.stringify(today), updated_by_user_id: null })
          .onDuplicateKeyUpdate({ value: JSON.stringify(today) }).execute();
      }));
    } catch (err) {
      out.failed++;
      console.error('[scheduler] daily work', orgId, message(err));
    }
  }
  return out;
}
