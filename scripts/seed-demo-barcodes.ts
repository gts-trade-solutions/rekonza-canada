// Give the Indian demo company's goods the EAN-13 barcodes a freshly seeded
// demo book now carries (lib/mock/seed/items.ts), so Scan Item finds them on a
// demo book seeded before barcode scanning came in. Matched by SKU; only goods
// with no EAN yet are touched, and a code another active item already has is
// left alone. Safe to run again.
//
//   npx tsx --conditions=react-server --env-file=.env.local scripts/seed-demo-barcodes.ts

import { db } from '../lib/server/db';
import { SEED_ORG } from '../lib/mock/seed/org';
import { SEED_ITEMS } from '../lib/mock/seed/items';

async function main() {
  const orgs = await db.selectFrom('organizations').select(['id']).where('name', '=', SEED_ORG.name).execute();
  if (!orgs.length) { console.log(`${SEED_ORG.name} is not here: nothing to do.`); return; }
  for (const { id: orgId } of orgs) {
    let set = 0, skipped = 0;
    for (const seed of SEED_ITEMS) {
      if (!seed.ean || !seed.sku) continue;
      const item = await db.selectFrom('items').select(['id', 'ean']).where('org_id', '=', orgId).where('sku', '=', seed.sku).executeTakeFirst();
      if (!item || item.ean) continue;
      const taken = await db.selectFrom('items').select('id').where('org_id', '=', orgId).where('ean', '=', seed.ean).where('is_archived', '=', 0).executeTakeFirst();
      if (taken) { skipped++; continue; }
      await db.updateTable('items').set({ ean: seed.ean }).where('id', '=', item.id).execute();
      set++;
    }
    console.log(`${SEED_ORG.name} (company ${orgId}): ${set} barcode(s) added${skipped ? `, ${skipped} left (code already used)` : ''}.`);
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => db.destroy());
