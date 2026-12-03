import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, badRequest } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import {
  businessNumberProblem, isProvince, normaliseBusinessNumber, normalisePostalCode, postalCodeProblem,
  provinceName, provincialRegistrationProblem, provincialTaxName,
} from '@/lib/tax/canada';
import { taxProfile } from '@/lib/server/services/tax-profile';

// A Canadian company's sales tax registrations (migration 140): its GST/HST
// number and province (on its main branch, where an Indian company keeps its
// GSTIN and state), its GST/HST reporting period, and the provinces whose PST,
// RST or QST it is registered to collect. Without a GST/HST number it is not
// registered — a small supplier — and charges no GST/HST.

async function current(orgId: number) {
  const profile = await taxProfile(db, orgId);
  const branch = await db.selectFrom('branches').select(['id', 'gstin', 'state_code', 'pincode', 'city', 'address'])
    .where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirst();
  return {
    country: profile.country,
    businessNumber: branch?.gstin ?? null,
    province: branch?.state_code ?? null,
    postalCode: branch?.pincode ?? null,
    city: branch?.city ?? null,
    address: branch?.address ?? null,
    gstRegistered: profile.gstRegistered,
    filingFrequency: profile.filingFrequency,
    provincialRegistrations: profile.provincialRegistrations,
  };
}

export const GET = route(async ({ orgId }) => current(orgId), { permission: { module: 'settings', action: 'view' } });

const Input = z.object({
  businessNumber: z.string().trim().max(20).nullish(),
  province: z.string().trim().length(2),
  postalCode: z.string().trim().max(10).nullish(),
  city: z.string().trim().max(60).nullish(),
  address: z.string().trim().max(500).nullish(),
  filingFrequency: z.enum(['monthly', 'quarterly', 'annual']),
  provincialRegistrations: z.record(z.string(), z.string().trim().max(30)).default({}),
});

export const POST = route(async ({ orgId, user, req }) => {
  const input = await body(req, Input);
  const before = await current(orgId);
  if (before.country !== 'CA') throw badRequest('These are a Canadian company\'s registrations; an Indian company sets its GST under Statutory.');
  if (!isProvince(input.province)) throw badRequest('Choose the province or territory the business is in.');
  const bn = normaliseBusinessNumber(input.businessNumber);
  const bnProblem = businessNumberProblem(bn);
  if (bnProblem) throw badRequest(bnProblem);
  const pc = postalCodeProblem(input.postalCode);
  if (pc) throw badRequest(pc);
  const regs: Record<string, string> = {};
  for (const [prov, num] of Object.entries(input.provincialRegistrations)) {
    if (!num.trim()) continue;
    if (!provincialTaxName(prov)) throw badRequest(`${provinceName(prov) || prov} has no provincial sales tax to register for.`);
    const p = provincialRegistrationProblem(prov, num);
    if (p) throw badRequest(p);
    regs[prov] = num.trim().toUpperCase();
  }
  if (bn) {
    const taken = await db.selectFrom('branches').select(['org_id']).where('gstin', '=', bn).where('org_id', '<>', orgId).executeTakeFirst();
    if (taken) throw badRequest('That GST/HST number is already registered to another company here.');
  }

  await transaction(async (trx) => {
    const branch = await trx.selectFrom('branches').select(['id']).where('org_id', '=', orgId)
      .orderBy('is_primary', 'desc').orderBy('id').executeTakeFirstOrThrow();
    await trx.updateTable('branches').set({
      gstin: bn, state_code: input.province, pincode: normalisePostalCode(input.postalCode),
      city: input.city ?? null, address: input.address ?? null,
    }).where('id', '=', branch.id).execute();
    await trx.updateTable('organizations').set({
      gst_registration_type: bn ? 'regular' : 'unregistered',
      gst_filing_frequency: input.filingFrequency,
      provincial_registrations: Object.keys(regs).length ? JSON.stringify(regs) : null,
    }).where('id', '=', orgId).execute();
    await logAudit({
      trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'update',
      targetType: 'organization', targetId: orgId, targetLabel: 'Sales tax registrations',
      detail: `GST/HST ${bn ?? 'not registered'}, ${provinceName(input.province)}, ${input.filingFrequency} returns` +
        (Object.keys(regs).length ? `; ${Object.entries(regs).map(([p, n]) => `${provincialTaxName(p)} (${p}) ${n}`).join(', ')}` : ''),
      payload: { before, after: { businessNumber: bn, province: input.province, filingFrequency: input.filingFrequency, provincialRegistrations: regs } },
      ...auditMeta(req),
    });
  });
  return current(orgId);
}, { permission: { module: 'settings', action: 'edit' } });
