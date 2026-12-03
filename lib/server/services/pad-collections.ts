import 'server-only';
// ─────────────────────────────────────────────────────────────────────────────
// Pre-authorized debits (migration 157): a Canadian company draws open
// invoices from its customers' bank accounts in a CPA-005 debit file.
//
//   1. Customers sign a PAD agreement (Payments Canada Rule H1); its date and
//      type, and the account it draws on, are on the customer.
//   2. A PAD batch takes open invoices of such customers, each for what is
//      still owed, to be collected on a day.
//   3. The batch's CPA-005 file is uploaded to the bank (it takes the bank
//      account's next file creation number, as a supplier batch does).
//   4. When the bank's returns come back (or the day passes with none), the
//      batch is settled: each item collected becomes a receipt against its
//      invoice into the bank account; each returned keeps the bank's reason
//      (not sufficient funds, account closed…) and the invoice stays open.
//
// A personal PAD needs ten calendar days' notice of each debit unless the
// customer waived it: a batch collected sooner says so.
// ─────────────────────────────────────────────────────────────────────────────
import type { Executor, Trx } from '../db';
import type { Paise } from '../../types';
import { toPaiseFromSql, toSqlFromPaise } from '../money-sql';
import { allocateNumber } from '../ledger/posting';
import { badRequest, conflict, notFound } from '../http';
import { unseal } from '../crypto/fields';
import { receivePayment } from './payments';
import { fyLabelFor } from './sales';
import { homeCurrency, taxProfile } from './tax-profile';
import { eftSettings } from './payment-batches';
import { cpa005File, creditProblem, originatorProblem, readReturns, type Cpa005Credit, type Cpa005Originator } from '../../eft/cpa005';

const p = (v: unknown) => toPaiseFromSql(String(v ?? '0'));
const ymd = (v: unknown) => String(v).slice(0, 10);
const ROUTE = /^0\d{8}$/;
const OPEN = ['sent', 'overdue', 'partially_paid', 'approved'] as const;

async function canadian(ex: Executor, orgId: number) {
  if ((await taxProfile(ex, orgId)).country !== 'CA') throw badRequest('Pre-authorized debits are for a Canadian company.');
}

export interface PadCandidate {
  invoiceId: string; number: string; date: string; dueDate: string; customerId: string; customer: string; balancePaise: Paise;
  padKind: 'business' | 'personal' | null; ready: boolean; problem: string | null;
}

/** Open invoices in the home currency, each with whether its customer can be debited, and not already in a batch. */
export async function padCandidates(ex: Executor, orgId: number): Promise<PadCandidate[]> {
  await canadian(ex, orgId);
  const home = await homeCurrency(ex, orgId);
  const rows = await ex.selectFrom('invoices as i').innerJoin('contacts as c', 'c.id', 'i.customer_id')
    .select(['i.id', 'i.number', 'i.invoice_date', 'i.due_date', 'i.total', 'i.amount_paid', 'c.id as cid', 'c.display_name', 'c.ca_pad_agreed_on', 'c.ca_pad_kind', 'c.bank_ifsc', 'c.bank_account_no'])
    .where('i.org_id', '=', orgId).where('i.status', 'in', [...OPEN]).where('i.currency', '=', home)
    .where((eb) => eb.not(eb.exists(eb.selectFrom('pad_batch_lines as l').innerJoin('pad_batches as b', 'b.id', 'l.batch_id')
      .select('l.id').whereRef('l.invoice_id', '=', 'i.id').where('l.status', '=', 'pending').where('b.status', 'in', ['draft', 'sent']))))
    .orderBy('c.display_name').orderBy('i.due_date').execute();
  return rows.filter((r) => p(r.total) - p(r.amount_paid) > 0).map((r) => {
    const problem = !r.ca_pad_agreed_on ? 'No PAD agreement on the customer'
      : !ROUTE.test(r.bank_ifsc ?? '') || !unseal(r.bank_account_no) ? 'No bank account (institution, transit, account) on the customer' : null;
    return {
      invoiceId: String(r.id), number: r.number, date: ymd(r.invoice_date), dueDate: ymd(r.due_date), customerId: String(r.cid), customer: r.display_name,
      balancePaise: p(r.total) - p(r.amount_paid), padKind: (r.ca_pad_kind as 'business' | 'personal' | null) ?? null, ready: !problem, problem,
    };
  });
}

