// ─────────────────────────────────────────────────────────────────────────────
// The government's XML files, made from the slips the books already work out.
//
//   * The CRA's information returns, each in one submission wrapped in a T619
//     transmittal: T4 (2026V4), T5018 (2026V3) and NR4 (2026V3), with the
//     2026V4 T619. Element names and order follow the CRA's "Filing
//     information returns electronically (T4/T5/T619) – XML specifications"
//     pages for 2026 (schema package xmlschm1-26-3). One return type to a
//     submission; empty optional tags are left out; the five XML entities are
//     escaped; amounts are dollars and cents with no commas.
//   * Service Canada's Record of Employment upload: a ROEHEADER file
//     (FileVersion W-2.0) of ROE elements B2 to B20, as in "ROE Web – User
//     requirements, Appendix D (XML)". It is uploaded to ROE Web with a .BLK
//     extension.
//
// What is not here: Revenu Québec's RL-1 XML. Revenu Québec publishes its
// layout only to certified software and gives each product an
// authorization number (RQ-YY-TT-NNN) after testing; the RL-1 slips are worked
// out in the books (canada-payroll.ts) for keying into Revenu Québec's own
// online service or certified software.
// ─────────────────────────────────────────────────────────────────────────────

type Leaf = string | number | null | undefined;
export interface XNode { tag: string; attrs?: Record<string, string>; text?: Leaf; children?: XNode[] }

/** An element: text, or child elements. */
export const x = (tag: string, content?: Leaf | (XNode | null | undefined | false)[], attrs?: Record<string, string>): XNode =>
  Array.isArray(content)
    ? { tag, attrs, children: content.filter((c): c is XNode => !!c) }
    : { tag, attrs, text: content };

export const escapeXml = (v: string) =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** The element as XML; '' when it has nothing in it, so empty optional tags drop out. */
export function render(n: XNode, depth = 0): string {
  const pad = '  '.repeat(depth);
  const attrs = n.attrs ? Object.entries(n.attrs).filter(([, v]) => v !== '').map(([k, v]) => ` ${k}="${escapeXml(v)}"`).join('') : '';
  if (n.children) {
    const inner = n.children.map((c) => render(c, depth + 1)).filter(Boolean);
    if (!inner.length && !attrs) return '';
    return `${pad}<${n.tag}${attrs}>\n${inner.join('\n')}\n${pad}</${n.tag}>`;
  }
  if (n.text == null || n.text === '') return attrs ? `${pad}<${n.tag}${attrs}/>` : '';
  return `${pad}<${n.tag}${attrs}>${escapeXml(String(n.text))}</${n.tag}>`;
}

export const document = (root: XNode) => `<?xml version="1.0" encoding="UTF-8"?>\n${render(root)}\n`;

// ── Little formats ───────────────────────────────────────────────────────────

/** Dollars and cents, no commas: 1234.5 → "1234.50". */
export const dollars = (cents: number) => (Math.round(cents) / 100).toFixed(2);
/** An optional amount: left out when nothing. */
export const amount = (cents: number | null | undefined) => (cents ? dollars(cents) : null);
/** Cut to a field's length, after tidying spaces. */
export const cut = (v: string | null | undefined, n: number) => (v ? v.replace(/\s+/g, ' ').trim().slice(0, n) : null);
const digits = (v: string | null | undefined) => (v ?? '').replace(/\D/g, '');

/** "Jean-Paul A. Tremblay" → given Jean-Paul, initial A, surname Tremblay. The surname is the last word. */
export function splitName(full: string): { given: string; initial: string | null; surname: string } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 1) return { given: '', initial: null, surname: parts[0] };
  const surname = parts[parts.length - 1];
  const given = parts[0];
  const middle = parts.slice(1, -1);
  return { given, initial: middle.length ? middle[0].replace(/[^A-Za-zÀ-ÿ]/g, '').slice(0, 1).toUpperCase() || null : null, surname };
}

/** A North American phone number's area code and the rest, as 999-9999. */
export function phoneParts(phone: string | null | undefined): { area: string; number: string } | null {
  let d = digits(phone);
  if (d.length === 11 && d.startsWith('1')) d = d.slice(1);
  if (d.length !== 10) return null;
  return { area: d.slice(0, 3), number: `${d.slice(3, 6)}-${d.slice(6)}` };
}

