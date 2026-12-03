import 'server-only';
// ─────────────────────────────────────────────────────────────────────────────
// The XML files for the CRA (T4, T5018, NR4, each with a T619 transmittal) and
// for Service Canada (Records of Employment), made from the slips the books
// already work out (canada-payroll.ts, reports/canada-t2.ts) and the people's
// details on file. The layouts are in lib/payroll/canada-efile.ts.
//
// Each file comes back with the problems that would stop it being accepted
// (a missing SIN, an address, the contact), so they can be put right before
// it is uploaded through the CRA's Internet file transfer or ROE Web.
// ─────────────────────────────────────────────────────────────────────────────
import type { Executor, Trx } from '../db';
import { badRequest } from '../http';
import { unseal } from '../crypto/fields';
import { taxProfile } from '../services/tax-profile';
import { t4Slips, recordOfEmployment } from './canada-payroll';
import { t5018Return, nr4Return } from '../reports/canada-t2';
import { countryAlpha3 } from '../../tax/canada-t2';
import {
  nr4Xml, roeXml, submissionRef, t4Xml, t5018Xml,
  type EfileAddress, type EfileFiler, type RoeXmlInput,
} from '../../payroll/canada-efile';

export interface EfileSettings {
  /** Who the CRA and Service Canada call about the files. */
  contactName: string; phone: string; extension: string; email: string;
  language: 'E' | 'F';
  /** T4 box 45: the dental coverage the employer offers (1 none … 5 payee and dependants). */
  dentalCode: 1 | 2 | 3 | 4 | 5;
  /** The payroll program account (RP) and the T5018 account (RZ); taken from the business number when not set. */
  payrollAccount: string | null;
  constructionAccount: string | null;
}

const SCOPE = 'efile';

async function primaryBranch(ex: Executor, orgId: number) {
  return ex.selectFrom('branches').select(['id', 'name', 'address', 'city', 'state_code', 'pincode', 'gstin'])
    .where('org_id', '=', orgId).orderBy('is_primary', 'desc').orderBy('id').executeTakeFirstOrThrow();
}

const bn9Of = (gstin: string | null | undefined) => (gstin && /^\d{9}/.test(gstin) ? gstin.slice(0, 9) : null);

export async function getEfileSettings(ex: Executor, orgId: number): Promise<EfileSettings & { defaults: { payrollAccount: string | null; constructionAccount: string | null } }> {
  const [row, org, branch] = await Promise.all([
    ex.selectFrom('settings').select('value').where('org_id', '=', orgId).where('scope', '=', SCOPE).where('setting_key', '=', 'settings').executeTakeFirst(),
    ex.selectFrom('organizations').select(['signatory_name', 'tds_rp_name', 'phone', 'email', 'print_language']).where('id', '=', orgId).executeTakeFirstOrThrow(),
    primaryBranch(ex, orgId),
  ]);
  const v = row ? (typeof row.value === 'string' ? JSON.parse(row.value) : row.value) as Partial<EfileSettings> : {};
  const bn9 = bn9Of(branch.gstin);
  const defaults = { payrollAccount: bn9 ? `${bn9}RP0001` : null, constructionAccount: bn9 ? `${bn9}RZ0001` : null };
  return {
    contactName: v.contactName ?? org.tds_rp_name ?? org.signatory_name ?? '',
    phone: v.phone ?? org.phone ?? '',
    extension: v.extension ?? '',
    email: v.email ?? org.email ?? '',
    language: v.language ?? (org.print_language === 'fr' ? 'F' : 'E'),
    dentalCode: v.dentalCode ?? 1,
    payrollAccount: v.payrollAccount ?? null,
    constructionAccount: v.constructionAccount ?? null,
    defaults,
  };
}

export async function setEfileSettings(trx: Trx, orgId: number, userId: number | null, s: EfileSettings) {
  if (s.language !== 'E' && s.language !== 'F') throw badRequest('The language of the files is E (English) or F (French).');
  if (![1, 2, 3, 4, 5].includes(s.dentalCode)) throw badRequest('The dental benefits code (T4 box 45) is 1 to 5.');
  for (const [acct, prog, what] of [[s.payrollAccount, 'RP', 'payroll'], [s.constructionAccount, 'RZ', 'T5018']] as const) {
    if (acct && !new RegExp(`^\\d{9}${prog}\\d{4}$`).test(acct.toUpperCase())) throw badRequest(`The ${what} account is nine digits, ${prog}, then four digits (like 123456789${prog}0001).`);
  }
  const value = JSON.stringify({ ...s, payrollAccount: s.payrollAccount?.toUpperCase() || null, constructionAccount: s.constructionAccount?.toUpperCase() || null });
  await trx.insertInto('settings').values({ org_id: orgId, scope: SCOPE, setting_key: 'settings', value, updated_by_user_id: userId })
    .onDuplicateKeyUpdate({ value, updated_by_user_id: userId }).execute();
  return getEfileSettings(trx, orgId);
}