export async function createPadBatch(trx: Trx, orgId: number, userId: number | null, input: { bankAccountId: number; collectOn: string; invoiceIds: number[]; notes?: string | null }) {
  await canadian(trx, orgId);
  if (!input.invoiceIds.length) throw badRequest('Choose the invoices to collect.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.collectOn)) throw badRequest('Give the day the debits are to be collected.');
  const bank = await trx.selectFrom('bank_accounts').select(['id', 'kind', 'currency']).where('id', '=', input.bankAccountId).where('org_id', '=', orgId).executeTakeFirst();
  if (!bank || bank.kind === 'cash') throw notFound('Choose the bank account the debits are paid into.');
  const all = await padCandidates(trx, orgId);
  const chosen = input.invoiceIds.map((id) => {
    const c = all.find((x) => x.invoiceId === String(id));
    if (!c) throw badRequest(`Invoice ${id} is not open, not in ${bank.currency}, or already in a batch.`);
    if (!c.ready) throw badRequest(`${c.number} (${c.customer}): ${c.problem}.`);
    return c;
  });
  const branch = await trx.selectFrom('invoices').select('branch_id').where('id', '=', Number(chosen[0].invoiceId)).executeTakeFirstOrThrow();
  const number = await allocateNumber(trx, orgId, branch.branch_id, 'PAD', fyLabelFor(input.collectOn), { prefix: 'PAD' });
  const id = Number((await trx.insertInto('pad_batches').values({
    org_id: orgId, number, bank_account_id: bank.id, collect_on: input.collectOn, notes: input.notes ?? null, created_by_user_id: userId,
  }).executeTakeFirstOrThrow()).insertId);
  await trx.insertInto('pad_batch_lines').values(chosen.map((c) => ({
    org_id: orgId, batch_id: id, invoice_id: Number(c.invoiceId), contact_id: Number(c.customerId), amount: toSqlFromPaise(c.balancePaise),
  }))).execute();
  // Rule H1: ten calendar days' notice of a personal PAD's debit, unless waived.
  const warnings: string[] = [];
  const days = Math.round((Date.parse(input.collectOn) - Date.parse(new Date().toISOString().slice(0, 10))) / 86_400_000);
  const personal = [...new Set(chosen.filter((c) => c.padKind === 'personal').map((c) => c.customer))];
  if (personal.length && days < 10) warnings.push(`${personal.join(', ')} ${personal.length === 1 ? 'has' : 'have'} a personal PAD: tell them of the debit ten days before ${input.collectOn}, unless they waived the notice.`);
  return { id, number, lines: chosen.length, totalPaise: chosen.reduce((t, c) => t + c.balancePaise, 0), warnings };
}

async function load(trx: Trx, orgId: number, id: number) {
  const b = await trx.selectFrom('pad_batches').selectAll().where('id', '=', id).where('org_id', '=', orgId).forUpdate().executeTakeFirst();
  if (!b) throw notFound('That PAD batch was not found.');
  return b;
}

async function lines(ex: Executor, id: number) {
  return ex.selectFrom('pad_batch_lines as l').innerJoin('invoices as i', 'i.id', 'l.invoice_id').innerJoin('contacts as c', 'c.id', 'l.contact_id')
    .select(['l.id', 'l.invoice_id', 'l.contact_id', 'l.amount', 'l.status', 'l.return_reason', 'l.payment_id', 'i.number', 'i.branch_id', 'c.display_name', 'c.bank_ifsc', 'c.bank_account_no', 'c.bank_account_name'])
    .where('l.batch_id', '=', id).orderBy('l.id').execute();
}

const crossRef = (batchNumber: string, lineId: number) => `${batchNumber}/${lineId}`.slice(0, 19);

/** The batch's CPA-005 debit file. The first real file takes the account's next file creation number and keeps it. */
export async function padFile(trx: Trx, orgId: number, id: number, opts: { test?: boolean; routingLine?: boolean } = {}) {
  const b = await load(trx, orgId, id);
  if (b.status === 'cancelled' || b.status === 'settled') throw conflict(`${b.number} is ${b.status}.`);
  const s = await eftSettings(trx, orgId, b.bank_account_id);
  const bank = await trx.selectFrom('bank_accounts').select('eft_debit_transaction_code').where('id', '=', b.bank_account_id).executeTakeFirstOrThrow();
  const originator: Cpa005Originator = {
    clientNumber: s.clientNumber, processingCentre: s.processingCentre, shortName: s.shortName, longName: s.longName, transactionCode: s.transactionCode,
    debitTransactionCode: bank.eft_debit_transaction_code ?? '700', currency: s.currency === 'USD' ? 'USD' : 'CAD',
  };
  const problem = originatorProblem(originator);
  if (problem) throw badRequest(`${s.bankName} has no CPA-005 settings yet: ${problem} Enter them under Purchases → Payment batches → EFT settings.`);
  const ls = await lines(trx, id);
  const debits: Cpa005Credit[] = ls.map((l) => ({
    amountCents: p(l.amount), payDate: ymd(b.collect_on), routing: l.bank_ifsc ?? '', account: (unseal(l.bank_account_no) ?? '').replace(/\s/g, ''),
    payeeName: l.bank_account_name || l.display_name, customerNumber: crossRef(b.number, l.id), sundry: l.number.slice(0, 15),
  }));
  const bad = debits.map((d) => [d.payeeName, creditProblem(d)] as const).filter(([, x]) => x);
  if (bad.length) throw badRequest(`Not a CPA-005 file yet: ${bad.map(([n, x]) => `${n} ${x}`).join('; ')}. Correct it on the customer (Bank & PAD).`);
  let fileNumber = b.eft_file_number ?? 0;
  if (!opts.test && !fileNumber) {
    fileNumber = (s.lastFileNumber % 9999) + 1;
    await trx.updateTable('bank_accounts').set({ eft_file_number: fileNumber }).where('id', '=', b.bank_account_id).execute();
  }
  const file = cpa005File(originator, { fileNumber, created: new Date().toISOString().slice(0, 10), test: opts.test, routingLine: opts.routingLine }, [], debits);
  if (!opts.test) {
    await trx.updateTable('pad_batches').set({ eft_file_number: fileNumber, status: 'sent', ...(b.file_downloaded_at ? {} : { file_downloaded_at: new Date() }) }).where('id', '=', id).execute();
  }
  const safe = b.number.replace(/[^A-Za-z0-9-]/g, '-');
  return { fileName: `${safe}-cpa005-debits${opts.test ? '-TEST' : `-${String(fileNumber).padStart(4, '0')}`}.txt`, text: file.text, mime: 'text/plain', debits: file.debits, totalPaise: file.debitCents };
}

/**
 * Settle a sent batch: the bank's returns file (if any) names what came back;
 * everything else was collected and becomes a receipt on `collectedOn`.
 */
export async function settlePadBatch(trx: Trx, orgId: number, userId: number | null, id: number, input: { collectedOn: string; returnsText?: string | null }) {
  const b = await load(trx, orgId, id);
  if (b.status !== 'sent') throw conflict(b.status === 'draft' ? `${b.number}'s file has not been made yet.` : `${b.number} is already ${b.status}.`);
  const ls = await lines(trx, id);
  const returned = new Map<number, string>();
  const unmatched: string[] = [];
  if (input.returnsText?.trim()) {
    const r = readReturns(input.returnsText);
    if (r.problem) throw badRequest(r.problem);
    for (const item of r.items.filter((x) => x.returned || x.type === 'F')) {
      const l = ls.find((x) => item.crossReference && crossRef(b.number, x.id) === item.crossReference)
        ?? ls.find((x) => (unseal(x.bank_account_no) ?? '').replace(/\s/g, '') === item.account && p(x.amount) === item.amountCents);
      if (!l) { unmatched.push(`${item.payeeName || item.account} ${(item.amountCents / 100).toFixed(2)}`); continue; }
      returned.set(l.id, item.reason ?? 'Returned by the bank');
    }
  }
  const collected: { invoice: string; amountPaise: Paise; paymentNumber: string }[] = [];
  for (const l of ls) {
    if (returned.has(l.id)) {
      await trx.updateTable('pad_batch_lines').set({ status: 'returned', return_reason: returned.get(l.id)!.slice(0, 200) }).where('id', '=', l.id).execute();
      continue;
    }
    // What is still owed may have changed since the batch was made: the receipt takes the debit, any excess left unapplied.
    const inv = await trx.selectFrom('invoices').select(['total', 'amount_paid', 'status']).where('id', '=', l.invoice_id).executeTakeFirstOrThrow();
    const owed = inv.status === 'void' ? 0 : Math.max(0, p(inv.total) - p(inv.amount_paid));
    const amount = p(l.amount);
    const pay = await receivePayment(trx, orgId, userId, {
      branchId: l.branch_id, contactId: l.contact_id, date: input.collectedOn, mode: 'other', amountPaise: amount, bankAccountId: b.bank_account_id,
      reference: `${b.number} PAD`, notes: `Pre-authorized debit, ${b.number}`,
      allocations: owed > 0 ? [{ targetType: 'invoice', targetId: l.invoice_id, amountPaise: Math.min(owed, amount) }] : [],
    });
    await trx.updateTable('pad_batch_lines').set({ status: 'collected', payment_id: pay.id }).where('id', '=', l.id).execute();
    collected.push({ invoice: l.number, amountPaise: amount, paymentNumber: pay.number });
  }
  await trx.updateTable('pad_batches').set({ status: 'settled', settled_on: input.collectedOn }).where('id', '=', id).execute();
  return {
    collected, unmatched,
    returned: ls.filter((l) => returned.has(l.id)).map((l) => ({ invoice: l.number, customer: l.display_name, amountPaise: p(l.amount), reason: returned.get(l.id)! })),
  };
}

export async function cancelPadBatch(trx: Trx, orgId: number, id: number) {
  const b = await load(trx, orgId, id);
  if (b.status === 'settled') throw conflict(`${b.number} is settled: its receipts are in the books. Delete those receipts instead.`);
  await trx.updateTable('pad_batches').set({ status: 'cancelled' }).where('id', '=', id).execute();
}

export async function setDebitCode(trx: Trx, orgId: number, bankAccountId: number, code: string) {
  if (!/^\d{3}$/.test(code)) throw badRequest('The PAD transaction code is 3 digits (700 Business PAD is usual).');
  const r = await trx.updateTable('bank_accounts').set({ eft_debit_transaction_code: code }).where('id', '=', bankAccountId).where('org_id', '=', orgId).executeTakeFirst();
  if (!Number(r.numUpdatedRows)) throw notFound('That bank account was not found.');
}

export async function listPadBatches(ex: Executor, orgId: number) {
  await canadian(ex, orgId);
  const rows = await ex.selectFrom('pad_batches as b').innerJoin('bank_accounts as a', 'a.id', 'b.bank_account_id')
    .leftJoin('pad_batch_lines as l', 'l.batch_id', 'b.id')
    .select((eb) => ['b.id', 'b.number', 'b.collect_on', 'b.status', 'b.eft_file_number', 'b.settled_on', 'a.name as bank', 'a.eft_debit_transaction_code',
      eb.fn.count<string>('l.id').as('n'), eb.fn.sum<string>('l.amount').as('total'),
      eb.fn.sum<string>(eb.case().when('l.status', '=', 'returned').then(eb.ref('l.amount')).else(0).end()).as('returned')])
    .where('b.org_id', '=', orgId).groupBy('b.id').orderBy('b.id', 'desc').execute();
  const detail = rows.length ? await ex.selectFrom('pad_batch_lines as l').innerJoin('invoices as i', 'i.id', 'l.invoice_id').innerJoin('contacts as c', 'c.id', 'l.contact_id')
    .select(['l.id', 'l.batch_id', 'l.amount', 'l.status', 'l.return_reason', 'i.number', 'c.display_name'])
    .where('l.batch_id', 'in', rows.map((r) => r.id)).orderBy('l.id').execute() : [];
  return rows.map((r) => ({
    id: String(r.id), number: r.number, collectOn: ymd(r.collect_on), status: r.status, fileNumber: r.eft_file_number, settledOn: r.settled_on ? ymd(r.settled_on) : null,
    bank: r.bank, debitCode: r.eft_debit_transaction_code ?? '700', count: Number(r.n), totalPaise: p(r.total), returnedPaise: p(r.returned),
    lines: detail.filter((d) => d.batch_id === r.id).map((d) => ({ id: String(d.id), invoice: d.number, customer: d.display_name, amountPaise: p(d.amount), status: d.status, reason: d.return_reason })),
  }));
}