export const BN15 = /^\d{9}(RP|RZ|RT|RC)\d{4}$/;
export const NR_ACCOUNT = /^[A-Z]{3}\d{6}$/;
export const bn15Problem = (bn: string | null | undefined, program: 'RP' | 'RZ', what: string) =>
  !bn ? `No ${what} account number (${program}).`
    : !BN15.test(bn) || bn.slice(9, 11) !== program ? `${bn} is not a ${what} account number: nine digits, ${program}, then four digits (like 123456789${program}0001).` : null;

// ── Shared blocks ────────────────────────────────────────────────────────────

export interface EfileAddress { line1?: string | null; line2?: string | null; city?: string | null; province?: string | null; country?: string | null; postalCode?: string | null }
export interface EfileContact { name: string; phone: string; extension?: string | null; email: string }
export interface EfileFiler { name: string; address: EfileAddress; contact: EfileContact; language: 'E' | 'F' }

/** The CRA's address block: prov_cd is ZZ outside Canada and the United States. */
function address(tag: string, a: EfileAddress, stateTag: 'prov_cd' | 'ste_cd' = 'prov_cd', postalTag: 'pstl_cd' | 'fgn_pstl_cd' = 'pstl_cd'): XNode {
  const country = (a.country || 'CAN').toUpperCase();
  const northAmerican = country === 'CAN' || country === 'USA';
  const prov = northAmerican ? (a.province ?? '').toUpperCase().slice(0, 2) || null : 'ZZ';
  return x(tag, [
    x('addr_l1_txt', cut(a.line1, 30)), x('addr_l2_txt', cut(a.line2, 30)), x('cty_nm', cut(a.city, 28)),
    x(stateTag, prov), x('cntry_cd', country), x(postalTag, cut(a.postalCode?.toUpperCase().replace(/\s+/g, ''), 10)),
  ]);
}

/** The return's contact: name, area code, number, extension (the summary's own, shorter, fields). */
function summaryContact(c: EfileContact): XNode {
  const ph = phoneParts(c.phone);
  return x('CNTC', [x('cntc_nm', cut(c.name, 22)), x('cntc_area_cd', ph?.area), x('cntc_phn_nbr', ph?.number), x('cntc_extn_nbr', cut(digits(c.extension), 5))]);
}

function contactProblems(f: EfileFiler): string[] {
  const out: string[] = [];
  if (!f.contact.name.trim()) out.push('No contact name for the return (Payroll → Year-end → E-file settings).');
  if (!phoneParts(f.contact.phone)) out.push('No ten-digit contact phone number for the return.');
  if (!/^\S+@\S+\.\S+$/.test(f.contact.email)) out.push('No contact email for the transmittal.');
  if (!f.address.line1 || !f.address.city || !f.address.postalCode) out.push('The company\'s address is incomplete (street, city and postal code).');
  return out;
}

/** The T619 transmittal (2026V4): who is sending, and how many summaries follow. */
export function t619(o: { account: { bn15?: string; nr4?: string }; submissionRef: string; summaries: number; filer: EfileFiler }): XNode {
  const ph = phoneParts(o.filer.contact.phone);
  return x('T619', [
    x('TransmitterAccountNumber', [o.account.nr4 ? x('nr4', o.account.nr4) : x('bn15', o.account.bn15)]),
    x('sbmt_ref_id', o.submissionRef.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)),
    x('summ_cnt', o.summaries),
    x('lang_cd', o.filer.language),
    x('TransmitterName', [x('l1_nm', cut(o.filer.name, 35))]),
    x('TransmitterCountryCode', (o.filer.address.country || 'CAN').toUpperCase()),
    x('CNTC', [
      x('cntc_nm', cut(o.filer.contact.name, 35)), x('cntc_area_cd', ph?.area), x('cntc_phn_nbr', ph?.number),
      x('cntc_extn_nbr', cut(digits(o.filer.contact.extension), 12)), x('cntc_email_area', cut(o.filer.contact.email, 60)),
    ]),
  ]);
}

const submission = (transmittal: XNode, ret: XNode) =>
  document(x('Submission', [transmittal, x('Return', [ret])], { 'xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance' }));

