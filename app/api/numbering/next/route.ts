import { z } from 'zod';
import { db } from '@/lib/server/db';
import { forbidden, query, route } from '@/lib/server/http';
import { hasPermission } from '@/lib/rbac';
import { NEXT_NUMBER_KIND_NAMES, peekNextNumber, type NextNumberKind } from '@/lib/server/services/numbering';

// The number a new document of a kind will be given, for its form, peeked and
// never taken (services/numbering.ts peekNextNumber says why). One endpoint for
// every numbered form, so the service invoice, the payments and the purchase
// documents show their number the way Zoho Books does, as the invoice and the
// quote already did.
//
//   GET /api/numbering/next?kind=retainer[&date=YYYY-MM-DD][&branchId=1][&voucherTypeId=3]
//   → { kind, number, editable, scope }

/** Whoever may raise the document may see its next number. */
const MODULE: Record<NextNumberKind, string> = {
  invoice: 'sales', 'debit-note': 'sales', estimate: 'sales', 'sales-order': 'sales', challan: 'sales',
  'credit-note': 'sales', retainer: 'sales', 'payment-received': 'sales',
  'purchase-order': 'purchases', 'vendor-credit': 'purchases', 'goods-receipt': 'purchases',
  'payment-made': 'purchases', bill: 'purchases', expense: 'purchases',
  journal: 'accountant',
};

export const GET = route(
  async ({ orgId, branchId, role, req }) => {
    const q = query(req, z.object({
      kind: z.enum(NEXT_NUMBER_KIND_NAMES as [NextNumberKind, ...NextNumberKind[]]),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      branchId: z.coerce.number().int().positive().optional(),
      voucherTypeId: z.coerce.number().int().positive().optional(),
    }));
    if (!hasPermission(role, MODULE[q.kind], 'view')) throw forbidden('Your role cannot raise this kind of document.');
    return db.transaction().execute((trx) => peekNextNumber(trx, orgId, {
      kind: q.kind, branchId: q.branchId ?? branchId, date: q.date, voucherTypeId: q.voucherTypeId ?? null,
    }));
  },
);
