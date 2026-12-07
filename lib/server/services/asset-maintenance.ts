import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Asset maintenance schedules (migration 146). A plan on a fixed asset says
// how often a task is due: every so many days or months, or every so many
// kilometres or hours of use. Logging a service moves the plan's next due
// date (or reading) on; a meter reading tells how close a usage plan is.
// What a service cost is recorded with the bill or expense it came on, for
// the asset's running-cost history; nothing is posted here, the bill or
// expense already did that.
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor, Trx } from '../db';
import type { Paise } from '../../types';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { badRequest, notFound } from '../http';
import { addDays, addMonths } from '../../leases/schedule';
import { notify, usersWhoCan } from './notifications';

const p = toPaiseFromSql;
const ymd = (v: unknown) => (v === null || v === undefined ? null : (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10));
export type IntervalUnit = 'days' | 'months' | 'km' | 'hours';

export interface PlanInput {
  assetId: number;
  task: string;
  intervalValue: number;
  intervalUnit: IntervalUnit;
  /** Where the plan starts from: the last service, or the asset's start. */
  lastDoneOn?: string | null;
  lastReading?: number | null;
  vendorId?: number | null;
  estimatedCostPaise?: Paise | null;
  notes?: string | null;
  isActive?: boolean;
}

/** The next due date or reading from the last service. */
function nextFrom(unit: IntervalUnit, every: number, lastDoneOn: string | null, lastReading: number | null) {
  if (unit === 'days') return { on: lastDoneOn ? addDays(lastDoneOn, every) : null, reading: null };
  if (unit === 'months') return { on: lastDoneOn ? addMonths(lastDoneOn, every) : null, reading: null };
  return { on: null, reading: lastReading == null ? every : lastReading + every };
}

async function assetOf(ex: Executor, orgId: number, id: number) {
  const a = await ex.selectFrom('fixed_assets').select(['id', 'tag_no', 'name', 'status', 'acquired_on']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!a) throw notFound('That asset does not exist.');
  return a;
}

export async function savePlan(trx: Trx, orgId: number, input: PlanInput, id?: number): Promise<number> {
  if (!input.task?.trim()) throw badRequest('Say what the task is: an oil change, a calibration, an inspection.');
  if (!Number.isFinite(input.intervalValue) || input.intervalValue <= 0) throw badRequest('Give the interval, above nil.');
  if (!['days', 'months', 'km', 'hours'].includes(input.intervalUnit)) throw badRequest('The interval is in days, months, km or hours.');
  const a = await assetOf(trx, orgId, input.assetId);
  if (a.status === 'disposed') throw badRequest(`${a.name} has been disposed of.`);
  const lastDoneOn = input.lastDoneOn ?? (input.intervalUnit === 'days' || input.intervalUnit === 'months' ? ymd(a.acquired_on) : null);
  const next = nextFrom(input.intervalUnit, input.intervalValue, lastDoneOn, input.lastReading ?? null);
  const values = {
    asset_id: input.assetId, task: input.task.trim(), interval_value: Math.round(input.intervalValue), interval_unit: input.intervalUnit,
    last_done_on: lastDoneOn, last_reading: input.lastReading == null ? null : String(input.lastReading),
    next_due_on: next.on, next_due_reading: next.reading == null ? null : String(next.reading),
    vendor_id: input.vendorId ?? null, estimated_cost: input.estimatedCostPaise == null ? null : toSqlFromPaise(input.estimatedCostPaise),
    is_active: input.isActive === false ? 0 : 1, notes: input.notes?.trim() || null,
  };
  if (id) {
    const r = await trx.updateTable('asset_maintenance_plans').set(values).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
    if (!Number(r.numUpdatedRows) && !(await trx.selectFrom('asset_maintenance_plans').select('id').where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst())) throw notFound('That plan does not exist.');
    return id;
  }
  return Number((await trx.insertInto('asset_maintenance_plans').values({ ...values, org_id: orgId }).executeTakeFirstOrThrow()).insertId);
}

export async function deletePlan(trx: Trx, orgId: number, id: number): Promise<void> {
  await trx.deleteFrom('asset_maintenance_plans').where('id', '=', id).where('org_id', '=', orgId).execute();
}

export interface ServiceInput {
  assetId: number;
  planId?: number | null;
  doneOn: string;
  description: string;
  reading?: number | null;
  costPaise?: Paise;
  vendorId?: number | null;
  billId?: number | null;
  expenseId?: number | null;
}