/** A submission reference: up to eight letters and digits, unique to the filing. */
export const submissionRef = (prefix: string, seed: number) => `${prefix}${seed.toString(36).toUpperCase()}`.replace(/[^A-Z0-9]/g, '').slice(0, 8);

// ── T4 ───────────────────────────────────────────────────────────────────────

export interface T4XmlSlip {
  name: string; address: EfileAddress; sin: string | null; employeeNumber: string; province: string;
  cppExempt: boolean; eiExempt: boolean; ppipExempt: boolean | null;
  /** Box 45: 1 no dental coverage, 2 payee only, 3 payee, spouse and dependants, 4 payee and spouse, 5 payee and dependants. */
  dentalCode: 1 | 2 | 3 | 4 | 5;
  box14: number; box16: number; box16A: number; box17: number; box17A: number; box18: number; box20: number; box22: number;
  box24: number; box26: number; box55: number; box56: number;
}
export interface T4XmlInput {
  year: number; bn: string; filer: EfileFiler; submissionRef: string; slips: T4XmlSlip[];
  employer: { cpp: number; cpp2: number; ei: number };
}

export function t4Xml(i: T4XmlInput): { xml: string; problems: string[] } {
  const problems = [...contactProblems(i.filer)];
  const bnProblem = bn15Problem(i.bn, 'RP', 'payroll');
  if (bnProblem) problems.push(bnProblem);
  const slips = i.slips.map((s) => {
    const n = splitName(s.name);
    if (!s.sin) problems.push(`${s.name}: no SIN (box 12). The file carries zeros, which the CRA may penalize.`);
    if (!s.address.line1 || !s.address.city || !s.address.postalCode) problems.push(`${s.name}: no complete home address.`);
    return x('T4Slip', [
      x('EMPE_NM', [x('snm', cut(n.surname, 20)), x('gvn_nm', cut(n.given, 12)), x('init', n.initial)]),
      address('EMPE_ADDR', s.address),
      x('sin', s.sin ? digits(s.sin) : '000000000'),
      x('empe_nbr', cut(s.employeeNumber, 20)),
      x('bn', i.bn),
      x('cpp_qpp_xmpt_cd', s.cppExempt ? 1 : 0),
      x('ei_xmpt_cd', s.eiExempt ? 1 : 0),
      x('prov_pip_xmpt_cd', s.ppipExempt == null ? null : s.ppipExempt ? 1 : 0),
      x('rpt_tcd', 'O'),
      x('empt_prov_cd', s.province),
      x('empr_dntl_ben_rpt_cd', s.dentalCode),
      x('T4_AMT', [
        x('empt_incamt', dollars(s.box14)), x('cpp_cntrb_amt', amount(s.box16)), x('cppe_cntrb_amt', amount(s.box16A)),
        x('qpp_cntrb_amt', amount(s.box17)), x('qppe_cntrb_amt', amount(s.box17A)), x('empe_eip_amt', amount(s.box18)),
        x('rpp_cntrb_amt', amount(s.box20)), x('itx_ddct_amt', amount(s.box22)),
        x('ei_insu_ern_amt', dollars(s.box24)), x('cpp_qpp_ern_amt', dollars(s.box26)),
        x('prov_pip_amt', amount(s.box55)), x('prov_insu_ern_amt', amount(s.box56)),
      ]),
    ]);
  });
  const sum = (k: keyof T4XmlSlip) => i.slips.reduce((t, s) => t + (s[k] as number), 0);
  const summary = x('T4Summary', [
    x('bn', i.bn),
    x('EMPR_NM', [x('l1_nm', cut(i.filer.name, 30))]),
    address('EMPR_ADDR', i.filer.address),
    summaryContact(i.filer.contact),
    x('tx_yr', i.year),
    x('slp_cnt', i.slips.length),
    x('rpt_tcd', 'O'),
    x('T4_TAMT', [
      x('tot_empt_incamt', dollars(sum('box14'))), x('tot_empe_cpp_amt', dollars(sum('box16'))), x('tot_empe_cppe_amt', dollars(sum('box16A'))),
      x('tot_empe_eip_amt', dollars(sum('box18'))), x('tot_rpp_cntrb_amt', amount(sum('box20'))), x('tot_itx_ddct_amt', dollars(sum('box22'))),
      x('tot_empr_cpp_amt', dollars(i.employer.cpp)), x('tot_empr_cppe_amt', dollars(i.employer.cpp2)), x('tot_empr_eip_amt', dollars(i.employer.ei)),
    ]),
  ]);
  if (!i.slips.length) problems.push(`No T4 slips for ${i.year}: nothing was paid in posted pay runs.`);
  const xml = submission(t619({ account: { bn15: i.bn }, submissionRef: i.submissionRef, summaries: 1, filer: i.filer }), x('T4', [...slips, summary]));
  return { xml, problems };
}

