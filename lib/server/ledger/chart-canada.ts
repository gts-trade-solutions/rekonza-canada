import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// A Canadian company's chart of accounts (migration 140).
//
// It starts as every company's does (chart-of-accounts.ts), because the
// posting code finds its accounts by code: the GST it collects posts to the
// account coded for CGST, the HST to the one coded for IGST, the provincial
// tax to the one coded for SGST (lib/tax/canada.ts). Here those accounts take
// the names a Canadian bookkeeper reads, and the Indian heads a Canadian
// company never posts to — cess, TDS and TCS, reverse charge, composition —
// are switched off so no picker offers them. Switched off, not deleted: code
// that looks an account up by code still finds it.
// ─────────────────────────────────────────────────────────────────────────────

import type { Trx } from '../db';
import { CODE } from './chart-of-accounts';

const RENAME: [code: string, name: string, description: string][] = [
  [CODE.ITC_CGST, 'GST Paid – Input Tax Credits', 'GST paid on purchases and expenses, claimed back as input tax credits on the GST/HST return (line 106).'],
  [CODE.ITC_IGST, 'HST Paid – Input Tax Credits', 'HST paid on purchases and expenses, claimed back as input tax credits on the GST/HST return (line 106).'],
  [CODE.ITC_SGST, 'QST Paid – Input Tax Refunds', 'QST paid on purchases in Quebec, claimed back as input tax refunds on the QST return (line 206). A PST or RST is never claimed back: it is part of the cost.'],
  [CODE.GST_CGST, 'GST Payable', 'GST charged on sales, remitted to the CRA with the GST/HST return (line 103).'],
  [CODE.GST_IGST, 'HST Payable', 'HST charged on sales in the harmonized provinces, remitted to the CRA with the GST/HST return (line 103).'],
  [CODE.GST_SGST, 'PST/QST Payable', 'Provincial sales tax charged on sales: British Columbia PST, Manitoba RST, Saskatchewan PST, each remitted to its province, and Quebec QST, remitted to Revenu Québec.'],
  [CODE.INCOME_TAX_PROVISION, 'Income Taxes Payable', 'Federal and provincial corporate income tax for the year (T2), net of instalments paid.'],
  [CODE.TAX_INTEREST, 'Interest & Penalties on Taxes', 'Interest and penalties charged by the CRA or a province; not deductible for income tax.'],
  [CODE.CAPITAL, 'Share Capital', 'Shares issued and paid for.'],
  [CODE.CWIP, 'Construction in Progress', 'Cost of assets being built or installed, held until they are put to use; not depreciated, and no CCA claimed, until then.'],
  // Payroll (migration 141): what is held from pay and owed with the employer's share, until remitted.
  [CODE.PF_PAYABLE, 'CPP/QPP Payable', "Canada Pension Plan (Quebec Pension Plan in Quebec) contributions held from pay, and the employer's equal share, until remitted."],
  [CODE.ESI_PAYABLE, 'EI Payable', "Employment Insurance premiums held from pay, and the employer's 1.4 times, until remitted."],
  [CODE.PT_PAYABLE, 'QPIP Payable', 'Quebec Parental Insurance Plan premiums, both shares, until remitted to Revenu Québec.'],
  [CODE.TDS_PAYABLE, 'Payroll Income Tax Payable', 'Federal and provincial income tax deducted from pay, until remitted.'],
  // Part XIII tax (migration 143): held back from payments to non-residents, owed under the non-resident account.
  [CODE.TCS_PAYABLE, 'Non-Resident Tax Payable (Part XIII)', 'Part XIII tax held back from rent, royalties, management fees, interest or dividends paid to non-residents, until remitted to the CRA by the 15th of the next month.'],
  [CODE.EMPLOYER_CONTRIBUTIONS, 'Employer CPP, EI and QPIP', "The employer's own Canada or Quebec Pension Plan contributions, Employment Insurance premiums and QPIP premiums."],
  [CODE.PURCHASES, 'Purchases', 'Goods bought for resale.'],
  [CODE.FREIGHT, 'Freight In', 'Freight and delivery on goods bought.'],
];

/** The Indian heads a Canadian company does not post to. */
export const INDIA_ONLY = [
  CODE.ITC_CESS, CODE.GST_ON_ADVANCES, CODE.ITC_RECLAIMABLE, CODE.TDS_RECEIVABLE, CODE.TCS_RECEIVABLE,
  CODE.RCM_PAYABLE, CODE.GST_CESS, CODE.GST_TDS_PAYABLE, CODE.GST_TCS_PAYABLE, CODE.LWF_PAYABLE,
  CODE.COMPOSITION_TAX, CODE.ITC_REVERSED_EXEMPT,
];

export async function canadianiseChart(trx: Trx, orgId: number): Promise<void> {
  for (const [code, name, description] of RENAME) {
    await trx.updateTable('accounts').set({ name, description, is_active: 1 })
      .where('org_id', '=', orgId).where('code', '=', code).execute();
  }
  const off = INDIA_ONLY.filter(Boolean);
  if (off.length) {
    await trx.updateTable('accounts').set({ is_active: 0 })
      .where('org_id', '=', orgId).where('code', 'in', off).execute();
  }
}
