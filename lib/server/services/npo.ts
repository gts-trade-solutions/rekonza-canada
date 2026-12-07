import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// Not-for-profit accounting (migrations 161 and 168): funds, statements by
// fund, and official donation receipts.
//
// A not-for-profit (a charity, a school, a healthcare organisation, a church)
// accounts by fund (CPA Canada Handbook Part III, Section 4400): what it may
// spend as it sees fit (unrestricted), what a donor gave for a purpose
// (restricted), and what must be kept while only its income is spent
// (endowment). A fund is a value of the "Fund" reporting tag, so every
// invoice, bill, expense and journal says whose money it is, and the
// statement of operations is drawn up fund by fund from the tags — the same
// way Profit by Tag works, with the fund balances (net assets) carried from
// before the period.
//
// A registered charity issues official donation receipts (Income Tax
// Regulations 3501): serially numbered; the charity's name, address and
// registration number; the donor's name and address; the day the gift was
// received and the day the receipt was issued; the amount, any advantage
// the donor received and the eligible amount (the difference); for a gift in
// kind a description of the property and who appraised it; the place issued;
// a signature; and the CRA's address, canada.ca/charities-giving. A receipt
// once issued is never deleted: it is cancelled (and kept) or replaced by one
// that says which it replaces. An advantage over 80% of the gift means there
// is no gift (the CRA's intention-to-give threshold), so no receipt.
//
// Choosing a not-for-profit sector lays out the accounts that kind of
// organisation reports on and its usual funds, once, beside the standard
// chart; nothing is removed.
// ─────────────────────────────────────────────────────────────────────────────

import { sql } from 'kysely';
import type { Executor, Trx } from '../db';
import type { Paise } from '../../types';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { badRequest, conflict, notFound } from '../http';
import { accountIds } from '../ledger/chart-of-accounts';
import { allocateOrgNumber } from '../ledger/posting';
import type { Sector } from '../../timezones';

const p = toPaiseFromSql;
const ymd = (v: unknown) => (v === null || v === undefined ? null : (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10));

export type FundKind = 'unrestricted' | 'restricted' | 'endowment';
export const FUND_KINDS: Record<FundKind, string> = { unrestricted: 'Unrestricted', restricted: 'Restricted', endowment: 'Endowment' };
export const FUND_TAG = 'Fund';
/** The CRA's intention-to-give threshold: an advantage over this share of the gift means no gift at all. */
export const ADVANTAGE_LIMIT_PCT = 80;
/** Under this share, a nominal advantage (a pen, a keychain) is ignored and the whole gift is eligible (the de minimis rule: 10% and $75). */
export const DE_MINIMIS_PCT = 10;
export const DE_MINIMIS_CENTS = 75_00;

interface TemplateAccount { code: string; name: string; type: 'income' | 'expense'; description: string }
interface SectorTemplate { accounts: TemplateAccount[]; funds: { name: string; kind: FundKind; purpose: string }[] }

