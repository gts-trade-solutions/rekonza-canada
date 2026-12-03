import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, query } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import {
  activateLease, deleteLease, leaseDetail, leaseDisclosure, listLeases, modifyLease, recordVariablePayment, runLeases, saveLease, undoLeaseStart,
} from '@/lib/server/services/leases';

// Leases, as the lessee keeps them (lib/server/services/leases.ts): the list
// on a date, one lease's schedule, the disclosures; entering, starting and
// undoing the start of a lease, and bringing the leases up to a date.

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a yyyy-mm-dd date.');
const today = () => new Date().toISOString().slice(0, 10);

export const GET = route(async ({ orgId, req }) => {
  const q = query(req, z.object({
    view: z.enum(['list', 'detail', 'disclosure']).default('list'),
    role: z.enum(['lessee', 'lessor']).default('lessee'),
    id: z.coerce.number().int().positive().optional(),
    asOf: ymd.optional(),
    from: ymd.optional(),
  }));
  const asOf = q.asOf ?? today();
  switch (q.view) {
    case 'detail': return leaseDetail(db, orgId, q.id ?? 0);
    case 'disclosure': return leaseDisclosure(db, orgId, asOf, q.from);
    default: return { asOf, role: q.role, leases: await listLeases(db, orgId, asOf, q.role) };
  }
}, { permission: { module: 'accountant', action: 'view' } });

const Lease = z.object({
  branchId: z.coerce.number().int().positive(),
  name: z.string().trim().min(1).max(150),
  lessorId: z.coerce.number().int().positive(),
  standard: z.enum(['ifrs16', 'asc842', 'aspe']),
  classification: z.enum(['finance', 'operating', 'short_term', 'low_value']),
  commencement: ymd,
  termMonths: z.coerce.number().int(),
  paymentPaise: z.number().int(),
  frequency: z.enum(['monthly', 'quarterly', 'annual']),
  timing: z.enum(['advance', 'arrears']),
  ratePct: z.coerce.number(),
  taxRatePct: z.coerce.number().nullish(),
  notes: z.string().trim().max(500).nullish(),
  // Migration 152: the role, a lessee's commencement amounts, a lessor's residual and the asset leased out.
  role: z.enum(['lessee', 'lessor']).default('lessee'),
  idcPaise: z.number().int().nonnegative().optional(), prepaidPaise: z.number().int().nonnegative().optional(), incentivePaise: z.number().int().nonnegative().optional(),
  residualPaise: z.number().int().nonnegative().optional(), derecognizeAccountId: z.coerce.number().int().positive().nullish(), carryingAmountPaise: z.number().int().nonnegative().optional(),
});

const Input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('save'), id: z.coerce.number().int().positive().optional(), lease: Lease }),
  z.object({ action: z.literal('activate'), id: z.coerce.number().int().positive() }),
  z.object({ action: z.literal('undo'), id: z.coerce.number().int().positive(), reason: z.string().trim().max(300).nullish() }),
  z.object({ action: z.literal('delete'), id: z.coerce.number().int().positive() }),
  z.object({ action: z.literal('run'), through: ymd, id: z.coerce.number().int().positive().optional() }),
  z.object({ action: z.literal('modify'), id: z.coerce.number().int().positive(), effectiveDate: ymd, paymentPaise: z.number().int().positive(), termMonths: z.coerce.number().int().positive(), ratePct: z.coerce.number(), reason: z.string().trim().max(300) }),
  z.object({ action: z.literal('variable'), id: z.coerce.number().int().positive(), date: ymd, amountPaise: z.number().int().positive(), description: z.string().trim().max(300) }),
]);

export const POST = route(async ({ orgId, user, req }) => {
  const input = await body(req, Input);
  const audit = (trx: Parameters<typeof logAudit>[0]['trx'], action: 'create' | 'update' | 'delete', id: number | null, label: string, detail: string) => logAudit({
    trx, orgId, actorUserId: user.userId, actorName: user.name, action, targetType: 'lease', targetId: id ?? orgId, targetLabel: label, detail, ...auditMeta(req),
  });
  return transaction(async (trx) => {
    switch (input.action) {
      case 'save': {
        const id = await saveLease(trx, orgId, user.userId, input.lease, input.id);
        await audit(trx, input.id ? 'update' : 'create', id, input.lease.name, `${input.id ? 'Changed' : 'Entered'} lease ${input.lease.name}, from ${input.lease.commencement} for ${input.lease.termMonths} months`);
        return { id: String(id) };
      }
      case 'activate': {
        const r = await activateLease(trx, orgId, user.userId, input.id);
        await audit(trx, 'update', input.id, `Lease ${input.id}`, r.entryId ? 'Lease started: right-of-use asset and lease liability recognized' : 'Lease started (kept as rent)');
        return { entryId: r.entryId ? String(r.entryId) : null };
      }
      case 'undo': {
        await undoLeaseStart(trx, orgId, user.userId, input.id, input.reason);
        await audit(trx, 'update', input.id, `Lease ${input.id}`, `Start of the lease undone${input.reason ? `: ${input.reason}` : ''}`);
        return { ok: true };
      }
      case 'delete': {
        const r = await deleteLease(trx, orgId, input.id);
        await audit(trx, 'delete', input.id, r.name, `Deleted lease ${r.name}`);
        return { ok: true };
      }
      case 'run': {
        const r = await runLeases(trx, orgId, user.userId, input.through, input.id);
        if (r.bills.length || r.entries) await audit(trx, 'create', input.id ?? null, 'Leases', `Leases brought up to ${input.through}: ${r.bills.length} bill(s), ${r.entries} entr${r.entries === 1 ? 'y' : 'ies'}`);
        return r;
      }
      case 'modify': {
        const r = await modifyLease(trx, orgId, user.userId, input.id, input);
        await audit(trx, 'update', input.id, `Lease ${input.id}`, `Lease modified from ${input.effectiveDate}: ${input.reason}; liability ${(r.liabilityBeforePaise / 100).toFixed(2)} to ${(r.liabilityAfterPaise / 100).toFixed(2)}`);
        return { ...r, entryId: r.entryId ? String(r.entryId) : null };
      }
      case 'variable': {
        const r = await recordVariablePayment(trx, orgId, user.userId, input.id, input);
        await audit(trx, 'create', input.id, `Lease ${input.id}`, `Variable lease payment ${(input.amountPaise / 100).toFixed(2)} on ${input.date}: ${input.description} (${r.number})`);
        return { id: String(r.id), number: r.number };
      }
    }
  });
}, { permission: { module: 'accountant', action: 'create' } });
