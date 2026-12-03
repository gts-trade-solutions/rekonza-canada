import { db, transaction } from '@/lib/server/db';
import { route, badRequest } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { captureBill } from '@/lib/server/ai/bill-capture';
import { suggestAccount } from '@/lib/server/ai/account-suggest';
import { draftBillFromCapture } from '@/lib/server/ai/bill-draft';
import { attachFile } from '@/lib/server/files/attachments';

// Read a supplier's bill from a PDF or a photo. By default it fills the New
// Bill form (nothing saved: the person checks it and saves), each line with
// the expense account suggested from the books' history (account-suggest.ts).
// With draft=1 it is saved straight away as a draft bill in payables, the
// file attached and the supplier added if new (bill-draft.ts).

export const POST = route(
  async ({ orgId, user, req }) => {
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      throw badRequest('Send the bill as a file.');
    }
    const file = form.get('file');
    if (!(file instanceof File)) throw badRequest('Send the bill as a file.');
    const bytes = Buffer.from(await file.arrayBuffer());
    const result = await captureBill(orgId, user.userId, { bytes, contentType: file.type, filename: file.name });
    const asDraft = form.get('draft') === '1';
    if (asDraft) {
      const draft = await transaction(async (trx) => {
        const d = await draftBillFromCapture(trx, orgId, user.userId, result, { branchId: user.activeBranchId });
        await attachFile(trx, orgId, user.userId, { type: 'bill', targetId: d.billId, filename: file.name, bytes });
        return d;
      });
      await logAudit({
        orgId, actorUserId: user.userId, actorName: user.name, action: 'import', targetType: 'bill', targetId: draft.billId, targetLabel: draft.internalNo,
        detail: `Read ${file.name} by OCR into draft bill ${draft.internalNo}${draft.vendorCreated ? ' (supplier added)' : ''}: ${result.bill.lines.length} line(s)`, ...auditMeta(req),
      });
      return { ...result, notes: [...result.notes, ...draft.notes], draft: { id: String(draft.billId), internalNo: draft.internalNo }, suggestions: draft.suggestions.map(view) };
    }
    const vendorId = result.vendor ? Number(result.vendor.id) : null;
    const suggestions = await Promise.all(result.bill.lines.map((l) => suggestAccount(db, orgId, { vendorId, description: l.description })));
    await logAudit({
      orgId, actorUserId: user.userId, actorName: user.name, action: 'import', targetType: 'bill_capture',
      detail: `Read ${file.name}: ${result.bill.vendorName ?? 'supplier not found'}, ${result.bill.invoiceNumber ?? 'no number'}, ${result.bill.lines.length} line(s)`,
      ...auditMeta(req),
    });
    return { ...result, suggestions: suggestions.map(view) };
  },
  { permission: { module: 'purchases', action: 'create' } },
);

const view = (s: Awaited<ReturnType<typeof suggestAccount>>) => (s ? { accountId: String(s.accountId), code: s.code, name: s.name, source: s.source, why: s.why } : null);
