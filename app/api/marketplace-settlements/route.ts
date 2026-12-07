import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { bookSettlement, listSettlements, previewSettlement } from '@/lib/server/services/marketplace-settlements';

// Marketplace settlements (lib/server/services/marketplace-settlements.ts):
// the ones booked; reading a report to see its orders; booking it.

const Id = z.coerce.number().int().positive();
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a yyyy-mm-dd date.');

export const GET = route(async ({ orgId }) => {
  const [settlements, marketplaces, banks] = await Promise.all([
    listSettlements(db, orgId),
    db.selectFrom('contacts').select(['id', 'display_name', 'ca_marketplace_collects']).where('org_id', '=', orgId).where('is_archived', '=', 0).where('kind', 'in', ['customer', 'both'])
      .orderBy('display_name').execute(),
    db.selectFrom('bank_accounts').select(['id', 'name', 'kind']).where('org_id', '=', orgId).where('is_active', '=', 1).where('kind', 'in', ['bank', 'wallet']).orderBy('name').execute(),
  ]);
  return {
    settlements,
    // The marketplaces first: customers set to collect tax themselves; then every customer.
    customers: marketplaces.map((c) => ({ id: String(c.id), name: c.display_name, marketplace: !!c.ca_marketplace_collects })).sort((a, b) => Number(b.marketplace) - Number(a.marketplace) || a.name.localeCompare(b.name)),
    banks: banks.filter((b) => b.kind === 'bank').map((b) => ({ id: String(b.id), name: b.name })),
  };
}, { permission: { module: 'sales', action: 'view' } });

const Input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('preview'), marketplaceId: Id, text: z.string().min(1).max(4_000_000) }),
  z.object({ action: z.literal('book'), marketplaceId: Id, bankAccountId: Id, depositedOn: ymd, text: z.string().min(1).max(4_000_000), fileName: z.string().max(200).nullish() }),
]);

export const POST = route(async ({ orgId, user, branchId, req }) => {
  const input = await body(req, Input);
  if (input.action === 'preview') return previewSettlement(db, orgId, input.marketplaceId, input.text);
  return transaction(async (trx) => {
    const r = await bookSettlement(trx, orgId, user.userId, branchId, input);
    await logAudit({
      trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'create', targetType: 'marketplace_settlement', targetId: r.id, targetLabel: input.fileName ?? `Settlement of ${input.depositedOn}`,
      detail: `Marketplace settlement booked: ${r.orders} order(s) invoiced (${r.invoices.slice(0, 5).join(', ')}${r.invoices.length > 5 ? '…' : ''}), fees ${(r.feesPaise / 100).toFixed(2)}, net ${(r.netPaise / 100).toFixed(2)} to the bank on ${input.depositedOn}${r.skipped ? `; ${r.skipped} already booked` : ''}`,
      ...auditMeta(req),
    });
    return r;
  });
}, { permission: { module: 'sales', action: 'create' } });