/** Record a service done; a plan's next due moves on from it. */
export async function logService(trx: Trx, orgId: number, userId: number | null, input: ServiceInput): Promise<number> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.doneOn)) throw badRequest('Give the date the work was done.');
  if (!input.description?.trim()) throw badRequest('Say what was done.');
  if ((input.costPaise ?? 0) < 0) throw badRequest('The cost cannot be negative.');
  await assetOf(trx, orgId, input.assetId);
  if (input.billId && !(await trx.selectFrom('bills').select('id').where('id', '=', input.billId).where('org_id', '=', orgId).executeTakeFirst())) throw notFound('That bill does not exist.');
  if (input.expenseId && !(await trx.selectFrom('expenses').select('id').where('id', '=', input.expenseId).where('org_id', '=', orgId).executeTakeFirst())) throw notFound('That expense does not exist.');
  // The plan it is logged against, checked before anything is written.
  const plan = input.planId
    ? await trx.selectFrom('asset_maintenance_plans').selectAll().where('id', '=', input.planId).where('org_id', '=', orgId).where('asset_id', '=', input.assetId).executeTakeFirst()
    : null;
  if (input.planId && !plan) throw notFound('That plan is not on this asset.');
  if (plan && (plan.interval_unit === 'km' || plan.interval_unit === 'hours') && input.reading == null) {
    throw badRequest(`${plan.task} is due by ${plan.interval_unit}: give the meter reading at the service.`);
  }
  const id = Number((await trx.insertInto('asset_maintenance_logs').values({
    org_id: orgId, asset_id: input.assetId, plan_id: input.planId ?? null, done_on: input.doneOn, description: input.description.trim().slice(0, 300),
    reading: input.reading == null ? null : String(input.reading), cost: toSqlFromPaise(input.costPaise ?? 0), vendor_id: input.vendorId ?? null,
    bill_id: input.billId ?? null, expense_id: input.expenseId ?? null, created_by_user_id: userId,
  }).executeTakeFirstOrThrow()).insertId);
  if (input.reading != null) await recordReading(trx, orgId, userId, input.assetId, input.doneOn, input.reading);
  if (plan) {
    const next = nextFrom(plan.interval_unit, plan.interval_value, input.doneOn, input.reading ?? null);
    await trx.updateTable('asset_maintenance_plans').set({
      last_done_on: input.doneOn, last_reading: input.reading == null ? plan.last_reading : String(input.reading),
      next_due_on: next.on, next_due_reading: next.reading == null ? null : String(next.reading),
    }).where('id', '=', plan.id).execute();
  }
  return id;
}

export async function recordReading(trx: Trx, orgId: number, userId: number | null, assetId: number, readOn: string, reading: number): Promise<void> {
  if (!(reading >= 0)) throw badRequest('A meter reading is nil or more.');
  const plans = await trx.selectFrom('asset_maintenance_plans').select('interval_unit').where('asset_id', '=', assetId).where('org_id', '=', orgId)
    .where('interval_unit', 'in', ['km', 'hours']).executeTakeFirst();
  const unit = (plans?.interval_unit as 'km' | 'hours' | undefined) ?? 'km';
  const last = await trx.selectFrom('asset_meter_readings').select(['reading', 'read_on']).where('asset_id', '=', assetId).orderBy('read_on', 'desc').orderBy('id', 'desc').executeTakeFirst();
  if (last && String(ymd(last.read_on)) <= readOn && Number(last.reading) > reading) {
    throw badRequest(`The meter read ${Number(last.reading)} on ${ymd(last.read_on)}; a later reading cannot be lower.`);
  }
  await trx.insertInto('asset_meter_readings').values({ org_id: orgId, asset_id: assetId, read_on: readOn, reading: String(reading), unit, created_by_user_id: userId }).execute();
}

/**
 * Every plan with where it stands on a date: due (the date is past, or the
 * last reading has reached the due reading), due soon (within `soonDays`, or
 * within a tenth of the interval of use), or not yet.
 */