// ── T5018 ────────────────────────────────────────────────────────────────────

export interface T5018XmlSlip {
  /** 1 individual, 3 business, 4 partnership. */
  recipientType: 1 | 3 | 4;
  name: string; firstName?: string | null; lastName?: string | null;
  sin?: string | null; businessNumber?: string | null; address: EfileAddress; amountCents: number;
}
export interface T5018XmlInput { periodEnd: string; bn: string; filer: EfileFiler; submissionRef: string; slips: T5018XmlSlip[] }

export function t5018Xml(i: T5018XmlInput): { xml: string; problems: string[] } {
  const problems = [...contactProblems(i.filer)];
  const bnProblem = bn15Problem(i.bn, 'RZ', 'T5018 (construction)');
  if (bnProblem) problems.push(bnProblem);
  const slips = i.slips.map((s) => {
    const individual = s.recipientType === 1;
    const n = individual ? (s.lastName ? { surname: s.lastName, given: s.firstName ?? '', initial: null } : splitName(s.name)) : null;
    if (individual && !s.sin) problems.push(`${s.name}: an individual subcontractor needs a SIN (box 24).`);
    if (!individual && !s.businessNumber) problems.push(`${s.name}: a business subcontractor needs its business number (box 24).`);
    if (!s.address.line1 || !s.address.city) problems.push(`${s.name}: no address.`);
    return x('T5018Slip', [
      n && x('RCPNT_NM', [x('snm', cut(n.surname, 20)), x('gvn_nm', cut(n.given, 12)), x('init', n.initial)]),
      individual && x('sin', s.sin ? digits(s.sin) : '000000000'),
      !individual && x('rcpnt_bn', s.businessNumber ?? '000000000RT0000'),
      !individual && x('CORP_PTNRP_NM', [x('l1_nm', cut(s.name, 30)), x('l2_nm', s.name.length > 30 ? cut(s.name.slice(30), 30) : null)]),
      x('rcpnt_tcd', s.recipientType),
      address('RCPNT_ADDR', s.address),
      x('bn', i.bn),
      x('sbctrcr_amt', dollars(s.amountCents)),
      x('rpt_tcd', 'O'),
    ]);
  });
  const [yr, mo, dy] = i.periodEnd.split('-');
  const summary = x('T5018Summary', [
    x('bn', i.bn),
    x('PAYR_NM', [x('l1_nm', cut(i.filer.name, 30))]),
    address('PAYR_ADDR', i.filer.address),
    summaryContact(i.filer.contact),
    x('PRD_END_DT', [x('dy', dy), x('mo', mo), x('yr', yr)]),
    x('slp_cnt', i.slips.length),
    x('tot_sbctrcr_amt', dollars(i.slips.reduce((t, s) => t + s.amountCents, 0))),
    x('rpt_tcd', 'O'),
  ]);
  if (!i.slips.length) problems.push('No subcontractor was paid more than $500 in the period: there is nothing to file.');
  const xml = submission(t619({ account: { bn15: i.bn }, submissionRef: i.submissionRef, summaries: 1, filer: i.filer }), x('T5018', [...slips, summary]));
  return { xml, problems };
}

// ── NR4 ──────────────────────────────────────────────────────────────────────

export interface Nr4XmlSlip {
  /** 1 individual, 2 joint, 3 corporation, 4 association, trust, club or partnership, 5 government or international organization. */
  recipientType: number; name: string; firstName?: string | null; lastName?: string | null;
  address: EfileAddress; taxCountry: string; foreignTaxId?: string | null;
  incomeCode: string; currency?: string; grossCents: number; taxCents: number;
}
export interface Nr4XmlInput { year: number; nrAccount: string; filer: EfileFiler; submissionRef: string; slips: Nr4XmlSlip[] }

