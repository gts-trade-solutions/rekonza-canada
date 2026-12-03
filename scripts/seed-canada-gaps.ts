// Give the Canadian demo company (scripts/seed-canada.ts) the records of the
// checklist's remaining gaps, each part only once:
//
//   claims   Marc Tremblay's client lunch in Montreal (GST and QST on the
//            receipt), approved, waiting for the 3 December pay run; Emily
//            Wong's mileage and parking in Vancouver, waiting for approval
//   employer taxes   workers' compensation rates (CNESST 1.69% in Quebec,
//            WSIB 1.30% in Ontario, WorkSafeBC 0.95% in BC); July to October
//            posted; Quebec's contributions for July to September paid.
//            Payroll is under every health tax exemption, so the HSF, CNT
//            and the boards' premiums are what it owes.
//
// The claims are in no pay run yet, and the employer taxes post to their own
// accounts, so the returns and pay runs the earlier browser tests check do not
// change.
//
//   npx tsx --conditions=react-server --env-file=.env.local scripts/seed-canada-gaps.ts

import { db, transaction } from '../lib/server/db';
import { withOrgMoney } from '../lib/server/money-context';
import { reviewClaim, saveClaim } from '../lib/server/payroll/claims';
import { DEFAULT_SETTINGS, employerTaxYear, payEmployerTax, postEmployerTaxMonth, setEmployerTaxSettings } from '../lib/server/payroll/canada-employer-taxes';

const COMPANY = 'Maple Leaf Auto Parts Inc.';

async function main() {
  const org = await db.selectFrom('organizations').select(['id']).where('name', '=', COMPANY).where('country', '=', 'CA').executeTakeFirst();
  if (!org) throw new Error(`${COMPANY} is not here: run scripts/seed-canada.ts first.`);
  const orgId = Number(org.id);
  await withOrgMoney(orgId, () => transaction(async (trx) => {
    const admin = await trx.selectFrom('users').select('id').where('org_id', '=', orgId).where('role', '=', 'admin').orderBy('id').executeTakeFirstOrThrow();
    const employee = async (code: string) => (await trx.selectFrom('employees').select('id').where('org_id', '=', orgId).where('code', '=', code).executeTakeFirstOrThrow()).id;

    // ── Expense claims ──
    if (!(await trx.selectFrom('reimbursement_claims').select('id').where('org_id', '=', orgId).executeTakeFirst())) {
      const lunch = await saveClaim(trx, orgId, admin.id, {
        employeeId: await employee('MLA-02'), claimDate: '2026-11-26', category: 'Meals and entertainment', description: 'Lunch with Garage Laval, new parts account',
        amountPaise: 86_23, province: 'QC', gstPaise: 3_75, qstPaise: 7_48,
      });
      await reviewClaim(trx, orgId, admin.id, lunch, { approve: true });
      await saveClaim(trx, orgId, admin.id, {
        employeeId: await employee('MLA-04'), claimDate: '2026-11-28', category: 'Mileage and parking', description: 'Parking at the Burnaby trade show',
        amountPaise: 28_00, province: 'BC', gstPaise: 1_25,
      });
      console.log(`${COMPANY}: two expense claims added.`);
    }

    // ── Employer payroll taxes ──
    if (!(await trx.selectFrom('ca_employer_tax_accruals').select('id').where('org_id', '=', orgId).executeTakeFirst())) {
      await setEmployerTaxSettings(trx, orgId, admin.id, { ...DEFAULT_SETTINGS, wcb: { QC: { ratePct: 1.69 }, ON: { ratePct: 1.3, maxCents: 117_000_00 }, BC: { ratePct: 0.95, maxCents: 121_500_00 } } });
      for (const period of ['2026-07', '2026-08', '2026-09', '2026-10']) await postEmployerTaxMonth(trx, orgId, admin.id, period);
      const y = await employerTaxYear(trx, orgId, 2026);
      const q3 = y.months.filter((m) => ['2026-07', '2026-08', '2026-09'].includes(m.period)).reduce((t, m) => t + m.amounts.hsf + m.amounts.cnt + m.amounts.wsdrf, 0);
      const bank = await trx.selectFrom('bank_accounts').select('id').where('org_id', '=', orgId).where('kind', '=', 'bank').orderBy('id').executeTakeFirstOrThrow();
      if (q3 > 0) await payEmployerTax(trx, orgId, admin.id, { liability: 'quebec', amountPaise: q3, paidOn: '2026-10-15', bankAccountId: bank.id, reference: 'RQ-2026-09', note: 'HSF and CNT, July to September, with the September source deductions' });
      console.log(`${COMPANY}: employer taxes posted for July to October.`);
    }
  }));
}

main().then(() => db.destroy()).catch(async (e) => { console.error(e); await db.destroy(); process.exit(1); });
