import { db } from '@/lib/server/db';
import { route, asId } from '@/lib/server/http';
import { allowedBranchIds } from '@/lib/server/auth/branches';
import { trialState } from '@/lib/server/trial';

/**
 * Who am I, and what may I act on?
 *
 * The client bootstraps from this on load. It returns the branches the user can
 * raise documents for, so the branch switcher never offers one the server would
 * refuse.
 */
export const GET = route(async ({ user }) => {
  const [org, branches] = await Promise.all([
    db.selectFrom('organizations').selectAll().where('id', '=', user.orgId).executeTakeFirst(),
    db
      .selectFrom('branches')
      .select(['id', 'name', 'gstin', 'state_code', 'address', 'is_primary'])
      .where('org_id', '=', user.orgId)
      .where('is_active', '=', 1)
      .orderBy('is_primary', 'desc')
      .orderBy('name')
      .execute(),
  ]);

  // The same rule the API enforces on every request, so the switcher never
  // offers a branch the server would refuse.
  const allowedIds = await allowedBranchIds(user);
  // The branch the screens act in. A user with no home branch ("Primary" in
  // Settings → Users) and none chosen this session works in the company's
  // primary branch, as the server already treats them: left empty, a screen
  // sent no branch and was told "That branch does not exist".
  const allowedList = branches.filter((b) => allowedIds.has(b.id));
  const fallback = (allowedList.find((b) => b.is_primary) ?? allowedList[0])?.id ?? null;
  const active = user.activeBranchId && allowedIds.has(user.activeBranchId) ? user.activeBranchId
    : user.homeBranchId && allowedIds.has(user.homeBranchId) ? user.homeBranchId
    : fallback;

  return {
    user: {
      id: asId(user.userId),
      name: user.name,
      email: user.email,
      role: user.role,
      branchId: user.homeBranchId ? asId(user.homeBranchId) : null,
      activeBranchId: active ? asId(active) : null,
      mfaSetupRequired: !!user.mfaSetupRequired,
      passwordChangeRequired: !!user.passwordChangeRequired,
      /** A custom role's grants; null means the built-in role's. */
      permissions: user.permissions ?? null,
      customRoleName: user.customRoleName ?? null,
      /** Sees every record of the company (an admin, or ticked by one); otherwise only their own (own-records.ts). */
      seesAll: user.role === 'admin' || !!user.seesAll,
    },
    org: org && {
      id: asId(org.id),
      name: org.name,
      pan: org.pan,
      gstRegistrationType: org.gst_registration_type,
      aatoAbove5Cr: !!org.aato_above_5cr,
      fiscalYearStartMonth: org.fiscal_year_start_month,
      baseCurrency: org.base_currency,
      // India or Canada (migration 140): which taxes, screens and returns the company has.
      country: org.country === 'CA' ? 'CA' : 'IN',
      // A business, or a not-for-profit with funds and donation receipts (migration 168); and its clock (migration 161).
      sector: org.sector ?? 'business',
      timezone: org.timezone,
      address: org.address,
      email: org.email,
      phone: org.phone,
      onboarded: !!org.onboarded_at,
      // The app says different things on a demo book than on a real one.
      isDemo: !!org.is_demo,
      // On trial (migration 160): until when, and whether it is over (then read-only).
      trial: trialState(org.trial_until ? String(org.trial_until).slice(0, 10) : null),
    },
    // Admins work in every branch; others in their grants, or their home branch.
    branches: branches
      .filter((b) => allowedIds.has(b.id))
      .map((b) => ({
        id: asId(b.id),
        name: b.name,
        gstin: b.gstin,
        stateCode: b.state_code,
        address: b.address,
        isPrimary: !!b.is_primary,
      })),
  };
}, { duringMfaSetup: true });
