// A load test of a running copy: many people using the app at once.
//
//   node scripts/load-test.mjs                      25 users for 60 seconds on :5101
//   LOAD_USERS=50 LOAD_SECONDS=120 LOAD_BASE=https://books.example node scripts/load-test.mjs
//
// Each virtual user signs in as one of two companies (the Indian and the
// Canadian demo; one session per company, shared, so the sign-in limit is not
// tripped) and keeps opening what people open all day: the dashboard, lists of
// invoices, bills and customers, search, the trial balance, profit and loss,
// balance sheet and receivables ageing, and the Canadian payroll and sales tax
// screens. It only reads.
//
// Targets (docs/performance.md): no errors, 95% of requests under 1.5 seconds
// and 99% under 3 seconds. Writes .local/load-test.json.

import { writeFileSync, mkdirSync } from 'node:fs';

const BASE = (process.env.LOAD_BASE || 'http://127.0.0.1:5101').replace(/\/$/, '');
const USERS = Number(process.env.LOAD_USERS) || 25;
const SECONDS = Number(process.env.LOAD_SECONDS) || 60;
const P95_MS = 1_500;
const P99_MS = 3_000;
const LOGINS = [
  { name: 'India', email: process.env.LOAD_A_EMAIL || 'arun@raceautospares.in', password: process.env.LOAD_A_PASSWORD || 'Rekonza@2026', canadian: false },
  { name: 'Canada', email: process.env.LOAD_B_EMAIL || 'canada.demo@example.com', password: process.env.LOAD_B_PASSWORD || 'Rekonza@2026', canadian: true },
];
const year = new Date().getFullYear();
const COMMON = [
  '/api/auth/me', `/api/dashboard?from=${year}-01-01&to=${year}-12-31&fyStart=${year}-01-01`, '/api/invoices', '/api/bills', '/api/contacts?kind=customer', '/api/search?q=pa',
  `/api/reports?report=trial-balance&to=${year}-12-31`, `/api/reports?report=profit-and-loss&from=${year}-01-01&to=${year}-12-31`,
  `/api/reports?report=balance-sheet&to=${year}-12-31`, `/api/reports?report=ar-ageing&to=${year}-12-31`,
];
const CANADA = ['/api/payroll/canada?view=runs', `/api/sales-tax?year=${year}`, '/api/pad', '/api/payroll/canada?view=employees'];

async function signIn(who) {
  const r = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ email: who.email, password: who.password }) });
  if (r.status !== 200) throw new Error(`${who.name}: sign-in answered ${r.status} ${await r.text()}`);
  return (r.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
}

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;

async function main() {
  const sessions = await Promise.all(LOGINS.map(async (l) => ({ ...l, cookie: await signIn(l) })));
  console.log(`\n  ${USERS} users for ${SECONDS}s against ${BASE}\n`);
  const times = [];
  const byPath = new Map();
  const errors = new Map();
  const end = Date.now() + SECONDS * 1000;
  const user = async (n) => {
    const s = sessions[n % sessions.length];
    const paths = s.canadian ? [...COMMON, ...CANADA] : COMMON;
    let k = n;
    while (Date.now() < end) {
      const p = paths[k++ % paths.length];
      const t = performance.now();
      let status = 0;
      try {
        const r = await fetch(`${BASE}${p}`, { headers: { cookie: s.cookie } });
        await r.arrayBuffer();
        status = r.status;
      } catch { status = -1; }
      const ms = performance.now() - t;
      times.push(ms);
      const key = p.split('?')[0] + (p.includes('report=') ? `?${/report=[\w-]+/.exec(p)[0]}` : '');
      (byPath.get(key) ?? byPath.set(key, []).get(key)).push(ms);
      if (status !== 200) errors.set(`${key} → ${status}`, (errors.get(`${key} → ${status}`) ?? 0) + 1);
      // A person reads what they opened before the next click: a short think time.
      await new Promise((r) => setTimeout(r, 200 + Math.random() * 300));
    }
  };
  await Promise.all(Array.from({ length: USERS }, (_, i) => user(i)));
  const sorted = [...times].sort((a, b) => a - b);
  const total = times.length;
  const errCount = [...errors.values()].reduce((a, b) => a + b, 0);
  const summary = { users: USERS, seconds: SECONDS, requests: total, perSecond: +(total / SECONDS).toFixed(1), errors: errCount, p50: Math.round(pct(sorted, 50)), p95: Math.round(pct(sorted, 95)), p99: Math.round(pct(sorted, 99)), max: Math.round(sorted.at(-1) ?? 0) };
  console.log('  Screen'.padEnd(46) + 'n'.padStart(6) + 'p50'.padStart(8) + 'p95'.padStart(8));
  for (const [k, v] of [...byPath.entries()].sort()) {
    const s = [...v].sort((a, b) => a - b);
    console.log(`  ${k.padEnd(44)}${String(v.length).padStart(6)}${String(Math.round(pct(s, 50))).padStart(8)}${String(Math.round(pct(s, 95))).padStart(8)}`);
  }
  for (const [k, n] of errors) console.log(`  error: ${k} ×${n}`);
  const pass = errCount === 0 && summary.p95 <= P95_MS && summary.p99 <= P99_MS;
  console.log(`\n  ${pass ? 'PASS' : 'FAIL'}: ${total} requests (${summary.perSecond}/s), ${errCount} errors, p50 ${summary.p50} ms, p95 ${summary.p95} ms (target ${P95_MS}), p99 ${summary.p99} ms (target ${P99_MS}), max ${summary.max} ms\n`);
  mkdirSync('.local', { recursive: true });
  writeFileSync('.local/load-test.json', JSON.stringify({ base: BASE, at: new Date().toISOString(), summary, errors: Object.fromEntries(errors) }, null, 2));
  process.exit(pass ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
