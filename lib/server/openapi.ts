import 'server-only';

// ─────────────────────────────────────────────────────────────────────────────
// The API described in OpenAPI 3.1, for an integrator: served at
// /api/openapi (JSON) and read at Settings → Developer → API documentation.
//
// The request bodies are the app's own validation schemas rendered to JSON
// Schema, so the document cannot drift from what a route accepts: an invoice
// is described by the schema that checks an invoice. Routes whose inputs are
// kept inside their files are described by hand, briefly, and say so.
//
// Every call takes "Authorization: Bearer rk_…" (an API key from Settings →
// Developer) or the app's own session cookie. Amounts are in the smallest
// unit of the company's currency: paise for rupees, cents for dollars.
// ─────────────────────────────────────────────────────────────────────────────

import { z } from 'zod';
import { CreateInput as InvoiceInput } from './invoice-input';
import { BillInput } from './bill-input';

type Schema = Record<string, unknown>;

/** A zod schema as JSON Schema, with the pieces OpenAPI's dialect does not need taken off. */
export function jsonSchema(schema: z.ZodTypeAny): Schema {
  const out = z.toJSONSchema(schema as z.ZodType, { target: 'openapi-3.0', unrepresentable: 'any', io: 'input' }) as Schema;
  delete out.$schema;
  return out;
}

const ymd = { type: 'string', format: 'date', description: 'yyyy-mm-dd' };
const id = { type: 'string', description: 'The record’s id, as the API gives it' };
const money = (d: string) => ({ type: 'integer', description: `${d}, in the smallest unit of the currency (paise or cents)` });

const ContactBody: Schema = {
  type: 'object', required: ['kind', 'displayName', 'gstTreatment', 'stateCode'],
  properties: {
    kind: { type: 'string', enum: ['customer', 'vendor', 'both'] },
    displayName: { type: 'string', maxLength: 150 }, legalName: { type: 'string' },
    gstin: { type: 'string', description: 'India: the GSTIN. Canada: the GST/HST number (123456789RT0001).' }, pan: { type: 'string' },
    gstTreatment: { type: 'string', enum: ['registered', 'registered_composition', 'unregistered', 'consumer', 'overseas', 'sez', 'sez_developer', 'deemed_export', 'uin', 'tax_deductor'] },
    stateCode: { type: 'string', description: 'India: the two-digit state code. Canada: the province (ON, QC, BC …) or 96 for outside Canada.' },
    email: { type: 'string', format: 'email' }, phone: { type: 'string' }, mobile: { type: 'string' },
    paymentTerms: { type: 'string', description: 'due_on_receipt, net_15, net_30 …' }, creditLimitPaise: money('Credit limit'),
    billingAddress: { type: 'string' }, billingCity: { type: 'string' }, billingPincode: { type: 'string' }, shippingAddress: { type: 'string' },
    bankAccountName: { type: 'string' }, bankAccountNo: { type: 'string', description: 'Sealed at rest' }, bankIfsc: { type: 'string', description: 'India: IFSC. Canada: 0IIITTTTT (institution and transit).' },
  },
};

const PaymentBody: Schema = {
  type: 'object', required: ['kind', 'contactId', 'date', 'mode', 'amountPaise', 'bankAccountId'],
  properties: {
    kind: { type: 'string', enum: ['received', 'made'] }, contactId: id, date: ymd,
    mode: { type: 'string', enum: ['cash', 'cheque', 'neft', 'rtgs', 'imps', 'upi', 'card', 'netbanking', 'other'] },
    amountPaise: money('Gross amount'), bankAccountId: id, reference: { type: 'string' }, tdsPaise: money('TDS withheld'), bankChargesPaise: money('Bank charges deducted'),
    allocations: { type: 'array', items: { type: 'object', required: ['targetType', 'targetId', 'amountPaise'], properties: { targetType: { type: 'string', enum: ['invoice', 'bill', 'credit_note', 'vendor_credit', 'retainer', 'opening'] }, targetId: id, amountPaise: money('Applied') } } },
    notes: { type: 'string' },
  },
};

