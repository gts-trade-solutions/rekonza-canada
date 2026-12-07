import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// CRM (migration 146). Deals move through their stages to won or lost; a won
// deal becomes a quote to its customer, with the deal's amount as a line, and
// from there an order and an invoice as any quote does. A contact or deal
// kept in another CRM carries that CRM's name and its own id for the record
// (crm_source, crm_ref), so a sync from it — through the API, with an API
// key — updates the same record each time rather than making another.
// ─────────────────────────────────────────────────────────────────────────────

import type { Executor, Trx } from '../db';
import type { Paise } from '../../types';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { badRequest, conflict, notFound } from '../http';
import { createEstimate } from './sales-documents';
import { createInvoice } from './sales';
import { homeCurrency } from './tax-profile';
import { sealContactRow, sealsContacts } from '../crypto/contact-fields';
import { addDays } from '../../leases/schedule';

const p = toPaiseFromSql;
const ymd = (v: unknown) => (v === null || v === undefined ? null : (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10));

export type DealStage = 'lead' | 'qualified' | 'proposal' | 'negotiation' | 'approved' | 'won' | 'lost';
export const DEAL_STAGES: { value: DealStage; label: string; probability: number }[] = [
  { value: 'lead', label: 'Lead', probability: 10 },
  { value: 'qualified', label: 'Qualified', probability: 25 },
  { value: 'proposal', label: 'Proposal sent', probability: 50 },
  { value: 'negotiation', label: 'Negotiation', probability: 75 },
  // The customer has said yes and the paperwork is on its way (migration 163).
  { value: 'approved', label: 'Approved', probability: 90 },
  { value: 'won', label: 'Won', probability: 100 },
  { value: 'lost', label: 'Lost', probability: 0 },
];

export interface DealInput {
  title: string;
  contactId?: number | null;
  amountPaise?: Paise;
  stage?: DealStage;
  probabilityPct?: number | null;
  expectedClose?: string | null;
  ownerUserId?: number | null;
  source?: string | null;
  externalRef?: string | null;
  notes?: string | null;
}

export async function saveDeal(trx: Trx, orgId: number, userId: number | null, input: DealInput, id?: number): Promise<number> {
  if (!input.title?.trim()) throw badRequest('Give the deal a title.');
  if ((input.amountPaise ?? 0) < 0) throw badRequest('The amount cannot be negative.');
  const stage = input.stage ?? 'lead';
  if (!DEAL_STAGES.some((s) => s.value === stage)) throw badRequest('Choose a stage.');
  if (input.contactId && !(await trx.selectFrom('contacts').select('id').where('id', '=', input.contactId).where('org_id', '=', orgId).executeTakeFirst())) throw notFound('That contact does not exist.');
  const probability = input.probabilityPct ?? DEAL_STAGES.find((s) => s.value === stage)!.probability;
  if (probability < 0 || probability > 100) throw badRequest('The probability is 0 to 100.');
  const values = {
    title: input.title.trim(), contact_id: input.contactId ?? null, amount: toSqlFromPaise(input.amountPaise ?? 0), stage, probability_pct: Math.round(probability),
    expected_close: input.expectedClose ?? null, owner_user_id: input.ownerUserId ?? null, source: input.source?.trim() || null, external_ref: input.externalRef?.trim() || null,
    notes: input.notes?.trim() || null,
  };
  if (id) {
    const d = await trx.selectFrom('crm_deals').select(['id', 'stage']).where('id', '=', id).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
    if (!d) throw notFound('That deal does not exist.');
    if (d.stage === 'won' && stage !== 'won') throw conflict('A won deal stays won; its quote carries on from here.');
    await trx.updateTable('crm_deals').set(values).where('id', '=', id).execute();
    return id;
  }
  return Number((await trx.insertInto('crm_deals').values({ ...values, org_id: orgId, created_by_user_id: userId }).executeTakeFirstOrThrow()).insertId);
}

