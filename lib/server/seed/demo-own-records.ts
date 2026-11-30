import { sql } from 'kysely';
import type { Trx } from '../db';
import type { IdMap } from './bootstrap';

// ─────────────────────────────────────────────────────────────────────────────
// The demo book under the own-records rule (lib/server/own-records.ts): an
// admin sees every record; anyone else sees what they created unless an admin
// ticked "Sees all records" on them.
//
//   - Priya (the accountant) and Deepa (the viewer) are ticked: they approve,
//     reverse and audit everyone's work in the scripted scenarios. So is Meena,
//     the outside auditor (Deepa's and Priya's are set in bootstrap.ts, where
//     every company of the group gets its users).
//   - Vikram (sales, Bengaluru) is not: he sees his own. So the demo shows the
//     rule, he raised the Bengaluru depot's latest invoices, a quote and a
//     sales order himself. The trail that follows (seedDemoHistory) is written
//     from each document's creator, so it agrees.
// ─────────────────────────────────────────────────────────────────────────────

export async function seedDemoOwnRecords(trx: Trx, ids: IdMap): Promise<{ vikramDocuments: number }> {
  const org = ids.orgId;
  const members = (await trx.selectFrom('consolidation_members').select('member_org_id').where('org_id', '=', org).execute()).map((m) => Number(m.member_org_id));
  await trx.updateTable('users').set({ sees_all_records: 1 })
    .where('org_id', 'in', [org, ...members])
    .where('email', 'in', ['priya@raceautospares.in', 'deepa@raceautospares.in', 'meena.ca@raceautospares.in'])
    .execute();

  const vikram = ids.users.u_vikram;
  const blr = ids.branches.br_bengaluru;
  if (!vikram || !blr) return { vikramDocuments: 0 };
  let n = 0;
  // The newest of each kind at his depot, so they are on his first screen.
  for (const [table, dateCol, take] of [['invoices', 'invoice_date', 4], ['estimates', 'estimate_date', 1], ['sales_orders', 'order_date', 1]] as const) {
    const { rows } = await sql<{ id: number }>`
      SELECT id FROM ${sql.table(table)} WHERE org_id = ${org} AND branch_id = ${blr}
       ORDER BY ${sql.ref(dateCol)} DESC, id DESC LIMIT ${take}
    `.execute(trx);
    if (!rows.length) continue;
    const idList = rows.map((r) => Number(r.id));
    await sql`UPDATE ${sql.table(table)} SET created_by_user_id = ${vikram} WHERE org_id = ${org} AND id IN (${sql.join(idList)})`.execute(trx);
    n += idList.length;
  }
  return { vikramDocuments: n };
}
