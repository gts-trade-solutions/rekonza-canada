// Whose records a restricted person sees in the purchase, inventory and
// accountant screens, the approvals inbox and the document reports
// (lib/server/own-records.ts): their own bills, orders, vendor credits,
// receipts, expenses, payments made, stock documents and journals; another
// person's record is "not found"; an approver still sees what waits for them;
// a document report adds up only their own documents. Outside a request
// (scope null) everything is visible, as before.

import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../../lib/server/db';
import { withOwnerScope } from '../../lib/server/own-records';
import { wipeOrganizations } from '../../lib/server/seed/wipe';

void assert; void withOwnerScope;
const orgs: number[] = [];
test.after(async () => {
  if (orgs.length) await wipeOrganizations(db, orgs);
  await db.destroy();
});

// ── Purchases, payments made, payment batches, inventory documents, the vendor page ──

// ── Reports, journals, approvals, time / projects / claims ──