export async function moveDeal(trx: Trx, orgId: number, id: number, stage: DealStage, lostReason?: string | null): Promise<void> {
  const d = await trx.selectFrom('crm_deals').select(['id', 'stage']).where('id', '=', id).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
  if (!d) throw notFound('That deal does not exist.');
  if (d.stage === 'won') throw conflict('A won deal stays won.');
  if (stage === 'won') throw badRequest('Win a deal with "win": it makes the quote.');
  if (stage === 'lost' && !lostReason?.trim()) throw badRequest('Say why the deal was lost.');
  await trx.updateTable('crm_deals').set({
    stage, probability_pct: DEAL_STAGES.find((s) => s.value === stage)!.probability,
    closed_on: stage === 'lost' ? new Date().toISOString().slice(0, 10) : null, lost_reason: stage === 'lost' ? lostReason!.trim().slice(0, 300) : null,
  }).where('id', '=', id).execute();
}

export type WinAs = 'quote' | 'invoice';

/**
 * Win a deal: a quote to its customer for the deal's amount, valid thirty
 * days — or, when the work is done and there is nothing left to quote, a
 * draft invoice due in thirty days (migration 163). The deal keeps whichever
 * it made.
 */
export async function winDeal(trx: Trx, orgId: number, userId: number | null, id: number, branchId: number, on?: string, make: WinAs = 'quote'): Promise<{ made: WinAs; estimateId: number | null; invoiceId: number | null; number: string }> {
  const d = await trx.selectFrom('crm_deals').selectAll().where('id', '=', id).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
  if (!d) throw notFound('That deal does not exist.');
  if (d.stage === 'won') throw conflict('That deal is already won.');
  if (!d.contact_id) throw badRequest('Put the deal on a customer first: the quote goes to them.');
  const c = await trx.selectFrom('contacts').select(['kind', 'display_name']).where('id', '=', d.contact_id).executeTakeFirstOrThrow();
  if (c.kind === 'vendor') throw badRequest(`${c.display_name} is a vendor; a deal is won with a customer.`);
  if (p(d.amount) <= 0) throw badRequest('Give the deal an amount: the quote is for it.');
  const date = on ?? new Date().toISOString().slice(0, 10);
  if (make === 'invoice') {
    const inv = await createInvoice(trx, orgId, userId, {
      branchId, customerId: d.contact_id, date, dueDate: addDays(date, 30), status: 'draft',
      lines: [{ description: d.title, qty: 1, ratePaise: p(d.amount) }],
      notes: d.notes ?? null,
    });
    await trx.updateTable('crm_deals').set({ stage: 'won', probability_pct: 100, closed_on: date, invoice_id: inv.id, lost_reason: null }).where('id', '=', id).execute();
    return { made: 'invoice', estimateId: null, invoiceId: inv.id, number: inv.number };
  }
  const est = await createEstimate(trx, orgId, userId, {
    branchId, customerId: d.contact_id, date, expiryDate: addDays(date, 30), status: 'draft',
    lines: [{ description: d.title, qty: 1, ratePaise: p(d.amount) }],
    notes: d.notes ?? null,
  });
  await trx.updateTable('crm_deals').set({ stage: 'won', probability_pct: 100, closed_on: date, estimate_id: est.id, lost_reason: null }).where('id', '=', id).execute();
  return { made: 'quote', estimateId: est.id, invoiceId: null, number: est.number };
}

export async function deleteDeal(trx: Trx, orgId: number, id: number): Promise<void> {
  const d = await trx.selectFrom('crm_deals').select('stage').where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!d) throw notFound('That deal does not exist.');
  if (d.stage === 'won') throw conflict('A won deal is kept: its quote or invoice came from it.');
  await trx.deleteFrom('crm_deals').where('id', '=', id).execute();
}

