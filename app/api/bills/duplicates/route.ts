import { z } from 'zod';
import { db } from '@/lib/server/db';
import { canSee, ownerScope } from '@/lib/server/own-records';
import { route, query } from '@/lib/server/http';
import { findBillDuplicates, type BillTwin } from '@/lib/server/services/bill-duplicates';

// While a bill is typed in: is this supplier's bill already in the books, or
// something that looks like it? The form shows the answer before saving.

export const GET = route(
  async ({ orgId, req }) => {
    const q = query(req, z.object({
      vendorId: z.coerce.number().int().positive(),
      number: z.string().trim().min(1).max(60),
      totalPaise: z.coerce.number().int().min(0).optional(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      excludeId: z.coerce.number().int().positive().optional(),
    }));
    const found = await findBillDuplicates(db, orgId, { vendorId: q.vendorId, vendorInvoiceNo: q.number, totalPaise: q.totalPaise ?? null, date: q.date ?? null, excludeId: q.excludeId ?? null });
    if (ownerScope() === null) return found;
    // The warning stands for everyone (the same supplier bill twice is never
    // right, whoever entered the first), but someone who sees only their own
    // records is not shown another person's entry: no number, link or amount
    // (own-records.ts), as the order-billed-twice warning does for invoices.
    const mask = async (t: BillTwin): Promise<BillTwin> => {
      const table = t.kind === 'bill' ? 'bills' : t.kind === 'expense' ? 'expenses' : 'goods_receipts';
      const row = await db.selectFrom(table).select('created_by_user_id').where('id', '=', Number(t.id)).where('org_id', '=', orgId).executeTakeFirst();
      if (canSee(row?.created_by_user_id)) return t;
      return { ...t, id: '', href: '', internalNo: "another person's entry", vendorInvoiceNo: '', date: '', totalPaise: 0, why: t.why.replace(/, written as .*$/, '') };
    };
    return { exact: found.exact ? await mask(found.exact) : null, likely: await Promise.all(found.likely.map(mask)) };
  },
  { permission: { module: 'purchases', action: 'view' } },
);