export async function maintenanceSchedule(ex: Executor, orgId: number, asOf: string, soonDays = 30) {
  const plans = await ex.selectFrom('asset_maintenance_plans as m').innerJoin('fixed_assets as a', 'a.id', 'm.asset_id').leftJoin('contacts as v', 'v.id', 'm.vendor_id')
    .select(['m.id', 'm.asset_id', 'a.tag_no', 'a.name', 'a.status', 'm.task', 'm.interval_value', 'm.interval_unit', 'm.last_done_on', 'm.last_reading',
      'm.next_due_on', 'm.next_due_reading', 'm.estimated_cost', 'm.is_active', 'm.notes', 'v.display_name as vendor', 'm.vendor_id', 'm.due_notified_for'])
    .where('m.org_id', '=', orgId).where('a.status', '<>', 'disposed').orderBy('m.next_due_on').execute();
  const readings = plans.length
    ? await ex.selectFrom('asset_meter_readings').select(['asset_id', 'reading', 'read_on']).where('org_id', '=', orgId)
      .where('asset_id', 'in', [...new Set(plans.map((x) => x.asset_id))]).where('read_on', '<=', asOf).orderBy('read_on', 'desc').orderBy('id', 'desc').execute()
    : [];
  const latest = new Map<number, number>();
  for (const r of readings) if (!latest.has(r.asset_id)) latest.set(r.asset_id, Number(r.reading));
  const soonBy = addDays(asOf, soonDays);
  return plans.map((m) => {
    const usage = m.interval_unit === 'km' || m.interval_unit === 'hours';
    const reading = latest.get(m.asset_id) ?? null;
    const dueOn = ymd(m.next_due_on);
    const dueReading = m.next_due_reading == null ? null : Number(m.next_due_reading);
    let state: 'due' | 'soon' | 'ok' | 'unknown' = 'ok';
    let left: number | null = null;
    if (!m.is_active) state = 'ok';
    else if (usage) {
      if (reading == null || dueReading == null) state = 'unknown';
      else {
        left = dueReading - reading;
        state = left <= 0 ? 'due' : left <= m.interval_value / 10 ? 'soon' : 'ok';
      }
    } else if (dueOn) {
      left = Math.round((Date.parse(`${dueOn}T00:00:00Z`) - Date.parse(`${asOf}T00:00:00Z`)) / 86_400_000);
      state = dueOn <= asOf ? 'due' : dueOn <= soonBy ? 'soon' : 'ok';
    } else state = 'unknown';
    return {
      id: String(m.id), assetId: String(m.asset_id), tagNo: m.tag_no, asset: m.name, task: m.task, every: m.interval_value, unit: m.interval_unit,
      lastDoneOn: ymd(m.last_done_on), lastReading: m.last_reading == null ? null : Number(m.last_reading), nextDueOn: dueOn, nextDueReading: dueReading,
      currentReading: reading, left, state, isActive: !!m.is_active, estimatedCostPaise: m.estimated_cost == null ? null : p(m.estimated_cost),
      vendor: m.vendor, vendorId: m.vendor_id ? String(m.vendor_id) : null, notes: m.notes,
      /** The due state already notified (migration 162), so a sweep does not say it twice. */
      notifiedFor: m.due_notified_for,
    };
  });
}

/**
 * Tasks due or due soon are put under the bell of whoever keeps the assets
 * (migration 162), once for each due date or reading: a service done moves
 * the plan on, and the next due is notified afresh. Returns how many tasks were notified.
 */
export async function noticeMaintenance(trx: Trx, orgId: number, today: string): Promise<number> {
  const plans = await maintenanceSchedule(trx, orgId, today);
  let sent = 0;
  let who: number[] | null = null;
  for (const m of plans) {
    if (!m.isActive || (m.state !== 'due' && m.state !== 'soon')) continue;
    const key = `${m.state}:${m.nextDueOn ?? m.nextDueReading ?? ''}`.slice(0, 20);
    if (m.notifiedFor === key) continue;
    who ??= await usersWhoCan(trx, orgId, 'accountant', 'create');
    const when = m.nextDueOn ? `due ${m.nextDueOn}` : `due at ${m.nextDueReading} ${m.unit}${m.currentReading != null ? ` (now ${m.currentReading})` : ''}`;
    await notify(trx, orgId, who, {
      kind: 'maintenance_due', title: `${m.asset}: ${m.task} ${m.state === 'due' ? 'is due' : 'is due soon'}`,
      body: `${m.tagNo} · ${when}${m.vendor ? ` · ${m.vendor}` : ''}`, href: '/accountant/asset-maintenance',
    });
    sent++;
    await trx.updateTable('asset_maintenance_plans').set({ due_notified_on: today, due_notified_for: key }).where('id', '=', Number(m.id)).execute();
  }
  return sent;
}

/** An asset's services, newest first, and what they cost in all. */
export async function maintenanceHistory(ex: Executor, orgId: number, assetId: number) {
  const rows = await ex.selectFrom('asset_maintenance_logs as l').leftJoin('contacts as v', 'v.id', 'l.vendor_id').leftJoin('asset_maintenance_plans as m', 'm.id', 'l.plan_id')
    .leftJoin('bills as b', 'b.id', 'l.bill_id').leftJoin('expenses as e', 'e.id', 'l.expense_id')
    .select(['l.id', 'l.done_on', 'l.description', 'l.reading', 'l.cost', 'v.display_name as vendor', 'm.task', 'l.bill_id', 'b.internal_no', 'l.expense_id', 'e.number as expense_no'])
    .where('l.org_id', '=', orgId).where('l.asset_id', '=', assetId).orderBy('l.done_on', 'desc').orderBy('l.id', 'desc').execute();
  const readings = await ex.selectFrom('asset_meter_readings').select(['read_on', 'reading', 'unit']).where('org_id', '=', orgId).where('asset_id', '=', assetId).orderBy('read_on', 'desc').limit(12).execute();
  return {
    services: rows.map((r) => ({
      id: String(r.id), doneOn: ymd(r.done_on)!, description: r.description, reading: r.reading == null ? null : Number(r.reading), costPaise: p(r.cost),
      vendor: r.vendor, task: r.task, bill: r.bill_id ? { id: String(r.bill_id), number: r.internal_no } : null, expense: r.expense_id ? { id: String(r.expense_id), number: r.expense_no } : null,
    })),
    totalCostPaise: rows.reduce((t, r) => t + p(r.cost), 0),
    readings: readings.map((r) => ({ readOn: ymd(r.read_on)!, reading: Number(r.reading), unit: r.unit })),
  };
}