export async function pipeline(ex: Executor, orgId: number, asOf: string) {
  const rows = await ex.selectFrom('crm_deals as d').leftJoin('contacts as c', 'c.id', 'd.contact_id').leftJoin('users as u', 'u.id', 'd.owner_user_id').leftJoin('estimates as e', 'e.id', 'd.estimate_id')
    .leftJoin('invoices as i', 'i.id', 'd.invoice_id')
    .select(['d.id', 'd.title', 'd.contact_id', 'c.display_name as contact', 'd.amount', 'd.stage', 'd.probability_pct', 'd.expected_close', 'u.name as owner', 'd.owner_user_id', 'd.source', 'd.external_ref',
      'd.estimate_id', 'e.number as estimate_no', 'e.status as estimate_status', 'd.invoice_id', 'i.number as invoice_no', 'i.status as invoice_status', 'd.closed_on', 'd.lost_reason', 'd.notes', 'd.updated_at'])
    .where('d.org_id', '=', orgId).orderBy('d.updated_at', 'desc').execute();
  const deals = rows.map((d) => ({
    id: String(d.id), title: d.title, contactId: d.contact_id ? String(d.contact_id) : null, contact: d.contact, amountPaise: p(d.amount), stage: d.stage as DealStage,
    probabilityPct: d.probability_pct, weightedPaise: Math.round((p(d.amount) * d.probability_pct) / 100), expectedClose: ymd(d.expected_close), owner: d.owner,
    ownerUserId: d.owner_user_id ? String(d.owner_user_id) : null, source: d.source, externalRef: d.external_ref,
    estimate: d.estimate_id ? { id: String(d.estimate_id), number: d.estimate_no, status: d.estimate_status } : null,
    invoice: d.invoice_id ? { id: String(d.invoice_id), number: d.invoice_no, status: d.invoice_status } : null,
    closedOn: ymd(d.closed_on), lostReason: d.lost_reason, notes: d.notes,
    overdue: d.stage !== 'won' && d.stage !== 'lost' && !!d.expected_close && String(ymd(d.expected_close)) < asOf,
  }));
  const open = deals.filter((d) => d.stage !== 'won' && d.stage !== 'lost');
  const year = asOf.slice(0, 4);
  const wonThisYear = deals.filter((d) => d.stage === 'won' && (d.closedOn ?? '').startsWith(year));
  const lostThisYear = deals.filter((d) => d.stage === 'lost' && (d.closedOn ?? '').startsWith(year));
  return {
    asOf, deals,
    stages: DEAL_STAGES.map((s) => ({ ...s, count: deals.filter((d) => d.stage === s.value).length, amountPaise: deals.filter((d) => d.stage === s.value).reduce((t, d) => t + d.amountPaise, 0) })),
    summary: {
      open: open.length, openPaise: open.reduce((t, d) => t + d.amountPaise, 0), weightedPaise: open.reduce((t, d) => t + d.weightedPaise, 0),
      wonThisYear: wonThisYear.length, wonPaise: wonThisYear.reduce((t, d) => t + d.amountPaise, 0), lostThisYear: lostThisYear.length,
      winRate: wonThisYear.length + lostThisYear.length ? Math.round((100 * wonThisYear.length) / (wonThisYear.length + lostThisYear.length)) : null,
    },
  };
}

// ── Sync from another CRM ────────────────────────────────────────────────────

export interface SyncContact {
  ref: string;
  name: string;
  kind?: 'customer' | 'vendor' | 'both';
  email?: string | null;
  phone?: string | null;
  /** The province or state code, as the company keeps it (ON, or 33). */
  stateCode?: string | null;
  address?: string | null;
  city?: string | null;
  postalCode?: string | null;
}

export interface SyncDeal {
  ref: string;
  title: string;
  /** The contact's ref in the same CRM. */
  contactRef?: string | null;
  amountPaise?: Paise;
  stage?: DealStage;
  probabilityPct?: number | null;
  expectedClose?: string | null;
  notes?: string | null;
}

/**
 * Bring contacts and deals in from another CRM, by its name and their ids
 * there: a record seen before is updated, a new one made. A deal already won
 * here is left as it is.
 */