export const SECTOR_TEMPLATES: Record<Exclude<Sector, 'business'>, SectorTemplate> = {
  npo: {
    accounts: [
      { code: '4600', name: 'Donations', type: 'income', description: 'Gifts from donors; receipted when the organisation is a registered charity.' },
      { code: '4610', name: 'Grants and Contributions', type: 'income', description: 'Government and foundation grants, restricted or not as their terms say.' },
      { code: '4620', name: 'Membership Fees', type: 'income', description: 'Dues from members.' },
      { code: '4630', name: 'Fundraising Events', type: 'income', description: 'Gross receipts of events; the advantage given is not receipted.' },
      { code: '4640', name: 'Investment Income', type: 'income', description: 'Interest and dividends, including on endowment funds.' },
      { code: '7600', name: 'Program Expenses', type: 'expense', description: 'What is spent delivering the programs.' },
      { code: '7610', name: 'Fundraising Expenses', type: 'expense', description: 'What it costs to raise the money.' },
      { code: '7620', name: 'Administration', type: 'expense', description: 'Running the organisation itself (reported apart on the T3010).' },
    ],
    funds: [
      { name: 'General Fund', kind: 'unrestricted', purpose: 'Operations: spent as the board sees fit.' },
      { name: 'Restricted Fund', kind: 'restricted', purpose: 'Gifts given for a purpose, held until spent on it.' },
      { name: 'Endowment Fund', kind: 'endowment', purpose: 'Capital kept permanently; only its income is spent.' },
    ],
  },
  school: {
    accounts: [
      { code: '4600', name: 'Tuition Fees', type: 'income', description: 'Fees for instruction.' },
      { code: '4610', name: 'Government Grants', type: 'income', description: 'Provincial and other operating grants.' },
      { code: '4620', name: 'Donations', type: 'income', description: 'Gifts to the school or its foundation.' },
      { code: '4630', name: 'Cafeteria, Bookstore and Rentals', type: 'income', description: 'Ancillary services.' },
      { code: '4640', name: 'Fundraising', type: 'income', description: 'Events and campaigns.' },
      { code: '7600', name: 'Instruction', type: 'expense', description: 'Teaching staff and classroom costs.' },
      { code: '7610', name: 'Student Services', type: 'expense', description: 'Counselling, transport, activities.' },
      { code: '7620', name: 'Facilities', type: 'expense', description: 'Buildings, grounds and utilities.' },
      { code: '7630', name: 'Scholarships and Bursaries', type: 'expense', description: 'Awards to students.' },
    ],
    funds: [
      { name: 'Operating Fund', kind: 'unrestricted', purpose: 'The school year’s operations.' },
      { name: 'Building Fund', kind: 'restricted', purpose: 'Capital projects: gifts and grants for buildings.' },
      { name: 'Scholarship Fund', kind: 'restricted', purpose: 'Gifts given for awards to students.' },
      { name: 'Endowment Fund', kind: 'endowment', purpose: 'Capital kept permanently; only its income is spent.' },
    ],
  },
  healthcare: {
    accounts: [
      { code: '4600', name: 'Patient Services', type: 'income', description: 'Fees for care not covered by a provincial plan.' },
      { code: '4610', name: 'Provincial Health Plan Billings', type: 'income', description: 'Billings to OHIP, RAMQ, MSP and the other plans.' },
      { code: '4620', name: 'Donations', type: 'income', description: 'Gifts to the organisation or its foundation.' },
      { code: '4630', name: 'Grants', type: 'income', description: 'Government and research grants.' },
      { code: '7600', name: 'Medical Supplies and Drugs', type: 'expense', description: 'Consumables used in care.' },
      { code: '7610', name: 'Clinical Staff', type: 'expense', description: 'Physicians, nurses and allied staff not on payroll accounts.' },
      { code: '7620', name: 'Facilities and Equipment', type: 'expense', description: 'Premises and equipment running costs.' },
    ],
    funds: [
      { name: 'Operating Fund', kind: 'unrestricted', purpose: 'Day-to-day care and operations.' },
      { name: 'Equipment Fund', kind: 'restricted', purpose: 'Gifts given for equipment.' },
      { name: 'Research Fund', kind: 'restricted', purpose: 'Grants and gifts for research.' },
      { name: 'Endowment Fund', kind: 'endowment', purpose: 'Capital kept permanently; only its income is spent.' },
    ],
  },
  church: {
    accounts: [
      { code: '4600', name: 'Offerings and Tithes', type: 'income', description: 'General offerings; receipted when the church is a registered charity.' },
      { code: '4610', name: 'Designated Gifts', type: 'income', description: 'Gifts given for a named purpose.' },
      { code: '4620', name: 'Building Fund Donations', type: 'income', description: 'Gifts for the building.' },
      { code: '4630', name: 'Missions Income', type: 'income', description: 'Gifts for missions and outreach.' },
      { code: '7600', name: 'Ministry Programs', type: 'expense', description: 'Worship, teaching and programs.' },
      { code: '7610', name: 'Missions and Outreach', type: 'expense', description: 'Support given to missions and the community.' },
      { code: '7620', name: 'Building and Grounds', type: 'expense', description: 'Premises upkeep and utilities.' },
      { code: '7630', name: 'Benevolence', type: 'expense', description: 'Help given to people in need.' },
    ],
    funds: [
      { name: 'General Fund', kind: 'unrestricted', purpose: 'Operations: spent as the board sees fit.' },
      { name: 'Building Fund', kind: 'restricted', purpose: 'Gifts given for the building.' },
      { name: 'Missions Fund', kind: 'restricted', purpose: 'Gifts given for missions.' },
      { name: 'Benevolence Fund', kind: 'restricted', purpose: 'Gifts given to help people in need.' },
      { name: 'Endowment Fund', kind: 'endowment', purpose: 'Capital kept permanently; only its income is spent.' },
    ],
  },
};

