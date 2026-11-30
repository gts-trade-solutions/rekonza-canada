// The client's query list, item 5: "Need to add the uncategorised tab in
// payment made page (in purchase) and payment received page (in Sales)".
//
// Purchases → Payments Made and Sales → Payments Received get an
// "Uncategorised" tab listing banking's unmatched lines (money out, money in)
// with banking's best match. "Record as payment" opens the payment form filled
// from the line and saving it matches the line; "Match" matches a line to a
// payment already recorded. The step brings its own statement lines (a vendor
// payment, a customer receipt, and a line paid by a payment already in the
// books), in a new company and on the demo book alike, so it never takes the
// demo's own lines.
//
// Run from scripts/e2e/qlist-items.mjs:  await item5(t, { FRESH })

import { today } from './_sr7-common.mjs';

export async function item5(t, { FRESH }) {
  const { page, check, shot, go, api, idle } = t;
  const tag = String(Date.now()).slice(-6);
  const d = today();

  // ── What the step works on: a bank account, a vendor, a customer, three lines.
  const masters = (await api('GET', '/api/masters')).body;
  const branchId = String((masters?.branches ?? []).find((b) => b.isPrimary)?.id ?? masters?.branches?.[0]?.id ?? '');
  let bankId;
  let bankName;
  if (FRESH) {
    bankName = `Uncat Current ${tag}`;
    const acct = await api('POST', '/api/banking/accounts', { kind: 'bank', name: bankName, accountNumber: `0005${tag}`, ifsc: 'HDFC0000005', bankName: 'HDFC Bank', openingBalancePaise: 0, openingDate: '2026-04-01' });
    check('item 5 set-up: a bank account', acct.status === 200 && !!acct.body?.id, `${acct.status} ${JSON.stringify(acct.body).slice(0, 160)}`);
    bankId = String(acct.body?.id);
  } else {
    const bank = (masters?.bankAccounts ?? []).find((b) => b.kind === 'bank');
    bankId = String(bank?.id);
    bankName = bank?.name;
  }
  const vendorName = `Uncat Vendor ${tag}`;
  const customerName = `Uncat Customer ${tag}`;
  const vendor = (await api('POST', '/api/contacts', { kind: 'vendor', displayName: vendorName, gstTreatment: 'unregistered', stateCode: '33' })).body;
  const customer = (await api('POST', '/api/contacts', { kind: 'customer', displayName: customerName, gstTreatment: 'unregistered', stateCode: '33' })).body;
  check('item 5 set-up: a vendor and a customer', !!vendor?.id && !!customer?.id);

  const outNarr = `NEFT DR UNCAT VENDOR ${tag}`;
  const inNarr = `NEFT CR UNCAT CUSTOMER ${tag}`;
  const matchNarr = `NEFT DR MATCH ME ${tag}`;
  const imp = await api('POST', '/api/banking/import', {
    bankAccountId: bankId, filename: `uncat-${tag}.csv`, rows: [
      { date: d, narration: outNarr, reference: `UTR${tag}`, withdrawalPaise: 2_517_37 },
      { date: d, narration: inNarr, reference: `CR${tag}`, depositPaise: 7_043_19 },
      { date: d, narration: matchNarr, withdrawalPaise: 1_111_11 },
    ],
  });
  check('item 5 set-up: a statement with a vendor payment, a customer receipt and a third line', imp.status === 200 && imp.body?.imported === 3, `${imp.status} ${JSON.stringify(imp.body).slice(0, 160)}`);
  // A payment already in the books for the third line (recorded after the import, so the import cannot match it itself).
  const existing = await api('POST', '/api/payments', { kind: 'made', branchId, contactId: String(vendor?.id), date: d, mode: 'neft', bankAccountId: bankId, amountPaise: 1_111_11, reference: `PRE${tag}`, allocations: [] });
  check('item 5 set-up: a payment of ₹1,111.11 already recorded through the account', existing.status === 200, `${existing.status} ${JSON.stringify(existing.body).slice(0, 160)}`);
  const existingNo = existing.body?.number;

  const lineId = async (direction, narration) =>
    ((await api('GET', `/api/banking/uncategorised?direction=${direction}`)).body?.lines ?? []).find((l) => l.narration === narration)?.id ?? null;
  const outId = await lineId('out', outNarr);
  const inId = await lineId('in', inNarr);
  const matchId = await lineId('out', matchNarr);
  check('item 5: the three lines are uncategorised in their direction (API)', !!outId && !!inId && !!matchId, `${outId} ${inId} ${matchId}`);
  check('item 5: a money-in line is not offered on Payments Made', !(await lineId('out', inNarr)));

  // ── Payments Made: the tab, its count, the lines.
  await go('/purchases/payments');
  const tab = page.locator('[data-slot="payments-uncategorised-tab"]');
  await tab.waitFor({ state: 'visible', timeout: 60000 }).catch(() => {});
  check('item 5: Payments Made has an Uncategorised tab', await tab.isVisible());
  await tab.click();
  await idle(800);
  // The tab's count shows "…" until its request answers (slow on a busy dev server): wait for the figure.
  const tabCount = async () => {
    const el = page.locator('[data-slot="payments-uncategorised-count"]');
    await page.waitForFunction(() => /^\d+$/.test(document.querySelector('[data-slot="payments-uncategorised-count"]')?.textContent?.trim() ?? ''), null, { timeout: 60000 }).catch(() => {});
    return Number((await el.innerText().catch(() => '0')).trim());
  };
  const row = (narration) => page.locator('[data-slot="uncat-row"]').filter({ hasText: narration });
  await row(outNarr).waitFor({ state: 'visible', timeout: 60000 }).catch(() => {});
  const countOut = (await tabCount());
  const apiOut = (await api('GET', '/api/banking/uncategorised?direction=out&limit=1')).body?.count;
  check('item 5: the tab counts the money-out lines', countOut >= 2 && countOut === apiOut, `tab ${countOut}, API ${apiOut}`);
  check('item 5: the vendor line is listed with its bank account and amount', await row(outNarr).isVisible() && /2,517\.37/.test(await row(outNarr).innerText()) && (await row(outNarr).innerText()).includes(bankName),
    (await row(outNarr).innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200));
  check('item 5: the deposit is not on Payments Made', (await row(inNarr).count()) === 0);
  const bestText = await row(matchNarr).locator('[data-slot="uncat-best"]').innerText().catch(() => '');
  check('item 5: the third line shows the recorded payment as its best match', !!existingNo && bestText.includes(existingNo), bestText);
  await shot('item5-payments-made-uncategorised');

  // Match: the third line to the payment already recorded.
  await row(matchNarr).locator('[data-slot="uncat-match"]').click();
  const dlg = page.locator('[data-slot="uncat-match-dialog"]');
  await dlg.waitFor({ state: 'visible', timeout: 30000 }).catch(() => {});
  const option = dlg.locator(`[data-slot="uncat-match-option"][data-number="${existingNo}"]`);
  await option.waitFor({ state: 'visible', timeout: 60000 }).catch(() => {});
  check('item 5: Match offers the recorded payment, marked best match', await option.isVisible() && (await option.locator('[data-slot="uncat-match-best"]').count()) === 1);
  await shot('item5-match-dialog');
  await option.locator('[data-slot="uncat-match-confirm"]').click();
  await row(matchNarr).waitFor({ state: 'detached', timeout: 60000 }).catch(() => {});
  check('item 5: once matched, the line leaves the tab', (await row(matchNarr).count()) === 0);
  await page.waitForTimeout(1200);
  const countAfterMatch = (await tabCount());
  check('item 5: the tab’s count drops by one', countAfterMatch === countOut - 1, `${countOut} → ${countAfterMatch}`);
  const matched = (await api('GET', `/api/banking/transactions/${matchId}`)).body;
  check('item 5: banking shows the line matched to that payment', matched?.line?.status === 'matched' && matched?.links?.some((l) => l.type === 'payment' && l.id === String(existing.body?.id)),
    JSON.stringify(matched?.links ?? []).slice(0, 200));

  // Record as payment: the vendor line becomes a payment made.
  await row(outNarr).locator('[data-slot="uncat-record-payment"]').click();
  await page.waitForURL(/\/purchases\/payments\/new\?/, { timeout: 90000 }).catch(() => {});
  await idle(800);
  const banner = page.locator('[data-slot="payment-from-bank-line"]');
  check('item 5: the payment form opens from the line', page.url().includes(`bank_line=${outId}`) && await banner.isVisible(), page.url());
  check('item 5: it is filled with the line’s amount and reference', /2,517\.37/.test(await banner.innerText()) && (await page.getByPlaceholder('UTR / cheque no.').inputValue()) === `UTR${tag}`);
  check('item 5: the date is the line’s', (await page.locator('main input[type="date"]').first().inputValue()) === d);
  check('item 5: the account is the line’s', (await page.locator('main').innerText()).includes(bankName));
  await page.locator('main [data-slot="combobox-trigger"]').first().click();
  await page.waitForTimeout(400);
  await page.keyboard.type(vendorName, { delay: 15 });
  await page.waitForTimeout(800);
  await page.getByRole('option', { name: new RegExp(vendorName) }).first().click();
  await idle(600);
  await shot('item5-record-payment-made-form');
  await page.locator('[data-slot="save-payment"]').click();
  await page.waitForURL(/\/purchases\/payments\?tab=uncategorised/, { timeout: 90000 }).catch(() => {});
  await idle(1000);
  check('item 5: saving returns to the Uncategorised tab', page.url().includes('tab=uncategorised') && (await page.locator('[data-slot="payments-uncategorised-tab"][data-active="true"]').count()) === 1, page.url());
  check('item 5: the recorded line has left the tab', (await row(outNarr).count()) === 0);
  const outAfter = (await api('GET', `/api/banking/transactions/${outId}`)).body;
  const madeLink = outAfter?.links?.find((l) => l.type === 'payment');
  check('item 5: the bank line is matched to the new payment', outAfter?.line?.status === 'matched' && !!madeLink, JSON.stringify(outAfter?.links ?? []).slice(0, 200));
  const made = madeLink ? (await api('GET', `/api/payments/${madeLink.id}`)).body : null;
  check('item 5: the payment exists, to the vendor, ₹2,517.37 through the line’s account', !!made && String(made.contactId) === String(vendor?.id) && made.amountPaise === 2_517_37 && String(made.bankAccountId) === bankId,
    JSON.stringify(made ?? {}).slice(0, 200));
  await shot('item5-payments-made-after-record');

  // ── Payments Received: the deposit becomes a receipt.
  await go('/sales/payments');
  const rtab = page.locator('[data-slot="payments-uncategorised-tab"]');
  await rtab.waitFor({ state: 'visible', timeout: 60000 }).catch(() => {});
  check('item 5: Payments Received has an Uncategorised tab', await rtab.isVisible());
  await rtab.click();
  await row(inNarr).waitFor({ state: 'visible', timeout: 60000 }).catch(() => {});
  const countIn = (await tabCount());
  check('item 5: the tab counts the money-in lines', countIn >= 1 && countIn === (await api('GET', '/api/banking/uncategorised?direction=in&limit=1')).body?.count, String(countIn));
  check('item 5: the deposit is listed; the withdrawals are not', await row(inNarr).isVisible() && /7,043\.19/.test(await row(inNarr).innerText()) && (await row(outNarr).count()) === 0);
  await shot('item5-payments-received-uncategorised');
  await row(inNarr).locator('[data-slot="uncat-record-payment"]').click();
  await page.waitForURL(/\/sales\/payments\/new\?/, { timeout: 90000 }).catch(() => {});
  await idle(800);
  check('item 5: the receipt form opens from the deposit', page.url().includes(`bank_line=${inId}`) && await page.locator('[data-slot="payment-from-bank-line"]').isVisible(), page.url());
  await page.locator('[data-slot="payment-form"] [data-slot="combobox-trigger"]').first().click();
  await page.waitForTimeout(400);
  await page.keyboard.type(customerName, { delay: 15 });
  await page.waitForTimeout(800);
  await page.getByRole('option', { name: new RegExp(customerName) }).first().click();
  await idle(600);
  // Amount Received is the first figure on the form.
  const amountShown = await page.locator('main input[type="number"]').first().inputValue().catch(() => '');
  check('item 5: Amount Received is the deposit', /^7,?043\.19$/.test(amountShown), amountShown);
  // No invoice is open, so it is an advance: if the book asks what for, it is for goods (no GST until the invoice).
  const goods = page.locator('[data-slot="advance-for-goods"]');
  if (await goods.isVisible().catch(() => false) && !(await goods.isChecked())) await goods.check();
  await shot('item5-record-receipt-form');
  await page.locator('[data-slot="save-payment"]').click();
  await page.waitForURL(/\/sales\/payments\?tab=uncategorised/, { timeout: 90000 }).catch(() => {});
  await idle(1000);
  check('item 5: saving the receipt returns to the Uncategorised tab', page.url().includes('tab=uncategorised'), page.url());
  check('item 5: the deposit has left the tab', (await row(inNarr).count()) === 0);
  const inAfter = (await api('GET', `/api/banking/transactions/${inId}`)).body;
  const inLink = inAfter?.links?.find((l) => l.type === 'payment');
  const rec = inLink ? (await api('GET', `/api/payments/${inLink.id}`)).body : null;
  check('item 5: the deposit is matched to a receipt from the customer of ₹7,043.19', inAfter?.line?.status === 'matched' && !!rec && String(rec.contactId) === String(customer?.id) && rec.amountPaise === 7_043_19,
    JSON.stringify(rec ?? inAfter ?? {}).slice(0, 200));
  await shot('item5-payments-received-after-record');
}
