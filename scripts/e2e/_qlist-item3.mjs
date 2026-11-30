// The client's query list, item 3: "Service Invoice Number not auto filled"
// (image1: /sales/retainers/new said "Given the next number in the series when
// saved"). Every new document's form shows the number its series will give
// it, read without taking it (GET /api/numbering/next), with the line "Assigned
// on save if someone else takes this one first"; and the number a save assigns
// is the number that was shown.
//
// Used by scripts/e2e/qlist-items.mjs: `await item3(t, { FRESH })`, where t is
// what start() in _sr7-common.mjs returns.

import { today } from './_sr7-common.mjs';

const SERIES = /^[A-Z][A-Z0-9-]*\/\d{2}-\d{2}\/\d+$/;

export async function item3(t, { FRESH }) {
  const { page, check, shot, go, api, idle } = t;
  const tag = String(Date.now()).slice(-6);

  /** The value in the number box: the box is an input, or wraps one. */
  const shown = async (scope = page) => {
    const box = scope.locator('[data-slot="doc-number-next"]').first();
    await box.waitFor({ timeout: 60000 }).catch(() => {});
    for (let i = 0; i < 60; i++) {
      const v = await box.evaluate((n) => (n.tagName === 'INPUT' ? n.value : n.querySelector('input')?.value) || '').catch(() => '');
      if (v) return v;
      await page.waitForTimeout(250);
    }
    return '';
  };
  const hintOn = async (scope = page) => {
    const h = scope.locator('[data-slot="next-number-hint"]').first();
    return (await h.count()) ? (await h.innerText()).trim() : '';
  };
  const peek = async (kind) => (await api('GET', `/api/numbering/next?kind=${kind}`)).body;

  // ── The pages with a form of their own.
  const pages = [
    ['retainer', '/sales/retainers/new', 'service invoice'],
    ['payment-received', '/sales/payments/new', 'payment received'],
    ['invoice', '/sales/invoices/new', 'invoice'],
    ['debit-note', '/sales/debit-notes/new', 'debit note'],
    ['estimate', '/sales/estimates/new', 'quote'],
    ['sales-order', '/sales/sales-orders/new', 'sales order'],
    ['challan', '/sales/challans/new', 'delivery challan'],
    ['credit-note', '/sales/credit-notes/new', 'credit note'],
    ['bill', '/purchases/bills/new', 'bill'],
    ['payment-made', '/purchases/payments/new', 'payment made'],
  ];
  for (const [kind, path, what] of pages) {
    await go(path);
    const v = await shown();
    const api1 = await peek(kind);
    const sentence = await page.getByText('Given the next number in the series when saved').count();
    check(`item 3: the new ${what} form shows its next number (${path})`, SERIES.test(v) && v === api1?.number && !sentence,
      `shown "${v}", series says "${api1?.number}"`);
    const h = await hintOn();
    check(`item 3: the ${what} form says the number is assigned on save`, /Assigned on save if someone else takes this one first/.test(h), h);
    if (kind === 'retainer' || kind === 'payment-received' || kind === 'invoice' || kind === 'payment-made') await shot(`item3-${kind}`);
  }

  // ── The dialogs: purchase orders, vendor credits, expenses, journals.
  const dialogs = [
    ['purchase-order', '/purchases/purchase-orders', /New purchase order/, 'purchase order', SERIES],
    ['vendor-credit', '/purchases/vendor-credits', /New vendor credit/, 'vendor credit', SERIES],
    ['expense', '/purchases/expenses', /New expense/, 'expense', SERIES],
    ['goods-receipt', '/purchases/goods-receipts', /Receive goods/, 'goods receipt', SERIES],
    ['journal', '/accountant/journals', /New journal/, 'journal', /^#\d+$/],
  ];
  for (const [kind, path, button, what, re] of dialogs) {
    await go(path);
    await page.getByRole('button', { name: button }).first().click();
    const dlg = page.getByRole('dialog');
    await dlg.waitFor({ timeout: 60000 }).catch(() => {});
    const v = await shown(dlg);
    const api1 = await peek(kind);
    check(`item 3: the new ${what} dialog shows its next number`, re.test(v) && v === api1?.number, `shown "${v}", series says "${api1?.number}"`);
    const h = await hintOn(dlg);
    check(`item 3: the ${what} dialog says the number is assigned on save`, /Assigned on save/.test(h), h);
    if (kind === 'journal' || kind === 'purchase-order') await shot(`item3-${kind}-dialog`);
    await page.keyboard.press('Escape');
    await idle(300);
  }

  // ── A service invoice saved through the screen gets the number it showed.
  const branchId = String(((await api('GET', '/api/settings')).body?.branches ?? [])[0]?.id ?? '');
  const cust = (await api('POST', '/api/contacts', { kind: 'customer', displayName: `Numbered Buyer ${tag}`, gstTreatment: 'unregistered', stateCode: '33' })).body;
  check('item 3 set-up: a customer', !!cust?.id, JSON.stringify(cust).slice(0, 120));
  await go('/sales/retainers/new');
  const before = await shown();
  await page.locator('[data-slot="retainer-form"] [data-slot="combobox-trigger"]').first().click();
  await page.waitForTimeout(400);
  await page.keyboard.type(`Numbered Buyer ${tag}`, { delay: 15 });
  await page.waitForTimeout(800);
  await page.getByRole('option', { name: new RegExp(`Numbered Buyer ${tag}`) }).first().click();
  await page.waitForTimeout(400);
  await page.locator('[data-slot="retainer-lines"] textarea').first().fill('Advance for the year-end audit');
  await page.locator('[data-slot="retainer-lines"] tbody tr').first().locator('input').first().fill('2500');
  await shot('item3-retainer-filled');
  await page.locator('[data-slot="retainer-save-draft"]').click();
  await page.waitForURL(/\/sales\/retainers\/\d+/, { timeout: 120000 }).catch(() => {});
  await idle(600);
  const savedId = (/\/sales\/retainers\/(\d+)/.exec(page.url()) ?? [])[1];
  const saved = savedId ? (await api('GET', `/api/retainers/${savedId}`)).body : null;
  check('item 3: the service invoice saved with the number its form showed', !!saved?.number && saved.number === before, `shown "${before}", saved "${saved?.number}"`);
  await shot('item3-retainer-saved');

  // ── A payment received: the Payment # shown is the one recorded.
  await go('/sales/payments/new');
  const payShown = await shown();
  const banks = (await api('GET', '/api/masters')).body?.bankAccounts ?? [];
  const bank = banks[0];
  const paid = await api('POST', '/api/payments', {
    kind: 'received', branchId, contactId: String(cust?.id), date: today(), mode: 'neft', amountPaise: 1_000_00,
    bankAccountId: String(bank?.id ?? ''), reference: `Q3-${tag}`,
  });
  check('item 3: the payment received is recorded under the Payment # its form showed', paid.status === 200 && paid.body?.number === payShown,
    `shown "${payShown}", recorded "${paid.body?.number}" (${paid.status}${paid.status !== 200 ? ` ${JSON.stringify(paid.body).slice(0, 160)}` : ''})`);
  // And the form moves on to the next one.
  await go('/sales/payments/new');
  const after = await shown();
  check('item 3: the next payment form shows the number after it', SERIES.test(after) && after !== payShown, `${payShown} → ${after}`);
  void FRESH;
}
