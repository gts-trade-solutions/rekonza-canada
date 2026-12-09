//   BASE=http://localhost:5101 node scripts/hero-shots.mjs [folder]
//
// The landing page's hero (app/page.tsx): the Canadian demo's dashboard, in
// the light and the dark theme, at 2400×1500. Saved into public/ unless a
// folder is given, to look at first.
import { chromium } from 'playwright';
import path from 'node:path';

const BASE = process.env.BASE || 'http://localhost:5101';
const OUT = process.argv[2] || path.join(process.cwd(), 'public');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1200, height: 750 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
page.setDefaultTimeout(120000);
await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
await page.locator('#email').fill('canada.demo@example.com');
await page.locator('#password').fill('Rekonza@2026');
await page.locator('button[type=submit]').click();
await page.waitForURL(/\/dashboard/);
const settle = async () => {
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(2500);
};
await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded' });
await settle();
await page.evaluate(() => localStorage.setItem('rekonza-theme', 'light'));
await page.reload({ waitUntil: 'domcontentloaded' });
await settle();
await page.screenshot({ path: path.join(OUT, 'product-dashboard.png') });
await page.evaluate(() => localStorage.setItem('rekonza-theme', 'dark'));
await page.reload({ waitUntil: 'domcontentloaded' });
await settle();
await page.screenshot({ path: path.join(OUT, 'product-dashboard-dark.png') });
await page.evaluate(() => localStorage.setItem('rekonza-theme', 'light'));
await browser.close();
console.log('saved');