// ── Funds ────────────────────────────────────────────────────────────────────

/** The "Fund" reporting tag, made when it is first needed. */
export async function ensureFundTag(trx: Trx, orgId: number): Promise<number> {
  const t = await trx.selectFrom('reporting_tags').select('id').where('org_id', '=', orgId).where('name', '=', FUND_TAG).executeTakeFirst();
  if (t) { await trx.updateTable('reporting_tags').set({ is_active: 1 }).where('id', '=', t.id).execute(); return t.id; }
  return Number((await trx.insertInto('reporting_tags').values({ org_id: orgId, name: FUND_TAG }).executeTakeFirstOrThrow()).insertId);
}

export interface FundInput { name: string; kind: FundKind; purpose?: string | null; isActive?: boolean }

export async function saveFund(trx: Trx, orgId: number, input: FundInput, id?: number): Promise<number> {
  const name = input.name?.trim();
  if (!name) throw badRequest('Name the fund.');
  if (!(input.kind in FUND_KINDS)) throw badRequest('A fund is unrestricted, restricted or an endowment.');
  const tagId = await ensureFundTag(trx, orgId);
  const clash = await trx.selectFrom('funds').select('id').where('org_id', '=', orgId).where('name', '=', name).executeTakeFirst();
  if (clash && clash.id !== id) throw conflict(`There is already a fund called ${name}.`);
  if (id) {
    const f = await trx.selectFrom('funds').select(['id', 'tag_option_id']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
    if (!f) throw notFound('That fund does not exist.');
    await trx.updateTable('funds').set({ name, kind: input.kind, purpose: input.purpose?.trim().slice(0, 300) || null, is_active: input.isActive === false ? 0 : 1 }).where('id', '=', id).execute();
    if (f.tag_option_id) await trx.updateTable('reporting_tag_options').set({ value: name, is_active: input.isActive === false ? 0 : 1 }).where('id', '=', f.tag_option_id).execute();
    return id;
  }
  // The fund's value of the tag: an existing option of the same name is adopted.
  const existing = await trx.selectFrom('reporting_tag_options').select('id').where('tag_id', '=', tagId).where('value', '=', name).executeTakeFirst();
  const optionId = existing
    ? (await trx.updateTable('reporting_tag_options').set({ is_active: 1 }).where('id', '=', existing.id).execute(), existing.id)
    : Number((await trx.insertInto('reporting_tag_options').values({ org_id: orgId, tag_id: tagId, value: name }).executeTakeFirstOrThrow()).insertId);
  return Number((await trx.insertInto('funds').values({
    org_id: orgId, name, kind: input.kind, purpose: input.purpose?.trim().slice(0, 300) || null, tag_option_id: optionId, is_active: input.isActive === false ? 0 : 1,
  }).executeTakeFirstOrThrow()).insertId);
}

/** Lay out a sector's accounts and funds, once: what is there already is left. */
export async function applySectorTemplate(trx: Trx, orgId: number, userId: number | null, sector: Sector): Promise<{ accounts: number; funds: number }> {
  if (sector === 'business') return { accounts: 0, funds: 0 };
  const t = SECTOR_TEMPLATES[sector];
  const acc = await accountIds(trx, orgId);
  let accounts = 0;
  for (const a of t.accounts) {
    if (acc[a.code]) continue;
    await trx.insertInto('accounts').values({ org_id: orgId, code: a.code, name: a.name, type: a.type, subtype: null, is_system: 0, is_active: 1, description: a.description }).execute();
    accounts++;
  }
  let funds = 0;
  const have = new Set((await trx.selectFrom('funds').select('name').where('org_id', '=', orgId).execute()).map((f) => f.name.toLowerCase()));
  for (const f of t.funds) {
    if (have.has(f.name.toLowerCase())) continue;
    await saveFund(trx, orgId, { name: f.name, kind: f.kind, purpose: f.purpose });
    funds++;
  }
  void userId;
  return { accounts, funds };
}

export interface FundRow { id: string; name: string; kind: FundKind; purpose: string | null; isActive: boolean; optionId: string | null; balancePaise: Paise; incomePaise: Paise; expensePaise: Paise }

/** Every fund, with its net assets to a date: all its income less all its expense, ever. */
export async function listFunds(ex: Executor, orgId: number, asOf: string): Promise<FundRow[]> {
  const funds = await ex.selectFrom('funds').selectAll().where('org_id', '=', orgId).orderBy('kind').orderBy('name').execute();
  const by = await fundFigures(ex, orgId, '1900-01-01', asOf);
  return funds.map((f) => {
    const g = by.get(f.tag_option_id ?? -1) ?? { income: 0, expense: 0 };
    return {
      id: String(f.id), name: f.name, kind: f.kind as FundKind, purpose: f.purpose, isActive: !!f.is_active, optionId: f.tag_option_id ? String(f.tag_option_id) : null,
      incomePaise: g.income, expensePaise: g.expense, balancePaise: g.income - g.expense,
    };
  });
}

/** Income and expense between two dates under each value of the Fund tag, by option id (-1 for untagged). */
async function fundFigures(ex: Executor, orgId: number, from: string, to: string): Promise<Map<number, { income: Paise; expense: Paise }>> {
  const tag = await ex.selectFrom('reporting_tags').select('id').where('org_id', '=', orgId).where('name', '=', FUND_TAG).executeTakeFirst();
  const out = new Map<number, { income: Paise; expense: Paise }>();
  if (!tag) return out;
  const { rows } = await sql<{ opt: number | null; type: string; v: string }>`
    SELECT o.id AS opt, a.type, SUM(jl.credit - jl.debit) AS v
      FROM journal_lines jl
      JOIN accounts a ON a.id = jl.account_id
      JOIN journal_entries e ON e.id = jl.entry_id
      LEFT JOIN reporting_tag_links l ON l.tag_id = ${tag.id} AND (
             (l.entity = 'journal_entry' AND l.entity_id = e.id)
          OR (l.entity = e.source_type AND l.entity_id = e.source_id AND e.source_type IN ('invoice', 'bill', 'expense')))
      LEFT JOIN reporting_tag_options o ON o.id = l.option_id
     WHERE jl.org_id = ${orgId} AND a.type IN ('income', 'expense') AND jl.entry_date BETWEEN ${from} AND ${to}
     GROUP BY o.id, a.type
  `.execute(ex);
  for (const r of rows) {
    const k = r.opt == null ? -1 : Number(r.opt);
    const g = out.get(k) ?? { income: 0, expense: 0 };
    const v = p(r.v);
    if (r.type === 'income') g.income += v; else g.expense += -v;
    out.set(k, g);
  }
  return out;
}

export interface FundStatement {
  from: string; to: string;
  columns: { id: string; name: string; kind: FundKind | 'untagged' }[];
  income: { code: string; name: string; by: Record<string, Paise>; total: Paise }[];
  expense: { code: string; name: string; by: Record<string, Paise>; total: Paise }[];
  totals: { income: Record<string, Paise>; expense: Record<string, Paise>; excess: Record<string, Paise>; opening: Record<string, Paise>; closing: Record<string, Paise> };
}

/** The statement of operations fund by fund, and each fund's net assets at the start and end of the period. */
export async function fundStatement(ex: Executor, orgId: number, from: string, to: string): Promise<FundStatement> {
  const funds = await ex.selectFrom('funds').selectAll().where('org_id', '=', orgId).where('is_active', '=', 1).orderBy('kind').orderBy('name').execute();
  const tag = await ex.selectFrom('reporting_tags').select('id').where('org_id', '=', orgId).where('name', '=', FUND_TAG).executeTakeFirst();
  const columns = [...funds.map((f) => ({ id: String(f.id), name: f.name, kind: f.kind as FundKind, opt: f.tag_option_id ?? -1 })), { id: 'untagged', name: 'Not on a fund', kind: 'untagged' as const, opt: -1 }];
  const optToCol = new Map(columns.map((c) => [c.opt, c.id]));
  const rows = tag ? (await sql<{ opt: number | null; code: string; name: string; type: string; v: string }>`
    SELECT o.id AS opt, a.code, a.name, a.type, SUM(jl.credit - jl.debit) AS v
      FROM journal_lines jl
      JOIN accounts a ON a.id = jl.account_id
      JOIN journal_entries e ON e.id = jl.entry_id
      LEFT JOIN reporting_tag_links l ON l.tag_id = ${tag.id} AND (
             (l.entity = 'journal_entry' AND l.entity_id = e.id)
          OR (l.entity = e.source_type AND l.entity_id = e.source_id AND e.source_type IN ('invoice', 'bill', 'expense')))
      LEFT JOIN reporting_tag_options o ON o.id = l.option_id
     WHERE jl.org_id = ${orgId} AND a.type IN ('income', 'expense') AND jl.entry_date BETWEEN ${from} AND ${to}
     GROUP BY o.id, a.code, a.name, a.type
  `.execute(ex)).rows : [];
  const income = new Map<string, { code: string; name: string; by: Record<string, Paise>; total: Paise }>();
  const expense = new Map<string, { code: string; name: string; by: Record<string, Paise>; total: Paise }>();
  for (const r of rows) {
    const col = optToCol.get(r.opt == null ? -1 : Number(r.opt)) ?? 'untagged';
    const map = r.type === 'income' ? income : expense;
    const row = map.get(r.code) ?? { code: r.code, name: r.name, by: {}, total: 0 };
    const v = r.type === 'income' ? p(r.v) : -p(r.v);
    row.by[col] = (row.by[col] ?? 0) + v;
    row.total += v;
    map.set(r.code, row);
  }
  const sum = (m: Map<string, { by: Record<string, Paise>; total: Paise }>) => {
    const t: Record<string, Paise> = { total: 0 };
    for (const c of columns) t[c.id] = [...m.values()].reduce((s, r) => s + (r.by[c.id] ?? 0), 0);
    t.total = [...m.values()].reduce((s, r) => s + r.total, 0);
    return t;
  };
  const totIncome = sum(income), totExpense = sum(expense);
  const excess: Record<string, Paise> = {};
  for (const k of Object.keys(totIncome)) excess[k] = totIncome[k] - totExpense[k];
  // Net assets at the start: everything before the period.
  const dayBefore = new Date(`${from}T00:00:00Z`); dayBefore.setUTCDate(dayBefore.getUTCDate() - 1);
  const before = await fundFigures(ex, orgId, '1900-01-01', dayBefore.toISOString().slice(0, 10));
  const opening: Record<string, Paise> = { total: 0 };
  for (const c of columns) { const g = before.get(c.opt) ?? { income: 0, expense: 0 }; opening[c.id] = g.income - g.expense; opening.total += opening[c.id]; }
  const closing: Record<string, Paise> = {};
  for (const k of Object.keys(opening)) closing[k] = opening[k] + (excess[k] ?? 0);
  const sorted = (m: Map<string, { code: string; name: string; by: Record<string, Paise>; total: Paise }>) => [...m.values()].sort((a, b) => a.code.localeCompare(b.code));
  return {
    from, to, columns: columns.map(({ id, name, kind }) => ({ id, name, kind })),
    income: sorted(income), expense: sorted(expense),
    totals: { income: totIncome, expense: totExpense, excess, opening, closing },
  };
}

// ── Donation receipts ────────────────────────────────────────────────────────

export interface ReceiptInput {
  donorId: number;
  receivedOn: string;
  issuedOn?: string | null;
  kind: 'cash' | 'in_kind';
  amountPaise: Paise;
  advantagePaise?: Paise;
  description?: string | null;
  appraiser?: string | null;
  fundId?: number | null;
  paymentId?: number | null;
  placeIssued?: string | null;
}

/** What the eligible amount of a gift is, and what is wrong with it: null when nothing. */
export function eligibleAmount(amountPaise: Paise, advantagePaise: Paise): { eligiblePaise: Paise; problem: string | null } {
  if (!(amountPaise > 0)) return { eligiblePaise: 0, problem: 'Give the amount of the gift.' };
  if (advantagePaise < 0) return { eligiblePaise: 0, problem: 'The advantage cannot be negative.' };
  if (advantagePaise > (amountPaise * ADVANTAGE_LIMIT_PCT) / 100) return { eligiblePaise: 0, problem: `The advantage is more than ${ADVANTAGE_LIMIT_PCT}% of the gift, so the CRA treats it as no gift: no receipt can be issued.` };
  // A nominal advantage is ignored: under 10% of the gift and under $75.
  const nominal = advantagePaise <= (amountPaise * DE_MINIMIS_PCT) / 100 && advantagePaise <= DE_MINIMIS_CENTS;
  return { eligiblePaise: nominal ? amountPaise : amountPaise - advantagePaise, problem: null };
}

async function charityOf(ex: Executor, orgId: number) {
  const org = await ex.selectFrom('organizations').select(['name', 'legal_name', 'address', 'charity_number', 'sector', 'signatory_name']).where('id', '=', orgId).executeTakeFirstOrThrow();
  if (org.sector === 'business') throw badRequest('Only a not-for-profit issues donation receipts: set the organisation type under Settings → Organization Profile.');
  if (!org.charity_number) throw badRequest('Only a registered charity issues official donation receipts. Enter the charity registration number (123456789RR0001) under Settings → Organization Profile.');
  return org;
}

export async function issueReceipt(trx: Trx, orgId: number, userId: number | null, input: ReceiptInput, replacesId?: number): Promise<{ id: number; number: string; eligiblePaise: Paise }> {
  await charityOf(trx, orgId);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.receivedOn)) throw badRequest('Give the day the gift was received.');
  const issuedOn = input.issuedOn || new Date().toISOString().slice(0, 10);
  if (issuedOn < input.receivedOn) throw badRequest('A receipt is issued on or after the day the gift was received.');
  const donor = await trx.selectFrom('contacts').select(['id', 'display_name']).where('id', '=', input.donorId).where('org_id', '=', orgId).executeTakeFirst();
  if (!donor) throw notFound('That donor is not on the books; add them as a customer first.');
  const advantage = input.advantagePaise ?? 0;
  const { eligiblePaise, problem } = eligibleAmount(input.amountPaise, advantage);
  if (problem) throw badRequest(problem);
  if (input.kind === 'in_kind' && !input.description?.trim()) throw badRequest('Describe the property given: a receipt for a gift in kind must say what it was.');
  if (input.fundId && !(await trx.selectFrom('funds').select('id').where('id', '=', input.fundId).where('org_id', '=', orgId).executeTakeFirst())) throw notFound('That fund does not exist.');
  if (input.paymentId) {
    const pay = await trx.selectFrom('payments').select(['id', 'contact_id']).where('id', '=', input.paymentId).where('org_id', '=', orgId).executeTakeFirst();
    if (!pay) throw notFound('That payment does not exist.');
    if (pay.contact_id !== donor.id) throw badRequest('That payment is not from this donor.');
    const taken = await trx.selectFrom('donation_receipts').select('number').where('payment_id', '=', input.paymentId).where('status', '=', 'issued').executeTakeFirst();
    if (taken) throw conflict(`Receipt ${taken.number} already covers that payment.`);
  }
  const number = await allocateOrgNumber(trx, orgId, 'DR', issuedOn.slice(0, 4), 'DR');
  const id = Number((await trx.insertInto('donation_receipts').values({
    org_id: orgId, number, donor_id: donor.id, received_on: input.receivedOn, issued_on: issuedOn, kind: input.kind, amount: toSqlFromPaise(input.amountPaise),
    advantage: toSqlFromPaise(advantage), eligible: toSqlFromPaise(eligiblePaise), description: input.description?.trim().slice(0, 300) || null,
    appraiser: input.kind === 'in_kind' ? input.appraiser?.trim().slice(0, 150) || null : null, fund_id: input.fundId ?? null, payment_id: input.paymentId ?? null,
    place_issued: input.placeIssued?.trim().slice(0, 120) || null, status: 'issued', replaces_id: replacesId ?? null, issued_by_user_id: userId,
  }).executeTakeFirstOrThrow()).insertId);
  return { id, number, eligiblePaise };
}

