import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, query, badRequest } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import {
  caRunDetail, createCaEmployee, deleteCaRun, listCaEmployees, listCaRuns, payCaRun, postCaRun, prepareCaRun, recordOfEmployment,
  recordRemittance, remittancesDue, reopenCaRun, rl1Slips, t4Slips, updateCaEmployee,
} from '@/lib/server/payroll/canada-payroll';
import { taxProfile } from '@/lib/server/services/tax-profile';
import { employerTaxYear, payEmployerTax, postEmployerTaxMonth, setEmployerTaxSettings, unpostEmployerTaxMonth } from '@/lib/server/payroll/canada-employer-taxes';
import { getEfileSettings, nr4File, roeFile, setEfileSettings, t4File, t5018File } from '@/lib/server/payroll/canada-efile';

// A Canadian company's payroll (lib/server/payroll/canada-payroll.ts): its
// employees, its pay runs, what is remitted to the CRA and Revenu Québec, the
// year's T4 slips and an employee's Record of Employment.

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const frequency = z.enum(['weekly', 'biweekly', 'semimonthly', 'monthly']);
const money = z.number().int().min(0);

export const GET = route(async ({ orgId, req }) => {
  const q = query(req, z.object({
    view: z.enum(['runs', 'run', 'employees', 'remittances', 't4', 'rl1', 'roe', 'employer-taxes', 'efile-settings']).default('runs'),
    id: z.coerce.number().int().positive().optional(),
    year: z.coerce.number().int().min(2000).max(2100).optional(),
  }));
  if ((await taxProfile(db, orgId)).country !== 'CA') {
    throw badRequest('Canadian payroll is for a company in Canada. An Indian company runs its payroll under Payroll.');
  }
  const year = q.year ?? new Date().getFullYear();
  switch (q.view) {
    case 'run': if (!q.id) throw badRequest('Say which pay run.'); return caRunDetail(db, orgId, q.id);
    case 'employees': return { employees: await listCaEmployees(db, orgId) };
    case 'remittances': return { year, remittances: await remittancesDue(db, orgId, year) };
    case 't4': return t4Slips(db, orgId, year);
    case 'rl1': return rl1Slips(db, orgId, year);
    // Employer health taxes, Quebec contributions and workers' compensation (migration 150).
    case 'employer-taxes': return employerTaxYear(db, orgId, year);
    case 'roe': if (!q.id) throw badRequest('Say which employee.'); return recordOfEmployment(db, orgId, q.id);
    // Who the CRA and Service Canada call about the XML files, and the program accounts they are filed under.
    case 'efile-settings': return getEfileSettings(db, orgId);
    default: return { runs: await listCaRuns(db, orgId) };
  }
}, { permission: { module: 'payroll', action: 'view' } });

const Employee = z.object({
  branchId: z.coerce.number().int().positive(),
  code: z.string().trim().min(1).max(20),
  name: z.string().trim().min(2).max(150),
  email: z.string().trim().email().max(150).nullish().or(z.literal('').transform(() => null)),
  dateOfBirth: ymd.nullish(),
  dateOfJoining: ymd,
  dateOfLeaving: ymd.nullish(),
  designation: z.string().trim().max(100).nullish(),
  department: z.string().trim().max(100).nullish(),
  costCentreId: z.coerce.number().int().positive().nullish(),
  province: z.string().trim().length(2).nullish(),
  sin: z.string().trim().max(15).nullish(),
  payFrequency: frequency,
  payType: z.enum(['salary', 'hourly']),
  annualSalaryPaise: money.nullish(),
  hourlyRatePaise: money.nullish(),
  hoursPerPeriod: z.number().min(0).max(400).nullish(),
  vacationPct: z.number().min(0).max(20).optional(),
  td1FederalPaise: money.nullish(),
  td1ProvincialPaise: money.nullish(),
  extraTaxPaise: money.optional(),
  cppExempt: z.boolean().optional(),
  eiExempt: z.boolean().optional(),
  roeReason: z.string().trim().length(1).nullish(),
  td1xIncomePaise: money.nullish(),
  td1xExpensesPaise: money.nullish(),
  home: z.object({
    line1: z.string().trim().max(120).nullish(), line2: z.string().trim().max(120).nullish(), city: z.string().trim().max(60).nullish(),
    province: z.string().trim().max(2).nullish(), postalCode: z.string().trim().max(12).nullish(), country: z.string().trim().max(3).nullish(),
  }).nullish(),
});

