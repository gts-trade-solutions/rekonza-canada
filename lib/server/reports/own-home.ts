import 'server-only';
import { sql } from 'kysely';
import type { Executor } from '@/lib/server/db';
import { toPaiseFromSql } from '@/lib/server/money-sql';
import type { Paise } from '@/lib/types';

// ─────────────────────────────────────────────────────────────────────────────
// Home for someone who sees only their own records (lib/server/own-records.ts).
//
// The company's Home adds up everyone's work: the control accounts, the profit
// and loss, the bank balances. None of that is theirs to see, and a slice of it
// would mislead, so their Home is built from the documents they raised
// themselves: what their customers still owe on their invoices, what is still
// to pay on their bills, what they raised in the period, and their latest
// documents. Every figure here can be checked against their own lists.
// ─────────────────────────────────────────────────────────────────────────────

export interface OwnHome {
  own: true;
  period: { from: string; to: string };
  receivables: { outstandingPaise: Paise; overduePaise: Paise; openCount: number };
  payables: { outstandingPaise: Paise; overduePaise: Paise; openCount: number };
  raised: { invoicedPaise: Paise; invoiceCount: number; billedPaise: Paise; billCount: number; expensesPaise: Paise; expenseCount: number };
  drafts: { invoices: number; bills: number };
  recentInvoices: { id: string; number: string; date: string; dueDate: string; status: string; customerName: string; totalPaise: Paise; balancePaise: Paise }[];
  recentBills: { id: string; number: string; date: string; dueDate: string; status: string; vendorName: string; totalPaise: Paise; balancePaise: Paise }[];
}

export async function ownHome(ex: Executor, orgId: number, userId: number, win: { from: string; to: string }, today: string): Promise<OwnHome> {
  const open = async (table: 'invoices' | 'bills') => {
    const { rows } = await sql<{ n: string; due: string; overdue: string }>`
      SELECT COUNT(*) AS n,
             COALESCE(SUM(total - amount_paid), 0) AS due,
             COALESCE(SUM(CASE WHEN due_date < ${today} THEN total - amount_paid ELSE 0 END), 0) AS overdue
        FROM ${sql.table(table)}
       WHERE org_id = ${orgId} AND created_by_user_id = ${userId}
         AND status NOT IN ('draft', 'void') AND total > amount_paid
    `.execute(ex);
    const r = rows[0];
    return { outstandingPaise: toPaiseFromSql(r?.due ?? '0'), overduePaise: toPaiseFromSql(r?.overdue ?? '0'), openCount: Number(r?.n ?? 0) };
  };
  const raisedIn = async (table: 'invoices' | 'bills', dateCol: 'invoice_date' | 'bill_date') => {
    const { rows } = await sql<{ n: string; total: string }>`
      SELECT COUNT(*) AS n, COALESCE(SUM(total), 0) AS total
        FROM ${sql.table(table)}
       WHERE org_id = ${orgId} AND created_by_user_id = ${userId}
         AND status NOT IN ('draft', 'void') AND ${sql.ref(dateCol)} BETWEEN ${win.from} AND ${win.to}
    `.execute(ex);
    return { total: toPaiseFromSql(rows[0]?.total ?? '0'), n: Number(rows[0]?.n ?? 0) };
  };
  const drafts = async (table: 'invoices' | 'bills') => {
    const { rows } = await sql<{ n: string }>`
      SELECT COUNT(*) AS n FROM ${sql.table(table)}
       WHERE org_id = ${orgId} AND created_by_user_id = ${userId} AND status = 'draft'
    `.execute(ex);
    return Number(rows[0]?.n ?? 0);
  };

  const [receivables, payables, inv, bil, exp, draftInv, draftBill, invRows, billRows] = await Promise.all([
    open('invoices'),
    open('bills'),
    raisedIn('invoices', 'invoice_date'),
    raisedIn('bills', 'bill_date'),
    sql<{ n: string; total: string }>`
      SELECT COUNT(*) AS n, COALESCE(SUM(total), 0) AS total FROM expenses
       WHERE org_id = ${orgId} AND created_by_user_id = ${userId} AND status <> 'void'
         AND expense_date BETWEEN ${win.from} AND ${win.to}
    `.execute(ex),
    drafts('invoices'),
    drafts('bills'),
    ex.selectFrom('invoices').innerJoin('contacts', 'contacts.id', 'invoices.customer_id')
      .select(['invoices.id', 'invoices.number', 'invoices.invoice_date', 'invoices.due_date', 'invoices.status', 'invoices.total', 'invoices.amount_paid', 'contacts.display_name'])
      .where('invoices.org_id', '=', orgId).where('invoices.created_by_user_id', '=', userId).where('invoices.status', '<>', 'void')
      .orderBy('invoices.invoice_date', 'desc').orderBy('invoices.id', 'desc').limit(6).execute(),
    ex.selectFrom('bills').innerJoin('contacts', 'contacts.id', 'bills.vendor_id')
      .select(['bills.id', 'bills.internal_no', 'bills.bill_date', 'bills.due_date', 'bills.status', 'bills.total', 'bills.amount_paid', 'contacts.display_name'])
      .where('bills.org_id', '=', orgId).where('bills.created_by_user_id', '=', userId).where('bills.status', '<>', 'void')
      .orderBy('bills.bill_date', 'desc').orderBy('bills.id', 'desc').limit(6).execute(),
  ]);

  return {
    own: true,
    period: win,
    receivables,
    payables,
    raised: {
      invoicedPaise: inv.total, invoiceCount: inv.n,
      billedPaise: bil.total, billCount: bil.n,
      expensesPaise: toPaiseFromSql(exp.rows[0]?.total ?? '0'), expenseCount: Number(exp.rows[0]?.n ?? 0),
    },
    drafts: { invoices: draftInv, bills: draftBill },
    recentInvoices: invRows.map((r) => ({
      id: String(r.id), number: r.number, date: r.invoice_date, dueDate: r.due_date, status: r.status, customerName: r.display_name,
      totalPaise: toPaiseFromSql(r.total), balancePaise: toPaiseFromSql(r.total) - toPaiseFromSql(r.amount_paid),
    })),
    recentBills: billRows.map((r) => ({
      id: String(r.id), number: r.internal_no, date: r.bill_date, dueDate: r.due_date, status: r.status, vendorName: r.display_name,
      totalPaise: toPaiseFromSql(r.total), balancePaise: toPaiseFromSql(r.total) - toPaiseFromSql(r.amount_paid),
    })),
  };
}
