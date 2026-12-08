// An automated security scan of a running copy of the app: the checks an
// external penetration test starts with, run by us before one is booked
// (docs/security-testing.md). It reads; the only things it writes are failed
// sign-ins for an address that has no account, and one session it signs out.
//
//   node scripts/security-scan.mjs                       the app on :5101
//   SCAN_BASE=https://books.example node scripts/security-scan.mjs
//
// Two companies' logins are needed for the cross-company checks:
//   SCAN_A_EMAIL / SCAN_A_PASSWORD   (default: the Indian demo)
//   SCAN_B_EMAIL / SCAN_B_PASSWORD   (default: the Canadian demo)
//
// What it checks:
//   1. Security headers on pages and API answers; no X-Powered-By.
//   2. The session cookie: HttpOnly, SameSite, Secure on https.
//   3. Every API route (found from app/api/**/route.ts) refuses a caller
//      with no session, except the few meant to be public.
//   4. Company A cannot read company B's invoices, customers, bills or files
//      by their ids.
//   5. SQL injection and odd input in query strings never cause a server error.
//   6. Path traversal in file ids is refused and leaks nothing.
//   7. Repeated failed sign-ins are slowed down (429), and a wrong password
//      reads the same whether or not the email has an account.
//   8. A signed-out session no longer works; a forged cookie does not either.
//   9. Reflected input on the sign-in page is escaped.
//
// Each finding is PASS, FAIL or INFO; the run exits 1 on any FAIL and writes
// .local/security-scan.json.

import { readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE = (process.env.SCAN_BASE || 'http://127.0.0.1:5101').replace(/\/$/, '');
const A = { email: process.env.SCAN_A_EMAIL || 'arun@raceautospares.in', password: process.env.SCAN_A_PASSWORD || process.env.DEMO_PASSWORD || 'Rekonza@2026' };
const B = { email: process.env.SCAN_B_EMAIL || 'canada.demo@example.com', password: process.env.SCAN_B_PASSWORD || 'Rekonza@2026' };
const https = BASE.startsWith('https://');

const findings = [];
const note = (status, area, check, detail = '') => { findings.push({ status, area, check, detail }); console.log(`  ${status.padEnd(4)} ${area.padEnd(14)} ${check}${detail ? ` — ${detail}` : ''}`); };

async function req(p, { cookie, method = 'GET', body, headers = {}, redirect = 'manual' } = {}) {
  const r = await fetch(`${BASE}${p}`, {
    method, redirect,
    headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, headers: r.headers, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

async function signIn(who) {
  const r = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify(who) });
  const set = r.headers.getSetCookie?.() ?? [r.headers.get('set-cookie') ?? ''];
  const body = await r.json().catch(() => ({}));
  if (r.status !== 200 || body.mfaRequired) throw new Error(`Could not sign in as ${who.email}: ${r.status} ${JSON.stringify(body).slice(0, 200)}`);
  const cookie = set.map((c) => c.split(';')[0]).filter(Boolean).join('; ');
  return { cookie, raw: set };
}

// ── 1. Headers ───────────────────────────────────────────────────────────────
async function headers() {
  for (const p of ['/login', '/api/auth/me']) {
    const r = await req(p);
    const h = (k) => r.headers.get(k);
    note(h('x-content-type-options') === 'nosniff' ? 'PASS' : 'FAIL', 'Headers', `${p}: X-Content-Type-Options nosniff`);
    note(h('referrer-policy') ? 'PASS' : 'FAIL', 'Headers', `${p}: Referrer-Policy`, h('referrer-policy') ?? 'missing');
    note(!h('x-powered-by') ? 'PASS' : 'FAIL', 'Headers', `${p}: no X-Powered-By`, h('x-powered-by') ?? '');
    if (p === '/login') {
      const framing = h('x-frame-options') || (/frame-ancestors/.test(h('content-security-policy') ?? '') ? 'CSP frame-ancestors' : '');
      note(framing ? 'PASS' : 'FAIL', 'Headers', '/login: cannot be framed by another site (clickjacking)', framing || 'missing');
      note(h('strict-transport-security') ? 'PASS' : https ? 'FAIL' : 'INFO', 'Headers', 'Strict-Transport-Security', h('strict-transport-security') ?? 'missing (fine on plain http locally)');
    }
  }
}

// ── 2. Cookie ────────────────────────────────────────────────────────────────
async function cookieFlags(raw) {
  const session = raw.find((c) => /httponly/i.test(c)) ?? raw[0] ?? '';
  note(/httponly/i.test(session) ? 'PASS' : 'FAIL', 'Session', 'Cookie is HttpOnly (scripts cannot read it)');
  note(/samesite=(lax|strict)/i.test(session) ? 'PASS' : 'FAIL', 'Session', 'Cookie is SameSite Lax or Strict (cross-site requests carry no session)', (/samesite=\w+/i.exec(session) ?? ['none'])[0]);
  note(/;\s*secure/i.test(session) ? 'PASS' : https ? 'FAIL' : 'INFO', 'Session', 'Cookie is Secure', https ? '' : 'not set on plain http locally; set in production behind https');
}

// ── 3. Every API route without a session ─────────────────────────────────────
function apiRoutes(dir = path.join('app', 'api'), base = '/api') {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      const seg = name.startsWith('[...') ? 'x' : name.startsWith('[') ? '1' : name;
      out.push(...apiRoutes(full, `${base}/${seg}`));
    } else if (/^route\.(ts|js)$/.test(name)) out.push(base);
  }
  return out;
}
// Meant to answer without a session: signing in, the public portal and share links (their own tokens), health, SSO and SCIM (their own credentials).
const PUBLIC = [/^\/api\/auth\//, /^\/api\/health/, /^\/api\/portal\//, /^\/api\/share\//, /^\/api\/demo/, /^\/api\/company-lookup$/, /^\/api\/gst\/portal\/gstin$/, /^\/api\/plans/, /^\/api\/pricing/, /^\/api\/public/, /^\/api\/ai\/status$/];
async function unauthenticated() {
  const routes = apiRoutes();
  const open = [];
  let refused = 0;
  for (const p of routes) {
    const r = await req(p);
    if (r.status >= 500) { open.push(`${p} → ${r.status}`); continue; }
    if (r.status === 200 && !PUBLIC.some((re) => re.test(p))) open.push(`${p} → 200`);
    else refused++;
  }
  note(open.length ? 'FAIL' : 'PASS', 'Access', `${routes.length} API routes asked with no session: ${refused} refused or public`, open.length ? `answered: ${open.join(', ')}` : '');
}

// ── 4. Company A asking for company B's records ──────────────────────────────
async function crossCompany(a, b) {
  const lists = [
    ['invoice', '/api/invoices', (j) => j?.invoices ?? j?.items ?? j?.rows ?? j, (id) => `/api/invoices/${id}`],
    ['customer', '/api/contacts?kind=customer', (j) => j?.contacts ?? j?.items ?? j, (id) => `/api/contacts/${id}`],
    ['bill', '/api/bills', (j) => j?.bills ?? j?.items ?? j, (id) => `/api/bills/${id}`],
    ['file', '/api/files', (j) => j?.files ?? j?.items ?? j, (id) => `/api/files/${id}`],
  ];
  for (const [what, list, pick, one] of lists) {
    const r = await req(list, { cookie: b.cookie });
    const rows = Array.isArray(pick(r.json)) ? pick(r.json) : [];
    const id = rows.find((x) => x && (x.id ?? x.contactId))?.id;
    if (!id) { note('INFO', 'Isolation', `company B has no ${what} to try`, `${list} → ${r.status}`); continue; }
    const own = await req(one(id), { cookie: b.cookie });
    const theirs = await req(one(id), { cookie: a.cookie });
    const leaked = theirs.status === 200 && own.status === 200;
    note(leaked ? 'FAIL' : 'PASS', 'Isolation', `company A asking for B's ${what} ${id}`, `B gets ${own.status}, A gets ${theirs.status}`);
    const del = await req(one(id), { cookie: a.cookie, method: 'DELETE', headers: { origin: BASE } });
    note(del.status >= 400 && del.status < 500 ? 'PASS' : 'FAIL', 'Isolation', `company A deleting B's ${what} ${id}`, `${del.status}`);
  }
}

// ── 5. Injection and odd input ───────────────────────────────────────────────
async function injection(a) {
  const probes = [`' OR '1'='1`, `1; DROP TABLE users; --`, `%' UNION SELECT password_hash FROM users --`, `\\'"\`)(;`, '<script>alert(1)</script>', '../../etc/passwd', '9'.repeat(40), '-1', '{"$gt":""}'];
  // Reports are one route, named by ?report=.
  const where = ['/api/invoices', '/api/contacts', '/api/bills', '/api/reports?report=trial-balance', '/api/audit'];
  const params = ['q', 'search', 'status', 'sort', 'from', 'to', 'page', 'limit', 'id', 'branchId'];
  // What only a server's insides say: MySQL's error codes are capitals (ER_PARSE_ERROR), so not
  // "inter_" in a page's font class; a stack trace's "at fn (file:line)" begins a line.
  const leaks = (t) => /sql syntax|stack trace|mysql/i.test(t) || /\bER_[A-Z][A-Z_]+\b/.test(t) || /\n\s+at [\w.<>$]+ \(/.test(t);
  let tries = 0;
  const broke = [];
  for (const w of where) {
    // A route that is not there answers every probe with the 404 page, and tests nothing.
    const plain = await req(w, { cookie: a.cookie });
    if (plain.status === 404) { broke.push(`${w} is not a route: probing it tests nothing`); continue; }
    for (const p of params) for (const v of probes) {
      tries++;
      const r = await req(`${w}${w.includes('?') ? '&' : '?'}${p}=${encodeURIComponent(v)}`, { cookie: a.cookie });
      if (r.status >= 500) broke.push(`${w} ${p}=${v.slice(0, 20)} → ${r.status}`);
      if (r.status >= 400 && leaks(r.text)) broke.push(`${w} ${p}: error text leaks internals`);
    }
  }
  note(broke.length ? 'FAIL' : 'PASS', 'Input', `${tries} injection and odd-input probes on query strings: no server error, no database error shown`, broke.slice(0, 8).join('; '));
  const form = await req('/api/contacts', { cookie: a.cookie, method: 'POST', body: 'display_name=x&kind=customer', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE } });
  note(form.status >= 400 && form.status < 500 ? 'PASS' : 'FAIL', 'Input', 'A form-encoded POST (what a cross-site form sends) is refused', `${form.status}`);
}

// ── 6. Path traversal ────────────────────────────────────────────────────────
async function traversal(a) {
  const bad = [];
  for (const p of ['/api/files/..%2F..%2F.env.local', '/api/files/%2e%2e%2f%2e%2e%2fpackage.json', '/api/files/1%00.pdf', '/api/report-files/..%5C..%5C.env.local']) {
    const r = await req(p, { cookie: a.cookie });
    if (r.status < 400 || /DB_PASSWORD|"dependencies"/.test(r.text)) bad.push(`${p} → ${r.status}`);
  }
  note(bad.length ? 'FAIL' : 'PASS', 'Files', 'Path traversal in file ids is refused and leaks nothing', bad.join(', '));
}

// ── 7. Sign-in ───────────────────────────────────────────────────────────────
async function bruteForce() {
  const nobody = `scan-${Date.now()}@nobody.invalid`;
  let first = null, locked = 0;
  for (let i = 1; i <= 10; i++) {
    const r = await req('/api/auth/login', { method: 'POST', body: { email: nobody, password: `wrong-${i}` }, headers: { origin: BASE } });
    if (i === 1) first = r;
    if (r.status === 429) { locked = i; break; }
  }
  note(locked ? 'PASS' : 'FAIL', 'Sign-in', 'Repeated failed sign-ins are slowed down', locked ? `429 at attempt ${locked}` : 'never refused after 10 attempts');
  const real = await req('/api/auth/login', { method: 'POST', body: { email: A.email, password: 'definitely-not-it' }, headers: { origin: BASE } });
  const same = real.status === first.status && (real.json?.error?.message ?? real.json?.message) === (first.json?.error?.message ?? first.json?.message);
  note(same ? 'PASS' : 'FAIL', 'Sign-in', 'A wrong password reads the same for a real and an unknown email (no account discovery)', `${real.status} vs ${first.status}`);
}

// ── 8. Sessions ──────────────────────────────────────────────────────────────
async function sessions() {
  const s = await signIn(A);
  const before = await req('/api/auth/me', { cookie: s.cookie });
  await req('/api/auth/logout', { cookie: s.cookie, method: 'POST', headers: { origin: BASE } });
  const after = await req('/api/auth/me', { cookie: s.cookie });
  note(before.status === 200 && after.status >= 400 ? 'PASS' : 'FAIL', 'Session', 'A signed-out session no longer works', `${before.status} → ${after.status}`);
  const forged = await req('/api/auth/me', { cookie: s.cookie.replace(/=([^;]{6})/, '=AAAAAA') });
  note(forged.status >= 400 ? 'PASS' : 'FAIL', 'Session', 'A forged session cookie is refused', `${forged.status}`);
  const scim = await req('/api/scim/v2/Users', { headers: { authorization: 'Bearer scim_forged-token-0000000000000000000000' } });
  note(scim.status === 401 ? 'PASS' : 'FAIL', 'Session', 'SCIM with a forged token is refused', `${scim.status}`);
}

// ── 9. Reflected input ───────────────────────────────────────────────────────
async function reflected() {
  const r = await req(`/login?next=${encodeURIComponent('"><script>alert(1)</script>')}&sso_error=${encodeURIComponent('<img src=x onerror=alert(1)>')}`);
  const raw = /<script>alert\(1\)<\/script>|<img src=x onerror/i.test(r.text);
  note(raw ? 'FAIL' : 'PASS', 'Input', 'Input put in the sign-in page address is not reflected unescaped');
}

async function main() {
  console.log(`\n  Security scan of ${BASE}\n`);
  await headers();
  const a = await signIn(A);
  const b = await signIn(B);
  await cookieFlags(a.raw);
  await unauthenticated();
  await crossCompany(a, b);
  await injection(a);
  await traversal(a);
  await sessions();
  await reflected();
  await bruteForce();
  const fails = findings.filter((f) => f.status === 'FAIL');
  console.log(`\n  ${findings.filter((f) => f.status === 'PASS').length} passed, ${fails.length} failed, ${findings.filter((f) => f.status === 'INFO').length} for information\n`);
  mkdirSync('.local', { recursive: true });
  writeFileSync(path.join('.local', 'security-scan.json'), JSON.stringify({ base: BASE, at: new Date().toISOString(), findings }, null, 2));
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