const ExpenseBody: Schema = {
  type: 'object', required: ['date', 'accountId', 'paidThroughBankAccountId', 'amountPaise'],
  properties: { date: ymd, accountId: id, paidThroughBankAccountId: id, amountPaise: money('Amount before tax'), gstRatePct: { type: 'number' }, vendorId: id, isBillable: { type: 'boolean' }, billableCustomerId: id, projectId: id, reference: { type: 'string' }, notes: { type: 'string' }, mileage: { type: 'object', properties: { km: { type: 'number' }, ratePaise: money('Rate a kilometre') } } },
};

const JournalBody: Schema = {
  type: 'object', required: ['date', 'lines'],
  properties: { date: ymd, memo: { type: 'string' }, branchId: id, lines: { type: 'array', minItems: 2, items: { type: 'object', required: ['accountId'], properties: { accountId: id, debitPaise: money('Debit'), creditPaise: money('Credit'), description: { type: 'string' }, contactId: id } } } },
};

const RequisitionBody: Schema = {
  type: 'object', required: ['action'],
  properties: {
    action: { type: 'string', enum: ['save', 'submit', 'approve', 'reject', 'convert', 'cancel', 'delete'] }, id: id,
    requisition: { type: 'object', required: ['purpose', 'lines'], properties: { purpose: { type: 'string' }, neededBy: ymd, vendorId: id, notes: { type: 'string' }, lines: { type: 'array', items: { type: 'object', required: ['qty'], properties: { itemId: id, description: { type: 'string' }, qty: { type: 'number' }, uqc: { type: 'string' }, estimatedRatePaise: money('Estimated price') } } } } },
    note: { type: 'string' }, vendorId: id, date: ymd, expectedDate: ymd, reason: { type: 'string' },
  },
};

const CrmSyncBody: Schema = {
  type: 'object', required: ['action', 'source'],
  properties: {
    action: { type: 'string', enum: ['sync'] }, source: { type: 'string', description: 'The other CRM’s name: hubspot, salesforce, zoho …' },
    contacts: { type: 'array', items: { type: 'object', required: ['ref', 'name'], properties: { ref: { type: 'string' }, name: { type: 'string' }, kind: { type: 'string', enum: ['customer', 'vendor', 'both'] }, email: { type: 'string' }, phone: { type: 'string' }, stateCode: { type: 'string' }, address: { type: 'string' }, city: { type: 'string' }, postalCode: { type: 'string' } } } },
    deals: { type: 'array', items: { type: 'object', required: ['ref', 'title'], properties: { ref: { type: 'string' }, title: { type: 'string' }, contactRef: { type: 'string' }, amountPaise: money('Deal value'), stage: { type: 'string', enum: ['lead', 'qualified', 'proposal', 'negotiation', 'approved', 'lost'] }, probabilityPct: { type: 'number' }, expectedClose: ymd, notes: { type: 'string' } } } },
  },
};

const ReceiptBody: Schema = {
  type: 'object', required: ['action'],
  properties: {
    action: { type: 'string', enum: ['fund', 'issue', 'cancel', 'replace'] }, id: id,
    name: { type: 'string' }, kind: { type: 'string', enum: ['unrestricted', 'restricted', 'endowment'] }, purpose: { type: 'string' },
    receipt: { type: 'object', required: ['donorId', 'receivedOn', 'kind', 'amountPaise'], properties: { donorId: id, receivedOn: ymd, issuedOn: ymd, kind: { type: 'string', enum: ['cash', 'in_kind'] }, amountPaise: money('The gift'), advantagePaise: money('Advantage received'), description: { type: 'string' }, appraiser: { type: 'string' }, fundId: id, paymentId: id, placeIssued: { type: 'string' } } },
    reason: { type: 'string' },
  },
};