export async function syncFromCrm(trx: Trx, orgId: number, userId: number | null, source: string, contacts: SyncContact[], deals: SyncDeal[]) {
  const src = source.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
  if (!src) throw badRequest('Name the CRM the records come from (hubspot, salesforce, zoho …).');
  const out = { contacts: { created: 0, updated: 0 }, deals: { created: 0, updated: 0, skipped: 0 } };
  const currency = await homeCurrency(trx, orgId);
  const sealing = await sealsContacts(trx, orgId);
  const home = await trx.selectFrom('branches').select('state_code').where('org_id', '=', orgId).orderBy('is_primary', 'desc').executeTakeFirst();
  const idByRef = new Map<string, number>();
  for (const c of contacts) {
    if (!c.ref?.trim() || !c.name?.trim()) throw badRequest('Every contact needs its CRM id and a name.');
    const ref = c.ref.trim().slice(0, 100);
    const there = await trx.selectFrom('contacts').select('id').where('org_id', '=', orgId).where('crm_source', '=', src).where('crm_ref', '=', ref).executeTakeFirst();
    const fields = {
      display_name: c.name.trim().slice(0, 150), email: c.email?.trim() || null, phone: c.phone?.trim() || null,
      ...(c.stateCode ? { state_code: c.stateCode } : {}), ...(c.address != null ? { billing_address: c.address } : {}), ...(c.city != null ? { billing_city: c.city } : {}),
      ...(c.postalCode != null ? { billing_pincode: c.postalCode.replace(/\s+/g, '') } : {}),
    };
    if (there) {
      await trx.updateTable('contacts').set(sealContactRow(fields, sealing)).where('id', '=', there.id).execute();
      idByRef.set(ref, there.id); out.contacts.updated++;
    } else {
      const id = Number((await trx.insertInto('contacts').values(sealContactRow({
        // No province or state given: the company's own, as a party with no address on record is taken to be.
        org_id: orgId, kind: c.kind ?? 'customer', currency, gst_treatment: 'unregistered' as const, state_code: c.stateCode ?? home?.state_code ?? '96',
        crm_source: src, crm_ref: ref, ...fields,
      }, sealing)).executeTakeFirstOrThrow()).insertId);
      idByRef.set(ref, id); out.contacts.created++;
    }
  }
  for (const d of deals) {
    if (!d.ref?.trim() || !d.title?.trim()) throw badRequest('Every deal needs its CRM id and a title.');
    const ref = d.ref.trim().slice(0, 100);
    let contactId: number | null = null;
    if (d.contactRef) {
      contactId = idByRef.get(d.contactRef.trim()) ?? (await trx.selectFrom('contacts').select('id').where('org_id', '=', orgId).where('crm_source', '=', src).where('crm_ref', '=', d.contactRef.trim()).executeTakeFirst())?.id ?? null;
      if (!contactId) throw badRequest(`Deal ${ref} names contact ${d.contactRef}, which is not in this sync or the books.`);
    }
    const there = await trx.selectFrom('crm_deals').select(['id', 'stage']).where('org_id', '=', orgId).where('source', '=', src).where('external_ref', '=', ref).executeTakeFirst();
    if (there?.stage === 'won') { out.deals.skipped++; continue; }
    const stage = d.stage && d.stage !== 'won' ? d.stage : (there ? undefined : 'lead');
    const input: DealInput = { title: d.title, contactId, amountPaise: d.amountPaise ?? 0, stage, probabilityPct: d.probabilityPct ?? null, expectedClose: d.expectedClose ?? null, source: src, externalRef: ref, notes: d.notes ?? null };
    if (there) { await saveDeal(trx, orgId, userId, { ...input, stage: stage ?? (there.stage as DealStage) }, there.id); out.deals.updated++; }
    else { await saveDeal(trx, orgId, userId, input); out.deals.created++; }
  }
  return out;
}
