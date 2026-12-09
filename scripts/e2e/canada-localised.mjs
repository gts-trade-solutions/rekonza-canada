//   BASE=http://localhost:5101 SHOTS=<folder> node scripts/e2e/canada-localised.mjs
//
// A Canadian company reads its own country's words, year and taxes on the
// screens the 2026-12-09 sweep changed: Tax Deadlines, packing slips (India's
// delivery challans), Settings without PAN or TAN, numbering in a calendar
// year, budgets by calendar year, and an assistant offered Canada's tax tools.
// Signed in as the Canadian demo's own user. It only reads, so it is safe to
// run against the live demo; WRITE=1 also marks a return filed through the
// screen and takes the mark off again (local only).
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE || 'http://localhost:5101';
const SHOTS = process.env.SHOTS || path.join(process.cwd(), 'shots');
const EMAIL = process.env.EMAIL || 'canada.demo@example.com';
const PASSWORD = process.env.PASSWORD || 'Rekonza@2026';
const WRITE = process.env.WRITE === '1';
mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
const page = await ctx.newPage();
page.setDefaultTimeout(60000);
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message.slice(0, 200)}`));
page.on('console', (m) => { if (m.type() === 'error' && !/favicon|DevTools/i.test(m.text())) errors.push(`console: ${m.text().slice(0, 200)}`); });
page.on('response', (r) => { if (r.status() >= 500) errors.push(`HTTP ${r.status()} ${r.url().replace(BASE, '')}`); });

let pass = 0, fail = 0;
const check = (label, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`); ok ? pass++ : fail++; };
const idle = async (ms = 600) => { await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {}); await page.waitForTimeout(ms); };
const shot = async (name) => { await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }); console.log(`      shot ${name}.png`); };
const go = async (p) => { await page.goto(`${BASE}${p}`, { waitUntil: 'domcontentloaded', timeout: 120000 }); await idle(); };
const api = (url) => page.evaluate(async (u) => {
  const r = await fetch(u);
  return { status: r.status, json: await r.json().catch(() => null) };
}, url);
const text = async () => (await page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ');
const sidebar = async () => (await page.locator('aside, nav').first().innerText().catch(() => '')).replace(/\s+/g, ' ');

try {
  await go('/login');
  await page.locator('#email').fill(EMAIL);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('button[type=submit]').click();
  await page.waitForURL(/\/(dashboard|change-password|two-step-setup)/, { timeout: 120000 });
  await go('/dashboard');
  const masters = (await api('/api/masters')).json;
  check('signed in to a Canadian company', masters?.org?.country === 'CA', masters?.org?.name);
  check('its year reads FY 2026, not 2026-27', /^FY 2026$/.test(masters?.org?.fiscalYearLabel ?? ''), masters?.org?.fiscalYearLabel);

  // Tax deadlines
  const dl = await api('/api/sales-tax/deadlines');
  const rows = dl.json?.deadlines ?? dl.json?.rows ?? [];
  check('the deadlines API answers', dl.status === 200 && Array.isArray(rows) && rows.length > 0, `${dl.status} · ${rows.length} deadlines`);
  check('with the GST/HST return among them', rows.some((r) => /GST\/HST/.test(r.title)), rows.slice(0, 4).map((r) => `${r.title} ${r.dueDate}`).join(' | '));
  check('and nothing of India\'s', !rows.some((r) => /GSTR|TDS|PF|ESI|Advance tax/i.test(r.title)));
  await go('/sales-tax/deadlines');
  const dlText = await text();
  check('the Tax deadlines screen opens', /Tax deadlines/i.test(dlText) && /GST\/HST/.test(dlText), dlText.slice(0, 120));
  await shot('cal-01-deadlines');
  check('the menu offers Tax Deadlines', /Tax Deadlines/.test(await sidebar()));
  check('a past return is still listed, as not marked filed or filed', rows.some((r) => !r.tracked && r.dueDate < dl.json.today && (r.status === 'unmarked' || r.status === 'done')),
    rows.filter((r) => !r.tracked && r.dueDate < dl.json.today).map((r) => `${r.key} ${r.status}`).join(', '));
  check('quarters read as months', rows.some((r) => /^Q[1-4] · [A-Z][a-z]{2}–[A-Z][a-z]{2} \d{4}$/.test(r.periodLabel)), rows.find((r) => r.key.startsWith('gsthst'))?.periodLabel);
  if (WRITE) {
    const target = rows.find((r) => !r.tracked && r.status === 'unmarked');
    if (target) {
      const row = page.locator('[data-slot=tax-deadline]').filter({ hasText: target.title }).filter({ hasText: target.periodLabel }).first();
      await row.locator('[data-slot=mark-filed]').click();
      await page.locator('[data-slot=filed-confirmation]').fill('E2E-0001');
      await page.locator('[data-slot=mark-filed-save]').click();
      await idle(800);
      check('a return is marked filed from the screen', /Filed/.test(await row.innerText()), (await row.innerText()).replace(/\s+/g, ' ').slice(0, 160));
      await shot('cal-01b-marked-filed');
      await row.locator('[data-slot=unmark-filed]').click();
      await idle(800);
      check('and the mark comes off again', /Not marked filed/.test(await row.innerText()));
    } else check('a return to mark filed', false, 'none past its date and unmarked');
  }

  // Packing slips
  await go('/sales/challans');
  const slips = await text();
  check('India\'s delivery challan is a packing slip', /Packing Slips/.test(slips) && !/Delivery Challan/i.test(slips), slips.slice(0, 120));
  check('in the menu too', /Packing Slips/.test(await sidebar()) && !/Delivery Challans/.test(await sidebar()));
  await shot('cal-02-packing-slips');
  await go('/sales/challans/new');
  const form = await text();
  check('its form asks for a reason, and says GST/HST', /Reason/.test(form) && /GST\/HST/.test(form) && !/Challan Type/.test(form));
  await go('/settings/preferences/delivery-challans');
  check('its preferences are Packing Slips', /Packing Slips/.test(await text()));

  // Settings
  await go('/settings');
  const settings = await text();
  check('Settings shows the GST/HST number and no PAN or TAN', /GST\/HST/.test(settings) && !/\bPAN\b|\bTAN\b/.test(settings));
  await shot('cal-03-settings');

  // Numbering
  const num = await api('/api/settings/numbering');
  const series = num.json?.series ?? [];
  const inv = series.find((s) => s.docType === 'INV');
  check('numbering runs in the calendar year', inv?.fyLabel === '2026', inv?.fyLabel);
  check('with Canada\'s names and no GST length limit', inv?.label === 'Invoices' && inv?.gst === false, `${inv?.label} · gst ${inv?.gst}`);
  check('and lists the company-wide series (receipts, bills)', series.some((s) => s.scope === 'org'), series.filter((s) => s.scope === 'org').map((s) => s.docType).join(', '));

  // Budgets
  const bud = await api('/api/budgets');
  check('budgets read the calendar year', bud.status === 200 && /^2026/.test(bud.json?.fy ?? ''), `${bud.status} ${bud.json?.fy ?? ''}`);

  // Payment batches: Canada's EFT file, and a proper name in the tab
  await go('/purchases/payment-batches');
  const batches = await text();
  const title = await page.title();
  check('payment batches speak of the CPA-005 EFT file, not RTGS', /CPA-005/.test(batches) && !/RTGS|lakh/.test(batches));
  check('and the tab is named, not the address', !/payment-batches|\/purchases/.test(title), title);
  await shot('cal-04-payment-batches');

  // A cheque to a supplier prints as a Canadian cheque
  const made = (await api('/api/payments?kind=made')).json?.payments ?? [];
  const cheque = made.find((p) => p.mode === 'cheque');
  check('the demo has a supplier paid by cheque', !!cheque, made.map((p) => `${p.number} ${p.mode}`).join(', '));
  if (cheque) {
    await go(`/purchases/payments/${cheque.id}/cheque`);
    const leaf = page.locator('[data-slot=cheque-leaf]');
    const leafText = (await leaf.innerText().catch(() => '')).replace(/\s+/g, ' ');
    check('the cheque is the CPA 006 layout, in dollars', (await leaf.getAttribute('data-layout')) === 'cpa-006' && /\/100 Dollars/.test(leafText) && /\$\*\*[\d,]+\.\d{2}/.test(leafText), leafText.slice(0, 160));
    check('with no rupees, lakh or A/c Payee', !/Rupees|Lakh|A\/c Payee|\/-/.test(leafText) && !/A\/c Payee/.test(await text()));
    await shot('cal-05-cheque');
  }

  // Analytics and charts in Canadian units
  await go('/dashboard');
  const home = await text();
  check('the dashboard reads Fiscal year 2026, with no lakh on its axes', /Fiscal year 2026/.test(home) && !/\$[\d.]+L\b|\$[\d.]+Cr\b/.test(home), (home.match(/\$[\d.]+[KLMC]r?\b/g) ?? []).slice(0, 6).join(' '));

  // Assistant
  const ai = await api('/api/ai/status');
  check('the assistant hides no India-only area from a Canadian company', ai.status === 200 && !(ai.json?.hidden ?? []).some((h) => /GSTR|TDS|PF/i.test(h)), JSON.stringify(ai.json?.hidden ?? []).slice(0, 160));

  check('no page errors', errors.length === 0, errors.slice(0, 4).join(' | '));
} catch (e) {
  check('ran to the end', false, String(e?.message ?? e).slice(0, 300));
  await shot('cal-error').catch(() => {});
} finally {
  console.log(`\n${pass} passed, ${fail} failed`);
  await browser.close();
  process.exit(fail ? 1 : 0);
}