const error = { description: 'Refused', content: { 'application/json': { schema: { type: 'object', properties: { error: { type: 'string' }, code: { type: 'string' }, details: {} } } } } };
const ok = (description: string, schema?: Schema) => ({ description, content: { 'application/json': { schema: schema ?? { type: 'object' } } } });
const body = (schema: Schema) => ({ required: true, content: { 'application/json': { schema } } });
const q = (name: string, description: string, schema: Schema = { type: 'string' }, required = false) => ({ name, in: 'query', required, description, schema });
const pathId = { name: 'id', in: 'path', required: true, schema: { type: 'string' } };
const list = (tag: string, summary: string, extra: unknown[] = []) => ({ tags: [tag], summary, parameters: [q('search', 'Match on name or number'), q('page', 'Page number', { type: 'integer' }), q('limit', 'Rows a page', { type: 'integer' }), ...extra], responses: { 200: ok('The list, newest first'), 401: error, 403: error } });
const create = (tag: string, summary: string, schema: Schema, description?: string) => ({ tags: [tag], summary, description, requestBody: body(schema), responses: { 200: ok('The record made: its id and number', { type: 'object', properties: { id: { type: 'string' }, number: { type: 'string' } } }), 400: error, 401: error, 403: error, 409: error } });

/** The whole document. Built on each request: it is small, and always current. */
export function openApiDocument(baseUrl: string): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Rekonza API', version: '1',
      description: 'JSON over HTTPS. Send the API key as a bearer token (Settings → Developer). Request bodies are the same JSON the app’s own screens send; amounts are in the smallest unit of the company’s currency (paise, or cents for a Canadian company). An error answers with a status and { error, code, details }. Every change a key makes is in the audit trail under its name; a key is limited to 120 requests a minute.',
    },
    servers: [{ url: baseUrl }],
    security: [{ apiKey: [] }],
    components: {
      securitySchemes: { apiKey: { type: 'http', scheme: 'bearer', description: 'An API key: rk_live_…' } },
      schemas: {
        Invoice: jsonSchema(InvoiceInput), Bill: jsonSchema(BillInput), Contact: ContactBody, Payment: PaymentBody, Expense: ExpenseBody, Journal: JournalBody,
        Requisition: RequisitionBody, CrmSync: CrmSyncBody, NotForProfit: ReceiptBody,
      },
    },
    tags: [
      { name: 'Contacts' }, { name: 'Items' }, { name: 'Sales' }, { name: 'Purchases' }, { name: 'Payments' }, { name: 'Payroll' }, { name: 'Accountant' }, { name: 'Reports' }, { name: 'CRM' }, { name: 'Not-for-profit' }, { name: 'Compliance' }, { name: 'Developer' },
    ],
    paths: {
      '/api/auth/me': { get: { tags: ['Developer'], summary: 'Who the key signs in as, and the company', responses: { 200: ok('The user, the company and its branches'), 401: error } } },
      '/api/contacts': { get: list('Contacts', 'Customers and suppliers', [q('kind', 'customer or vendor')]), post: create('Contacts', 'Add a customer or supplier', ContactBody) },
      '/api/contacts/{id}': { get: { tags: ['Contacts'], summary: 'One contact', parameters: [pathId], responses: { 200: ok('The contact'), 404: error } }, patch: { tags: ['Contacts'], summary: 'Change a contact: only the fields sent', parameters: [pathId], requestBody: body({ ...ContactBody, required: [] }), responses: { 200: ok('Saved'), 400: error, 404: error } } },
      '/api/items': { get: list('Items', 'Goods and services, with rates and HSN/SAC or barcodes'), post: create('Items', 'Add an item', { type: 'object', required: ['name', 'type'], properties: { name: { type: 'string' }, type: { type: 'string', enum: ['goods', 'service'] }, sku: { type: 'string' }, hsnSac: { type: 'string' }, salePricePaise: money('Selling price'), purchasePricePaise: money('Cost price'), gstRatePct: { type: 'number' }, unit: { type: 'string' } } }, 'Described by hand: the item route keeps its own schema.') },
      '/api/invoices': { get: list('Sales', 'Invoices, newest first', [q('status', 'draft, approved, sent, overdue, partially_paid, paid, void'), q('customerId', 'One customer')]), post: create('Sales', 'Raise an invoice: tax, numbering and posting as in the app', { $ref: '#/components/schemas/Invoice' }) },
      '/api/invoices/{id}': { get: { tags: ['Sales'], summary: 'One invoice with its lines and tax', parameters: [pathId], responses: { 200: ok('The invoice'), 404: error } }, put: { tags: ['Sales'], summary: 'Change an invoice (the same body as creating one)', parameters: [pathId], requestBody: body({ $ref: '#/components/schemas/Invoice' }), responses: { 200: ok('Saved'), 400: error, 409: error } } },
      '/api/bills': { get: list('Purchases', 'Supplier bills', [q('status', 'draft, open, overdue, partially_paid, paid, void'), q('vendorId', 'One vendor')]), post: create('Purchases', 'Record a supplier bill', { $ref: '#/components/schemas/Bill' }) },
      '/api/bills/{id}': { get: { tags: ['Purchases'], summary: 'One bill', parameters: [pathId], responses: { 200: ok('The bill'), 404: error } } },
      '/api/expenses': { get: list('Purchases', 'Expenses'), post: create('Purchases', 'Record an expense paid', ExpenseBody, 'Described by hand: the expense route keeps its own schema.') },
      '/api/approvals': { get: { tags: ['Accountant'], summary: 'What waits for approval, recent decisions and the rules', responses: { 200: ok('Pending documents, decisions, rules') } }, post: { tags: ['Accountant'], summary: 'Save a rule (invoices, bills, credit notes, purchase orders, journals, payment batches); submit, approve or send back a document', requestBody: body({ type: 'object', required: ['action'], properties: { action: { type: 'string', enum: ['save-rule', 'delete-rule', 'submit', 'approve', 'reject'] }, doc: { type: 'string', enum: ['invoice', 'bill', 'credit_note', 'purchase_order', 'journal', 'payment_batch'] }, id: id, note: { type: 'string' }, reason: { type: 'string' }, documentType: { type: 'string' }, thresholdPaise: money('The amount a rule starts at'), approverRole: { type: 'string', enum: ['admin', 'accountant', 'sales', 'staff'] }, steps: { type: 'array', items: { type: 'string' } } } }), responses: { 200: ok('Done'), 403: error, 409: error } } },
      '/api/purchase-requisitions': { get: { tags: ['Purchases'], summary: 'Requisitions, or one with its lines', parameters: [q('id', 'One requisition'), q('status', 'open, draft, submitted, approved, rejected, ordered, cancelled')], responses: { 200: ok('The requisitions') } }, post: { tags: ['Purchases'], summary: 'Make, submit, approve or decline a requisition; turn an approved one into a purchase order', requestBody: body(RequisitionBody), responses: { 200: ok('Done'), 400: error, 403: error, 409: error } } },
      '/api/my-claims': {
        get: { tags: ['Payroll'], summary: 'The signed-in employee’s own expense claims (self-service)', responses: { 200: ok('The employee the sign-in is, by email, and their claims') } },
        post: { tags: ['Payroll'], summary: 'Submit one’s own expense claim; by the kilometre, the amount is worked out', requestBody: body({ type: 'object', required: ['claimDate', 'category', 'amountPaise'], properties: { claimDate: ymd, category: { type: 'string' }, description: { type: 'string' }, amountPaise: money('Amount spent, receipt tax included'), province: { type: 'string' }, gstPaise: money('GST/HST on the receipt'), qstPaise: money('QST on the receipt'), distanceKm: { type: 'number' }, ratePerKm: { type: 'number' } } }), responses: { 200: ok('The claim made'), 403: error } },
        delete: { tags: ['Payroll'], summary: 'Withdraw one’s own claim while it waits for approval', parameters: [q('id', 'The claim', { type: 'string' }, true)], responses: { 200: ok('Withdrawn'), 404: error, 409: error } },
      },
      '/api/payments': { get: list('Payments', 'Money received and paid', [q('kind', 'received or made')]), post: create('Payments', 'Record money received or paid, and what it settles', PaymentBody, 'Described by hand: the payment route keeps its own schema; see the app’s Record Payment screen for the full set of fields.') },
      '/api/journal': { get: list('Accountant', 'Journal entries', [q('from', 'yyyy-mm-dd'), q('to', 'yyyy-mm-dd')]), post: create('Accountant', 'Post a manual journal', JournalBody, 'Described by hand: the journal route keeps its own schema. Debits must equal credits.') },
      '/api/reports': { get: { tags: ['Reports'], summary: 'Any report', parameters: [q('report', 'trial-balance, profit-and-loss, balance-sheet, general-ledger, ar-ageing, ap-ageing, cash-flow, by-branch, us-gaap-balance-sheet …', { type: 'string' }, true), q('from', 'yyyy-mm-dd (reports over a period)'), q('to', 'yyyy-mm-dd', { type: 'string' }, true), q('branchId', 'One branch'), q('basis', 'accrual or cash')], responses: { 200: ok('The report’s rows and totals'), 400: error, 403: error } } },
      '/api/cash-forecast': { get: { tags: ['Reports'], summary: 'The next weeks of bank and cash', parameters: [q('weeks', '1 to 26', { type: 'integer' }), q('lateDays', 'Days customers are assumed late', { type: 'integer' }), q('overdue', '1 to count overdue invoices')], responses: { 200: ok('Weeks with what comes in and goes out') } } },
      '/api/crm': { get: { tags: ['CRM'], summary: 'The pipeline', responses: { 200: ok('Deals by stage') } }, post: { tags: ['CRM'], summary: 'Sync contacts and deals from another CRM (action sync); save, move or win a deal', requestBody: body(CrmSyncBody), responses: { 200: ok('What was made and updated'), 400: error } } },
      '/api/npo': { get: { tags: ['Not-for-profit'], summary: 'Funds, the statement by fund, donation receipts', parameters: [q('view', 'funds, statement, receipts, print, donor'), q('from', 'yyyy-mm-dd'), q('to', 'yyyy-mm-dd'), q('year', 'Receipts of a year', { type: 'integer' }), q('id', 'One receipt (print)')], responses: { 200: ok('As asked') } }, post: { tags: ['Not-for-profit'], summary: 'Make a fund; issue, cancel or replace a donation receipt', requestBody: body(ReceiptBody), responses: { 200: ok('Done'), 400: error, 409: error } } },
      '/api/fintrac': { get: { tags: ['Compliance'], summary: 'FINTRAC: the large cash register, identities verified, suspicious transactions', parameters: [q('from', 'yyyy-mm-dd'), q('to', 'yyyy-mm-dd')], responses: { 200: ok('The register and records') } } },
      '/api/marketplace-settlements': { get: { tags: ['Sales'], summary: 'Marketplace settlements booked', responses: { 200: ok('Settlements, marketplaces and banks') } }, post: { tags: ['Sales'], summary: 'Read a settlement report (action preview) or book it (action book)', requestBody: body({ type: 'object', required: ['action', 'marketplaceId', 'text'], properties: { action: { type: 'string', enum: ['preview', 'book'] }, marketplaceId: id, bankAccountId: id, depositedOn: ymd, text: { type: 'string', description: 'The report: Amazon’s flat file, or a sheet with order, date, amount, tax, fees' }, fileName: { type: 'string' } } }), responses: { 200: ok('The orders read, or what was booked'), 400: error } } },
      '/api/webhooks': { get: { tags: ['Developer'], summary: 'Webhooks: where events are sent', responses: { 200: ok('The webhooks') } }, post: { tags: ['Developer'], summary: 'Add a webhook: a URL and the events it gets (invoice.created, payment.received …), signed with its secret', requestBody: body({ type: 'object', required: ['url', 'events'], properties: { url: { type: 'string', format: 'uri' }, events: { type: 'array', items: { type: 'string' } }, isActive: { type: 'boolean' } } }), responses: { 200: ok('Made, with its secret shown once'), 400: error } } },
      '/api/odata': { get: { tags: ['Developer'], summary: 'OData feed for Power BI, Excel and Tableau (basic auth with the key)', security: [{ basic: [] }], responses: { 200: ok('The OData service document') } } },
      '/api/openapi': { get: { tags: ['Developer'], summary: 'This document', responses: { 200: ok('OpenAPI 3.1 JSON') } } },
    },
  };
}
