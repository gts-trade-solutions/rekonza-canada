// Give the Canadian demo company (scripts/seed-canada.ts) a payroll: five
// employees in Ontario, Quebec and British Columbia, salaried and hourly, one
// who left in October; ten pay runs every two weeks from July to November
// 2026, posted and paid; and the source deductions remitted to the CRA and
// Revenu Québec for July to October (November's are due on 15 December).
//
//   npx tsx --conditions=react-server --env-file=.env.local scripts/seed-canada-payroll.ts
//
// Everything goes through the payroll service, so every deduction is worked
// out as a pay run on the screen would work it out. Runs once: a company that
// already has a Canadian payroll is left as it is.

import { db, transaction } from '../lib/server/db';
import { createCaEmployee, payCaRun, postCaRun, prepareCaRun, recordRemittance } from '../lib/server/payroll/canada-payroll';
import { nextPeriod } from '../lib/payroll/canada';

const COMPANY = 'Maple Leaf Auto Parts Inc.';

/** A demo SIN: eight digits and the Luhn check digit that makes them valid. */
function sin(base8: string): string {
  for (let d = 0; d <= 9; d++) {
    const v = base8 + d;
    let sum = 0;
    for (let k = 0; k < 9; k++) { let x = Number(v[k]); if (k % 2 === 1) { x *= 2; if (x > 9) x -= 9; } sum += x; }
    if (sum % 10 === 0) return v;
  }
  throw new Error('no check digit');
}

async function main() {
  const org = await db.selectFrom('organizations').select(['id']).where('name', '=', COMPANY).where('country', '=', 'CA').executeTakeFirst();
  if (!org) throw new Error(`${COMPANY} is not here: run scripts/seed-canada.ts first.`);
  const orgId = Number(org.id);
  const has = await db.selectFrom('employees').select('id').where('org_id', '=', orgId).where('ca_pay_frequency', 'is not', null).executeTakeFirst();
  if (has) { console.log(`${COMPANY} already has a payroll; nothing to do.`); return; }

  await transaction(async (trx) => {
    const branch = await trx.selectFrom('branches').select('id').where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirstOrThrow();
    const bank = await trx.selectFrom('bank_accounts').select('id').where('org_id', '=', orgId).where('kind', '=', 'bank').orderBy('id').executeTakeFirstOrThrow();
    const base = { branchId: branch.id, payFrequency: 'biweekly' as const };
    await createCaEmployee(trx, orgId, { ...base, code: 'MLA-01', name: 'Sarah Chen', designation: 'Operations Manager', province: 'ON', sin: sin('72741234'), dateOfJoining: '2023-03-06', payType: 'salary', annualSalaryPaise: 68_000_00 });
    await createCaEmployee(trx, orgId, { ...base, code: 'MLA-02', name: 'Marc Tremblay', designation: 'Sales Representative, Quebec', province: 'QC', sin: sin('13956207'), dateOfJoining: '2024-01-15', payType: 'salary', annualSalaryPaise: 58_000_00 });
    await createCaEmployee(trx, orgId, { ...base, code: 'MLA-03', name: 'Jordan Smith', designation: 'Warehouse Associate', province: 'ON', sin: sin('52018436'), dateOfJoining: '2025-05-20', payType: 'hourly', hourlyRatePaise: 24_00, hoursPerPeriod: 80, vacationPct: 4 });
    await createCaEmployee(trx, orgId, { ...base, code: 'MLA-04', name: 'Emily Wong', designation: 'Account Manager, West', province: 'BC', sin: sin('70395128'), dateOfJoining: '2024-09-03', payType: 'salary', annualSalaryPaise: 72_000_00 });
    await createCaEmployee(trx, orgId, { ...base, code: 'MLA-05', name: 'Tom Baker', designation: 'Delivery Driver', province: 'ON', sin: sin('46213759'), dateOfJoining: '2025-02-10', dateOfLeaving: '2026-10-17', roeReason: 'E', payType: 'hourly', hourlyRatePaise: 21_00, hoursPerPeriod: 80, vacationPct: 4 });

    // Every two weeks, Sunday to Saturday, paid the Friday after.
    let period = { start: '2026-06-28', end: '2026-07-11' };
    for (let k = 0; k < 10; k++) {
      const payDate = new Date(Date.parse(`${period.end}T00:00:00Z`) + 6 * 86_400_000).toISOString().slice(0, 10);
      const { runId } = await prepareCaRun(trx, orgId, null, { frequency: 'biweekly', payDate, periodStart: period.start, periodEnd: period.end });
      await postCaRun(trx, orgId, null, runId);
      await payCaRun(trx, orgId, null, runId, { bankAccountId: bank.id, date: payDate });
      period = nextPeriod('biweekly', period.end);
    }
    for (const month of ['2026-07', '2026-08', '2026-09', '2026-10']) {
      const [y, m] = month.split('-').map(Number);
      const paidOn = new Date(Date.UTC(y, m, 10)).toISOString().slice(0, 10);
      await recordRemittance(trx, orgId, null, { authority: 'CRA', period: month, bankAccountId: bank.id, paidOn, reference: `CRA ${month}` });
      await recordRemittance(trx, orgId, null, { authority: 'RQ', period: month, bankAccountId: bank.id, paidOn, reference: `RQ ${month}` });
    }
  });
  console.log(`${COMPANY}: five employees, ten pay runs (July to November 2026) and four months of remittances.`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => db.destroy());