export function nr4Xml(i: Nr4XmlInput): { xml: string; problems: string[] } {
  const problems = [...contactProblems(i.filer)];
  if (!NR_ACCOUNT.test(i.nrAccount ?? '')) problems.push('No non-resident account number (three letters and six digits, like NRA123456): Settings → Canada.');
  const slips = i.slips.map((s) => {
    const individual = s.recipientType === 1 || s.recipientType === 2;
    const n = individual ? (s.lastName ? { surname: s.lastName, given: s.firstName ?? '', initial: null } : splitName(s.name)) : null;
    if (!s.taxCountry) problems.push(`${s.name}: no country of residence (box 12).`);
    if (!s.foreignTaxId) problems.push(`${s.name}: no foreign tax number (box 13); the file carries zeros.`);
    return x('NR4Slip', [
      n && x('RCPNT_NM', [x('snm', cut(n.surname, 20)), x('gvn_nm', cut(n.given, 12)), x('init', n.initial)]),
      !n && x('ENTPRS_NM', [x('l1_nm', cut(s.name, 35)), x('l2_nm', s.name.length > 35 ? cut(s.name.slice(35), 35) : null)]),
      address('RCPNT_ADDR', s.address, 'ste_cd', 'fgn_pstl_cd'),
      x('tx_cntry_cd', s.taxCountry || null),
      x('fssn_nbr', cut(s.foreignTaxId, 20) ?? '000000000'),
      x('nr_acct_nbr', i.nrAccount),
      x('rcpnt_tcd', s.recipientType),
      x('inc_1_tcd', s.incomeCode),
      x('crcy_1_cd', s.currency ?? 'CAD'),
      x('NR4_AMT', [x('gro_1_incamt', dollars(s.grossCents)), x('nr_tx_1_amt', dollars(s.taxCents))]),
      x('rpt_tcd', 'O'),
    ]);
  });
  const summary = x('NR4Summary', [
    x('nr_acct_nbr', i.nrAccount),
    x('PAYR_NM', [x('l1_nm', cut(i.filer.name, 30))]),
    address('PAYR_ADDR', i.filer.address),
    summaryContact(i.filer.contact),
    x('tx_yr', i.year),
    x('slp_cnt', i.slips.length),
    x('rpt_tcd', 'O'),
    x('NR4_TAMT', [
      x('tot_gro_1_incamt', dollars(i.slips.reduce((t, s) => t + s.grossCents, 0))),
      x('tot_nr_tx_1_amt', dollars(i.slips.reduce((t, s) => t + s.taxCents, 0))),
    ]),
  ]);
  if (!i.slips.length) problems.push(`No Part XIII tax was held back in ${i.year}: there is nothing to file.`);
  const xml = submission(t619({ account: { nr4: i.nrAccount }, submissionRef: i.submissionRef, summaries: 1, filer: i.filer }), x('NR4', [...slips, summary]));
  return { xml, problems };
}

// ── Record of Employment (ROE Web, W-2.0) ────────────────────────────────────

/** The books' one-letter reasons as ROE Web's three-character codes (Appendix D, table 16.1). */
export const ROE_CODE: Record<string, string> = {
  A: 'A00', B: 'B00', C: 'E03', D: 'D00', E: 'E00', F: 'F00', G: 'G00', H: 'H00', J: 'J00', K: 'K00', M: 'M00', N: 'N00', P: 'P00', Z: 'Z00',
};
/** How many pay periods block 15A and 15C may hold (tables 15A.1 and 15C.1). */
export const ROE_PERIODS: Record<string, number> = { W: 53, B: 27, S: 25, M: 13, H: 14, E: 25, O: 13 };

export interface RoeXmlInput {
  payrollRef: string; bn15: string; payPeriodType: string; sin: string | null;
  name: string; address: EfileAddress;
  firstDayWorked: string; lastDayPaid: string; finalPeriodEnd: string; occupation?: string | null;
  /** The books' one-letter reason. */
  reason: string;
  recall?: { code: 'N' | 'U' | 'Y'; date?: string | null };
  /** Block 15A's hours (rounded up in the file) and each period's insurable earnings, the most recent first. */
  insurableHours: number; earningsCents: number[];
  /** Vacation pay: added to each pay (code 1), or paid out because the job ended (code 2, with the amount). */
  vacation?: { code: 1 | 2; amountCents?: number } | null;
  contact: { name: string; phone: string; extension?: string | null };
  comments?: string | null;
  language: 'E' | 'F';
}