/** A receipt issued in error is cancelled and kept; the donor is told to destroy their copy. */
export async function cancelReceipt(trx: Trx, orgId: number, id: number, reason: string): Promise<{ number: string }> {
  if (!reason?.trim()) throw badRequest('Say why the receipt is cancelled.');
  const r = await trx.selectFrom('donation_receipts').select(['number', 'status']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!r) throw notFound('That receipt does not exist.');
  if (r.status !== 'issued') throw conflict(`Receipt ${r.number} is already ${r.status}.`);
  await trx.updateTable('donation_receipts').set({ status: 'cancelled', cancel_reason: reason.trim().slice(0, 300) }).where('id', '=', id).execute();
  return { number: r.number };
}

/** A receipt with a mistake is replaced: the new one says which it replaces, the old one is marked replaced and kept. */
export async function replaceReceipt(trx: Trx, orgId: number, userId: number | null, id: number, input: ReceiptInput): Promise<{ id: number; number: string; replaced: string }> {
  const r = await trx.selectFrom('donation_receipts').select(['number', 'status']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirst();
  if (!r) throw notFound('That receipt does not exist.');
  if (r.status !== 'issued') throw conflict(`Receipt ${r.number} is already ${r.status}.`);
  const made = await issueReceipt(trx, orgId, userId, input, id);
  await trx.updateTable('donation_receipts').set({ status: 'replaced', cancel_reason: `Replaced by ${made.number}` }).where('id', '=', id).execute();
  return { ...made, replaced: r.number };
}

export interface ReceiptRow {
  id: string; number: string; donorId: string; donor: string; receivedOn: string; issuedOn: string; kind: 'cash' | 'in_kind'; amountPaise: Paise; advantagePaise: Paise; eligiblePaise: Paise;
  description: string | null; appraiser: string | null; fund: string | null; fundId: string | null; payment: { id: string; number: string } | null; placeIssued: string | null;
  status: 'issued' | 'cancelled' | 'replaced'; replaces: string | null; cancelReason: string | null; issuedBy: string | null;
}

export async function listReceipts(ex: Executor, orgId: number, year?: number): Promise<ReceiptRow[]> {
  const rows = await ex.selectFrom('donation_receipts as r').innerJoin('contacts as c', 'c.id', 'r.donor_id').leftJoin('funds as f', 'f.id', 'r.fund_id')
    .leftJoin('payments as p', 'p.id', 'r.payment_id').leftJoin('users as u', 'u.id', 'r.issued_by_user_id').leftJoin('donation_receipts as o', 'o.id', 'r.replaces_id')
    .select(['r.id', 'r.number', 'r.donor_id', 'c.display_name', 'r.received_on', 'r.issued_on', 'r.kind', 'r.amount', 'r.advantage', 'r.eligible', 'r.description', 'r.appraiser', 'f.name as fund', 'r.fund_id',
      'r.payment_id', 'p.number as payment_no', 'r.place_issued', 'r.status', 'o.number as replaces', 'r.cancel_reason', 'u.name as issued_by'])
    .where('r.org_id', '=', orgId).$if(!!year, (q) => q.where(sql`YEAR(r.issued_on)`, '=', year!)).orderBy('r.id', 'desc').limit(1000).execute();
  return rows.map((r) => ({
    id: String(r.id), number: r.number, donorId: String(r.donor_id), donor: r.display_name, receivedOn: ymd(r.received_on)!, issuedOn: ymd(r.issued_on)!, kind: r.kind,
    amountPaise: p(r.amount), advantagePaise: p(r.advantage), eligiblePaise: p(r.eligible), description: r.description, appraiser: r.appraiser, fund: r.fund, fundId: r.fund_id ? String(r.fund_id) : null,
    payment: r.payment_id ? { id: String(r.payment_id), number: String(r.payment_no) } : null, placeIssued: r.place_issued, status: r.status, replaces: r.replaces, cancelReason: r.cancel_reason, issuedBy: r.issued_by,
  }));
}

/** Everything a printed official receipt carries (Regulation 3501). */
export async function receiptForPrint(ex: Executor, orgId: number, id: number) {
  const [r] = (await listReceipts(ex, orgId)).filter((x) => x.id === String(id));
  if (!r) throw notFound('That receipt does not exist.');
  const org = await ex.selectFrom('organizations').select(['name', 'legal_name', 'address', 'charity_number', 'signatory_name']).where('id', '=', orgId).executeTakeFirstOrThrow();
  const donor = await ex.selectFrom('contacts').select(['display_name', 'billing_address', 'billing_city', 'billing_state', 'billing_pincode', 'billing_country']).where('id', '=', Number(r.donorId)).executeTakeFirstOrThrow();
  return {
    receipt: r,
    charity: { name: org.legal_name ?? org.name, address: org.address, registration: org.charity_number, signatory: org.signatory_name },
    donor: { name: donor.display_name, address: [donor.billing_address, donor.billing_city, donor.billing_state, donor.billing_pincode, donor.billing_country].filter(Boolean).join(', ') },
    craNotice: 'Official receipt for income tax purposes. Canada Revenue Agency: canada.ca/charities-giving',
  };
}

/** The year's receipts for one donor, for an annual summary or the T3010: how many, and the eligible total. */
export async function donorYear(ex: Executor, orgId: number, donorId: number, year: number) {
  const all = (await listReceipts(ex, orgId, year)).filter((r) => r.donorId === String(donorId) && r.status === 'issued');
  return { receipts: all.length, eligiblePaise: all.reduce((t, r) => t + r.eligiblePaise, 0), amountPaise: all.reduce((t, r) => t + r.amountPaise, 0) };
}
