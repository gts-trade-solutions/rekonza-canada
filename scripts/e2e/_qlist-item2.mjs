// Query list items 2 and 4 — "Autofill the HSN and SAC code wise when we enter
// the SAC and HSN box in item box" and "SAC code not auto filled in item list"
// (New Item → Service → SAC 9983 said "No matches found").
//
// On the screen, as the client would: New Item → Service → type 9983 in the
// SAC box → codes from GSTN's HSN/SAC master appear; 996754 fills 5%, 998311
// fills 18%; New Item → Goods → 8708 lists its 8-digit codes; a full code typed
// and left is kept; the item saves with its code and the item list finds it by
// that code; a new invoice's line HSN box offers the master's codes too.
// Called from scripts/e2e/qlist-items.mjs with the object start() returns.

export async function item2(t, { FRESH }) {
  const { page, check, shot, go, api, idle } = t;
  const tag = String(Date.now()).slice(-6);

  const box = (slot) => page.locator(`[data-slot="${slot}"] [data-slot="combobox-trigger"]`).first();
  const search = () => page.getByPlaceholder('Type the code or what it is').last();
  // The code list's rows (div role=option), not the <option>s of the form's native dropdowns (Unit, Account).
  const options = () => page.locator('div[role="option"]');
  const typeIn = async (slot, text) => {
    await box(slot).click();
    await search().fill(text);
    // The box asks the server a moment after typing stops.
    await page.waitForTimeout(700);
    await idle(300);
  };

  // ── The API itself, as the box asks it.
  const r = await api('GET', '/api/hsn-codes/search?q=9983&kind=service');
  check('item 2: GET /api/hsn-codes/search answers 9983 with SAC codes', r.status === 200 && r.body?.hits?.some((h) => h.code === '998311'), `${r.status} ${r.body?.hits?.length ?? 0} hits`);
  check('item 2: 998311 carries 18% from the rate notification', r.body?.hits?.find((h) => h.code === '998311')?.ratePct === 18);

  // ── New Item → Service → SAC 9983.
  await go('/sales/items/new');
  await page.locator('[data-slot="item-kind"]').getByText('Service', { exact: true }).click();
  await idle(200);
  await page.locator('#item-name').fill(`Consulting retainer ${tag}`);
  await typeIn('item-hsn-picker', '9983');
  const n9983 = await options().count();
  const noMatch = await page.getByText('No matches found').count();
  check('item 2: typing 9983 in the SAC box lists codes (not "No matches found")', n9983 > 3 && noMatch === 0, `${n9983} options`);
  check('item 2: 998311 Management consulting is offered', (await options().filter({ hasText: '998311' }).count()) > 0);
  check('item 2: only SAC codes are offered for a service', (await options().allInnerTexts()).filter((x) => /^\s*\d/.test(x)).every((x) => x.trim().startsWith('99')));
  await shot('item2-sac-9983-options');

  // A 5% code shows the rate is filled from the code, not the 18% default.
  await search().fill('996754');
  await page.waitForTimeout(700); await idle(300);
  await options().filter({ hasText: '996754' }).first().click();
  await idle(300);
  check('item 2: choosing SAC 996754 fills GST 5%', /5 %/.test(await page.locator('[data-slot="gst-rate"]').innerText()), await page.locator('[data-slot="gst-rate"]').innerText());
  const filledDesc = await page.getByRole('textbox', { name: 'Description', exact: true }).inputValue();
  check('item 2: a code typed or chosen fills the empty Description with what the code is (from the GST master)', filledDesc.trim().length > 5 && filledDesc !== filledDesc.toUpperCase(), filledDesc.slice(0, 90));
  await typeIn('item-hsn-picker', '9983');
  await options().filter({ hasText: '998311' }).first().click();
  await idle(300);
  check('item 2: choosing 998311 fills the code', /998311/.test(await box('item-hsn-picker').innerText()));
  check('item 2: choosing 998311 fills GST 18%', /18 %/.test(await page.locator('[data-slot="gst-rate"]').innerText()), await page.locator('[data-slot="gst-rate"]').innerText());
  check('item 2: the code is shown as valid', (await page.locator('[data-slot="hsn-valid"]').count()) > 0);
  await shot('item2-sac-998311-chosen');

  // Save on the screen and read the item back.
  await page.getByRole('spinbutton', { name: 'Selling Price', exact: true }).fill('5000');
  // Purchase Information is ticked on a new item, so its Cost Price is asked for too.
  const cost = page.getByRole('spinbutton', { name: 'Cost Price', exact: true });
  if (await cost.isEnabled().catch(() => false)) await cost.fill('3000');
  await page.locator('[data-slot="item-save"]').click();
  await page.waitForURL((u) => !/\/sales\/items\/new/.test(String(u)), { timeout: 60000 }).catch(() => {});
  await idle(600);
  const saved = (await api('GET', `/api/items?search=${encodeURIComponent(`Consulting retainer ${tag}`)}`)).body;
  const svc = (saved?.items ?? []).find((i) => i.name === `Consulting retainer ${tag}`);
  check('item 2: the description filled from the code is saved with the item', (svc?.description ?? '').trim().length > 5, (svc?.description ?? '').slice(0, 80));
  check('item 2: the service saves with SAC 998311 and 18%', svc?.hsnSac === '998311' && Number(svc?.gstRatePct) === 18, JSON.stringify(svc ? { hsn: svc.hsnSac, rate: svc.gstRatePct } : await page.locator('[data-slot="item-error"]').innerText().catch(() => 'not saved')));

  // ── Item 4: the item list finds it by its SAC.
  await go('/sales/items');
  // A page-level list hands its search to the top bar (Zoho's "Search in Items"); a list inside a page keeps its own box.
  const ownBox = page.getByPlaceholder('Search item, SKU or HSN…');
  if (await ownBox.count()) await ownBox.fill('998311');
  else await page.locator('header input[placeholder^="Search"]').first().fill('998311');
  await idle(400);
  check('item 4: the item list finds the service by its SAC 998311', (await page.getByText(`Consulting retainer ${tag}`).count()) > 0);
  await shot('item2-item-list-by-sac');

  // ── New Item → Goods → HSN 8708.
  await go('/sales/items/new');
  await page.locator('#item-name').fill(`Brake pad set ${tag}`);
  await typeIn('item-hsn-picker', '8708');
  // The "Use this HSN code" row at the foot is an action, not a code.
  const goodsTexts = (await options().allInnerTexts()).filter((x) => !/^\s*\+?\s*Use this/i.test(x));
  check('item 2: typing 8708 for goods lists the heading and the codes under it', goodsTexts.length > 5 && goodsTexts.every((x) => x.trim().startsWith('8708')), `${goodsTexts.length} options`);
  const eight = options().filter({ hasText: /^\s*8708\d{4}/ }).first();
  check('item 2: 8-digit tariff items are offered', (await eight.count()) > 0);
  await shot('item2-hsn-8708-options');
  const eightCode = ((await eight.innerText()).match(/8708\d{4}/) ?? [''])[0];
  await eight.click();
  await idle(300);
  check(`item 2: choosing ${eightCode} fills the HSN box`, (await box('item-hsn-picker').innerText()).includes(eightCode));

  // A full code typed and left (clicking away) is kept, without choosing it.
  await box('item-hsn-picker').click();
  await search().fill('87083000');
  await page.waitForTimeout(900); await idle(300);
  await page.locator('#item-name').click({ force: true });
  await idle(500);
  if (!(await box('item-hsn-picker').innerText()).includes('87083000')) {
    // The popup can swallow the first click away; a second one closes it.
    await page.mouse.click(5, 5); await idle(500);
  }
  check('item 2: a full code typed and left is kept (87083000)', (await box('item-hsn-picker').innerText()).includes('87083000'), await box('item-hsn-picker').innerText());
  check('item 2: a goods code from the master says to check the rate', (await page.locator('[data-slot="hsn-rate-note"]').count()) > 0, FRESH ? 'fresh company' : 'demo book');
  await shot('item2-hsn-typed-kept');

  // ── A new invoice: the line's HSN box offers the master's codes too.
  await go('/sales/invoices/new');
  await typeIn('line-hsn-picker', '998314');
  const lineOpt = options().filter({ hasText: '998314' }).first();
  check('item 2: an invoice line\'s HSN box offers master codes (998314)', (await lineOpt.count()) > 0);
  await shot('item2-invoice-line-options');
  if (await lineOpt.count()) {
    await lineOpt.click();
    await idle(300);
    check('item 2: choosing it fills the line\'s code', (await box('line-hsn-picker').innerText()).includes('998314'));
  }
  await shot('item2-invoice-line-chosen');
}