export function roeXml(roes: RoeXmlInput[], o: { issue: 'D' | 'S'; vendor: string; product: string; version?: string }): { xml: string; problems: string[] } {
  const problems: string[] = [];
  const nodes = roes.map((r) => {
    const n = splitName(r.name);
    const c = splitName(r.contact.name);
    const ph = phoneParts(r.contact.phone);
    const code = ROE_CODE[r.reason] ?? null;
    const who = r.name;
    if (!r.bn15 || !/^[178]\d{8}(RP|RW)\d{4}$/.test(r.bn15) || r.bn15.endsWith('0000')) problems.push(`${who}: the payroll account number (B5) must be nine digits starting 1, 7 or 8, RP, then four digits not 0000.`);
    if (!r.sin) problems.push(`${who}: no SIN (B8).`);
    if (!code) problems.push(`${who}: no reason for issuing the ROE (B16).`);
    if (!r.address.line1 || !r.address.city || !r.address.postalCode) problems.push(`${who}: no complete home address (B9).`);
    if (!ph) problems.push(`${who}: the ROE contact needs a ten-digit phone number (B16).`);
    if (!c.surname || !c.given) problems.push(`${who}: the ROE contact needs a first and last name (B16).`);
    const max = ROE_PERIODS[r.payPeriodType] ?? 53;
    const periods = r.earningsCents.slice(0, max);
    if (!periods.length || periods[0] < 100) problems.push(`${who}: the most recent pay period (PP1) must have at least $1.00 of insurable earnings.`);
    const place = r.address.province && (r.address.country ?? 'CAN') === 'CAN' ? `${r.address.city ?? ''} ${r.address.province}`.trim() : r.address.city ?? '';
    // Y (a recall date) is not allowed with a quit, retirement or dismissal.
    const recall = r.recall ?? { code: ['E', 'G', 'M', 'C'].includes(r.reason) ? 'N' as const : 'U' as const };
    return x('ROE', [
      x('B3', cut(r.payrollRef, 26)),
      x('B5', r.bn15),
      x('B6', r.payPeriodType),
      x('B8', r.sin ? digits(r.sin) : null),
      x('B9', [
        x('FN', cut(n.given || n.surname, 20)), x('MN', n.initial), x('LN', cut(n.surname, 28)),
        x('A1', cut([r.address.line1, r.address.line2].filter(Boolean).join(' '), 35)),
        x('A2', cut(place, 35)),
        x('A3', (r.address.country ?? 'CAN') !== 'CAN' ? cut(`${r.address.province ?? ''} ${r.address.country}`.trim(), 35) : null),
        x('PC', cut(r.address.postalCode?.toUpperCase().replace(/[\s-]/g, ''), 10)),
      ]),
      x('B10', r.firstDayWorked),
      x('B11', r.lastDayPaid),
      x('B12', r.finalPeriodEnd),
      x('B13', cut(r.occupation, 40)),
      x('B14', [x('CD', recall.code), x('DT', recall.code === 'Y' ? recall.date : null)]),
      x('B15A', Math.ceil(r.insurableHours)),
      x('B15C', periods.map((cents, k) => x('PP', [x('AMT', dollars(cents))], { nbr: String(k + 1) }))),
      x('B16', [
        x('CD', code), x('FN', cut(c.given, 20)), x('LN', cut(c.surname, 28)),
        x('AC', ph?.area), x('TEL', ph?.number.replace('-', '')), x('EXT', cut(digits(r.contact.extension), 8)),
      ]),
      r.vacation && x('B17A', [x('VP', [x('CD', r.vacation.code), x('AMT', r.vacation.code === 2 ? amount(r.vacation.amountCents) : null)], { nbr: '1' })]),
      x('B18', cut(r.comments, 160)),
      x('B20', r.language),
    ], { PrintingLanguage: r.language, Issue: o.issue });
  });
  const root = x('ROEHEADER', nodes, { FileVersion: 'W-2.0', SoftwareVendor: o.vendor, ProductName: o.product, ProductVersion: o.version ?? '' });
  // An empty header still carries its attributes.
  return { xml: document(root), problems };
}