const LineInput = z.object({
  hours: z.number().min(0).max(400).optional(),
  overtimePaise: money.optional(),
  bonusPaise: money.optional(),
  otherTaxablePaise: money.optional(),
  preTaxPaise: money.optional(),
  otherDeductionsPaise: money.optional(),
  notes: z.string().trim().max(300).nullish(),
});

const Input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('employee'), id: z.coerce.number().int().positive().optional(), employee: Employee }),
  z.object({
    action: z.literal('prepare'), runId: z.coerce.number().int().positive().optional(), frequency, payDate: ymd,
    periodStart: ymd.optional(), periodEnd: ymd.optional(), branchId: z.coerce.number().int().positive().optional(),
    inputs: z.record(z.string(), LineInput).optional(),
  }),
  z.object({ action: z.literal('post'), runId: z.coerce.number().int().positive() }),
  z.object({ action: z.literal('pay'), runId: z.coerce.number().int().positive(), bankAccountId: z.coerce.number().int().positive(), date: ymd }),
  z.object({ action: z.literal('reopen'), runId: z.coerce.number().int().positive(), reason: z.string().trim().min(3).max(300) }),
  z.object({ action: z.literal('delete'), runId: z.coerce.number().int().positive() }),
  z.object({
    action: z.literal('remit'), authority: z.enum(['CRA', 'RQ']), period: z.string().regex(/^\d{4}-\d{2}$/),
    bankAccountId: z.coerce.number().int().positive(), paidOn: ymd, reference: z.string().trim().max(60).nullish(),
  }),
  // Employer payroll taxes (migration 150): the settings, a month posted or taken back, a payment.
  z.object({
    action: z.literal('employer-tax-settings'),
    settings: z.object({
      hsfSector: z.enum(['other', 'primary']),
      exemptions: z.object({ on: z.number().int().nonnegative().nullish(), bc: z.number().int().nonnegative().nullish(), mb: z.number().int().nonnegative().nullish(), nl: z.number().int().nonnegative().nullish() }),
      wcb: z.record(z.string().regex(/^[A-Z]{2}$/), z.object({ ratePct: z.number().min(0).max(20), maxCents: z.number().int().positive().nullish() })),
      wsdrfTraining: z.record(z.string().regex(/^\d{4}$/), z.number().int().nonnegative()),
    }),
  }),
  z.object({ action: z.literal('employer-tax-post'), period: z.string().regex(/^\d{4}-\d{2}$/) }),
  // The XML files for the CRA and Service Canada, and who they name as contact.
  z.object({
    action: z.literal('efile-settings'),
    settings: z.object({
      contactName: z.string().trim().max(60), phone: z.string().trim().max(25), extension: z.string().trim().max(8), email: z.string().trim().max(120),
      language: z.enum(['E', 'F']), dentalCode: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]),
      payrollAccount: z.string().trim().max(15).nullish().transform((v) => v || null),
      constructionAccount: z.string().trim().max(15).nullish().transform((v) => v || null),
    }),
  }),
  z.object({
    action: z.literal('efile'), kind: z.enum(['t4', 't5018', 'nr4', 'roe']),
    year: z.number().int().min(2000).max(2100).optional(),
    employeeIds: z.array(z.coerce.number().int().positive()).max(200).optional(),
    issue: z.enum(['D', 'S']).optional(),
  }),
  z.object({ action: z.literal('employer-tax-unpost'), period: z.string().regex(/^\d{4}-\d{2}$/) }),
  z.object({
    action: z.literal('employer-tax-pay'), liability: z.enum(['eht', 'quebec', 'wcb']), amountPaise: z.number().int().positive(),
    paidOn: ymd, bankAccountId: z.coerce.number().int().positive(), reference: z.string().trim().max(60).nullish(), note: z.string().max(300).nullish(),
  }),
]);