/** A free-text address: the first line is the street, the rest the second line. */
function lines(text: string | null | undefined): { line1: string | null; line2: string | null } {
  const parts = (text ?? '').split(/\r?\n|,(?=\s*(?:suite|unit|apt|floor|#))/i).map((x) => x.trim()).filter(Boolean);
  return { line1: parts[0] ?? null, line2: parts.slice(1).join(' ') || null };
}

async function filer(ex: Executor, orgId: number, s: EfileSettings): Promise<EfileFiler> {
  const org = await ex.selectFrom('organizations').select(['name', 'legal_name']).where('id', '=', orgId).executeTakeFirstOrThrow();
  const b = await primaryBranch(ex, orgId);
  return {
    name: org.legal_name || org.name,
    address: { ...lines(b.address), city: b.city, province: b.state_code, country: 'CAN', postalCode: b.pincode },
    contact: { name: s.contactName, phone: s.phone, extension: s.extension, email: s.email },
    language: s.language,
  };
}

async function canadian(ex: Executor, orgId: number) {
  if ((await taxProfile(ex, orgId)).country !== 'CA') throw badRequest('These files are for a Canadian company.');
}

const ref = (prefix: string, year: number) => submissionRef(`${prefix}${String(year).slice(2)}`, Date.now() % 1_679_616);

export interface EfileResult { fileName: string; mime: string; text: string; problems: string[]; count: number }

// ── T4 ───────────────────────────────────────────────────────────────────────

export async function t4File(ex: Executor, orgId: number, year: number): Promise<EfileResult> {
  await canadian(ex, orgId);
  const s = await getEfileSettings(ex, orgId);
  const r = await t4Slips(ex, orgId, year);
  const ids = r.slips.map((x) => Number(x.employeeId));
  const people = new Map((ids.length ? await ex.selectFrom('employees')
    .select(['id', 'sin', 'home_address_line1', 'home_address_line2', 'home_city', 'home_province', 'home_postal_code', 'home_country'])
    .where('org_id', '=', orgId).where('id', 'in', ids).execute() : []).map((e) => [String(e.id), e]));
  const bn = s.payrollAccount ?? s.defaults.payrollAccount ?? '';
  const outsideQc = r.slips.filter((x) => x.province !== 'QC');
  const out = t4Xml({
    year, bn, filer: await filer(ex, orgId, s), submissionRef: ref('T4', year),
    slips: r.slips.map((x) => {
      const e = people.get(x.employeeId);
      return {
        name: x.name, sin: unseal(e?.sin ?? null), employeeNumber: x.code, province: x.province,
        address: { line1: e?.home_address_line1, line2: e?.home_address_line2, city: e?.home_city, province: e?.home_province, postalCode: e?.home_postal_code, country: e?.home_country || 'CAN' },
        cppExempt: x.cppExempt, eiExempt: x.eiExempt,
        // Box 28's PPIP exemption is for Quebec employment only.
        ppipExempt: x.province === 'QC' ? x.eiExempt : null,
        dentalCode: s.dentalCode,
        box14: x.box14, box16: x.box16, box16A: x.box16A, box17: x.box17, box17A: x.box17A, box18: x.box18, box20: x.box20, box22: x.box22,
        box24: x.box24, box26: x.box26, box55: x.box55, box56: x.box56,
      };
    }),
    // The employer's CPP is the CRA's; a Quebec employer's QPP goes to Revenu Québec.
    employer: {
      cpp: outsideQc.reduce((t, x) => t + x.employerCppPaise - x.employerCpp2Paise, 0),
      cpp2: outsideQc.reduce((t, x) => t + x.employerCpp2Paise, 0),
      ei: r.slips.reduce((t, x) => t + x.employerEiPaise, 0),
    },
  });
  return { fileName: `T4-${year}-${bn.slice(0, 9) || 'BN'}.xml`, mime: 'application/xml', text: out.xml, problems: out.problems, count: r.slips.length };
}

// ── T5018 and NR4: the people paid ───────────────────────────────────────────

async function contactsById(ex: Executor, orgId: number, ids: number[]) {
  if (!ids.length) return new Map<string, never>();
  const rows = await ex.selectFrom('contacts')
    .select(['id', 'display_name', 'contact_type', 'first_name', 'last_name', 'gstin', 'ca_sin', 'ca_recipient_type', 'ca_foreign_tax_id', 'country',
      'billing_address', 'billing_city', 'billing_state', 'billing_pincode', 'billing_country', 'state_code'])
    .where('org_id', '=', orgId).where('id', 'in', ids).execute();
  return new Map(rows.map((c) => [String(c.id), c]));
}

function contactAddress(c: { billing_address: string | null; billing_city: string | null; billing_state: string | null; billing_pincode: string | null; billing_country: string | null; country: string | null; state_code: string }): EfileAddress {
  const country = countryAlpha3(c.billing_country || c.country || 'CA') || 'CAN';
  const state = (c.billing_state ?? '').trim();
  return {
    ...lines(c.billing_address), city: c.billing_city,
    // A province or state goes in as its two-letter code.
    province: state.length === 2 ? state.toUpperCase() : country === 'CAN' ? c.state_code : null,
    country, postalCode: c.billing_pincode,
  };
}

export async function t5018File(ex: Executor, orgId: number, year: number): Promise<EfileResult> {
  await canadian(ex, orgId);
  const s = await getEfileSettings(ex, orgId);
  const r = await t5018Return(ex, orgId, year);
  const reported = r.slips.filter((x) => x.reportable);
  const people = await contactsById(ex, orgId, reported.map((x) => Number(x.contactId)));
  const bn = s.constructionAccount ?? s.defaults.constructionAccount ?? '';
  const out = t5018Xml({
    periodEnd: r.period.to, bn, filer: await filer(ex, orgId, s), submissionRef: ref('T5', year),
    slips: reported.map((x) => {
      const c = people.get(x.contactId)!;
      const type = c.contact_type === 'individual' ? 1 : Number(c.ca_recipient_type) === 4 ? 4 : 3;
      return {
        recipientType: type as 1 | 3 | 4, name: c.display_name, firstName: c.first_name, lastName: c.last_name,
        sin: unseal(c.ca_sin), businessNumber: c.gstin, address: contactAddress(c), amountCents: x.box22,
      };
    }),
  });
  return { fileName: `T5018-${r.period.to}-${bn.slice(0, 9) || 'BN'}.xml`, mime: 'application/xml', text: out.xml, problems: out.problems, count: reported.length };
}

export async function nr4File(ex: Executor, orgId: number, year: number): Promise<EfileResult> {
  await canadian(ex, orgId);
  const s = await getEfileSettings(ex, orgId);
  const r = await nr4Return(ex, orgId, year);
  const people = await contactsById(ex, orgId, r.slips.map((x) => Number(x.contactId)));
  const out = nr4Xml({
    year, nrAccount: (r.nrAccount ?? '').toUpperCase(), filer: await filer(ex, orgId, s), submissionRef: ref('NR', year),
    slips: r.slips.map((x) => {
      const c = people.get(x.contactId)!;
      return {
        recipientType: x.recipientType ?? (c.contact_type === 'individual' ? 1 : 3), name: c.display_name, firstName: c.first_name, lastName: c.last_name,
        address: contactAddress(c), taxCountry: x.countryCode, foreignTaxId: c.ca_foreign_tax_id,
        incomeCode: x.incomeCode, grossCents: x.box16, taxCents: x.box17,
      };
    }),
  });
  return { fileName: `NR4-${year}-${r.nrAccount ?? 'NR'}.xml`, mime: 'application/xml', text: out.xml, problems: out.problems, count: r.slips.length };
}

// ── Records of Employment ────────────────────────────────────────────────────

/**
 * The ROE Web upload for some employees who have left: a draft (Issue D, to
 * check on ROE Web before it is issued) or for submission (S).
 */
export async function roeFile(ex: Executor, orgId: number, employeeIds: number[], issue: 'D' | 'S'): Promise<EfileResult> {
  await canadian(ex, orgId);
  if (!employeeIds.length) throw badRequest('Choose the employees to make Records of Employment for.');
  const s = await getEfileSettings(ex, orgId);
  const bn = s.payrollAccount ?? s.defaults.payrollAccount ?? '';
  const roes: RoeXmlInput[] = [];
  for (const id of employeeIds) {
    const r = await recordOfEmployment(ex, orgId, id);
    const e = await ex.selectFrom('employees')
      .select(['code', 'name', 'sin', 'designation', 'ca_vacation_pct', 'roe_reason',
        'home_address_line1', 'home_address_line2', 'home_city', 'home_province', 'home_postal_code', 'home_country'])
      .where('id', '=', id).where('org_id', '=', orgId).executeTakeFirstOrThrow();
    const vacationEachPay = Number(e.ca_vacation_pct) > 0;
    roes.push({
      payrollRef: e.code, bn15: bn, payPeriodType: r.block6PayPeriodType, sin: unseal(e.sin), name: e.name,
      address: { line1: e.home_address_line1, line2: e.home_address_line2, city: e.home_city, province: e.home_province, postalCode: e.home_postal_code, country: e.home_country || 'CAN' },
      firstDayWorked: r.block10FirstDayWorked, lastDayPaid: r.block11LastDayPaid, finalPeriodEnd: r.block12FinalPayPeriodEnding,
      occupation: e.designation, reason: e.roe_reason ?? '',
      insurableHours: r.block15ATotalInsurableHours, earningsCents: r.block15CEarningsByPeriod.map((p) => p.insurablePaise),
      vacation: vacationEachPay ? { code: 1 } : r.block17AVacationPay > 0 ? { code: 2, amountCents: r.block17AVacationPay } : null,
      contact: { name: s.contactName, phone: s.phone, extension: s.extension },
      language: s.language,
    });
  }
  const out = roeXml(roes, { issue, vendor: 'Race Innovations', product: 'Rekonza Books', version: '2026.12' });
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return { fileName: `ROE_${day}.BLK`, mime: 'application/xml', text: out.xml, problems: out.problems, count: roes.length };
}