export const POST = route(async ({ orgId, user, req }) => {
  const input = await body(req, Input);
  const audit = (trx: Parameters<typeof logAudit>[0]['trx'], action: 'create' | 'update' | 'void', targetId: number, label: string, detail: string) => logAudit({
    trx, orgId, actorUserId: user.userId, actorName: user.name, action, targetType: 'payroll', targetId, targetLabel: label, detail, ...auditMeta(req),
  });
  return transaction(async (trx) => {
    switch (input.action) {
      case 'employee': {
        const e = { ...input.employee, email: input.employee.email ?? null };
        const id = input.id ?? await createCaEmployee(trx, orgId, e);
        if (input.id) await updateCaEmployee(trx, orgId, input.id, e);
        await audit(trx, input.id ? 'update' : 'create', id, e.name, `${input.id ? 'Changed' : 'Added'} ${e.name} (${e.code}) on the Canadian payroll`);
        return { id: String(id) };
      }
      case 'prepare': {
        const inputs = input.inputs ? Object.fromEntries(Object.entries(input.inputs).map(([k, v]) => [Number(k), v])) : undefined;
        const r = await prepareCaRun(trx, orgId, user.userId, { ...input, inputs });
        await audit(trx, input.runId ? 'update' : 'create', r.runId, `Pay run ${input.payDate}`, `Pay run for ${input.frequency} pay, paid ${input.payDate}, ${input.runId ? 'worked out again' : 'prepared'}`);
        return { id: String(r.runId), notes: r.notes };
      }
      case 'post': {
        const entry = await postCaRun(trx, orgId, user.userId, input.runId);
        await audit(trx, 'update', input.runId, `Pay run ${input.runId}`, `Pay run posted (entry ${entry})`);
        return { journalEntryId: String(entry) };
      }
      case 'pay': {
        const entry = await payCaRun(trx, orgId, user.userId, input.runId, { bankAccountId: input.bankAccountId, date: input.date });
        await audit(trx, 'update', input.runId, `Pay run ${input.runId}`, `Net pay paid on ${input.date} (entry ${entry})`);
        return { journalEntryId: String(entry) };
      }
      case 'reopen': {
        await reopenCaRun(trx, orgId, user.userId, input.runId, input.reason);
        await audit(trx, 'void', input.runId, `Pay run ${input.runId}`, `Pay run reopened: ${input.reason}`);
        return { ok: true };
      }
      case 'delete': {
        await deleteCaRun(trx, orgId, input.runId);
        await audit(trx, 'void', input.runId, `Pay run ${input.runId}`, 'Draft pay run deleted');
        return { ok: true };
      }
      case 'remit': {
        const id = await recordRemittance(trx, orgId, user.userId, input);
        await audit(trx, 'create', id, `Remittance ${input.period}`, `Source deductions for ${input.period} remitted to ${input.authority === 'CRA' ? 'the CRA' : 'Revenu Québec'} on ${input.paidOn}`);
        return { id: String(id) };
      }
      case 'efile-settings': {
        const s = await setEfileSettings(trx, orgId, user.userId, input.settings);
        await audit(trx, 'update', orgId, 'E-file settings', `E-file contact ${s.contactName || '(none)'}; payroll account ${s.payrollAccount ?? s.defaults.payrollAccount ?? '(none)'}`);
        return s;
      }
      case 'efile': {
        const year = input.year ?? new Date().getFullYear() - 1;
        const file = input.kind === 't4' ? await t4File(trx, orgId, year)
          : input.kind === 't5018' ? await t5018File(trx, orgId, year)
          : input.kind === 'nr4' ? await nr4File(trx, orgId, year)
          : await roeFile(trx, orgId, input.employeeIds ?? [], input.issue ?? 'D');
        // The files carry people's SINs in full: who made one is recorded.
        await logAudit({
          trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'export', targetType: 'payroll', targetId: orgId,
          targetLabel: file.fileName, detail: `${input.kind.toUpperCase()} XML file made (${file.count} ${input.kind === 'roe' ? 'record' : 'slip'}${file.count === 1 ? '' : 's'})`, ...auditMeta(req),
        });
        return file;
      }
      case 'employer-tax-settings': {
        const s = await setEmployerTaxSettings(trx, orgId, user.userId, input.settings);
        await audit(trx, 'update', orgId, 'Employer payroll taxes', `Employer tax settings: HSF sector ${s.hsfSector}; workers' compensation in ${Object.keys(s.wcb).join(', ') || 'no province'}`);
        return s;
      }
      case 'employer-tax-post': {
        const r = await postEmployerTaxMonth(trx, orgId, user.userId, input.period);
        await audit(trx, 'create', r.entryId, `Employer taxes ${input.period}`, `Employer payroll taxes for ${input.period} posted: ${(r.totalPaise / 100).toFixed(2)}`);
        return { entryId: String(r.entryId), totalPaise: r.totalPaise };
      }
      case 'employer-tax-unpost': {
        await unpostEmployerTaxMonth(trx, orgId, user.userId, input.period);
        await audit(trx, 'void', orgId, `Employer taxes ${input.period}`, `Employer payroll taxes for ${input.period} taken back`);
        return { ok: true };
      }
      case 'employer-tax-pay': {
        const r = await payEmployerTax(trx, orgId, user.userId, input);
        await audit(trx, 'create', r.id, 'Employer tax payment', `${input.liability} employer tax paid: ${(input.amountPaise / 100).toFixed(2)} on ${input.paidOn}`);
        return { id: String(r.id) };
      }
    }
  });
}, { permission: { module: 'payroll', action: 'create' } });
