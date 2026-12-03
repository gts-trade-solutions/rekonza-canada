import 'server-only';
// ─────────────────────────────────────────────────────────────────────────────
// SCIM 2.0 user provisioning (RFC 7643 schema, RFC 7644 protocol).
//
//   Authorization: Bearer scim_…        Base URL: <site>/api/scim/v2
//
// The company's identity provider keeps the user list in step: it creates a
// user when someone is assigned the app, changes their name or email, and
// switches them off when they leave. Users are the only resource; groups
// are not provisioned (roles are set in the app). A provider may name a role
// in `roles`; an admin is never made this way, so the provider cannot take
// over the books. DELETE switches the user off rather than removing them.
// ─────────────────────────────────────────────────────────────────────────────
import { createHash, randomBytes } from 'node:crypto';
import { db, type Executor, type Trx } from '../db';
import type { RoleName } from '../../types';
import { ApiError, badRequest, notFound } from '../http';
import { addUser, updateUser } from '../services/users';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const PREFIX = 'scim_';
export const USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
export const LIST_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
export const ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error';
export const PATCH_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
type ProvisionedRole = Exclude<RoleName, 'admin'>;
const ROLES: ProvisionedRole[] = ['accountant', 'sales', 'staff', 'viewer'];

// ── Tokens ───────────────────────────────────────────────────────────────────

export async function scimStatus(ex: Executor, orgId: number) {
  const t = await ex.selectFrom('scim_tokens').select(['prefix', 'default_role', 'created_at', 'last_used_at'])
    .where('org_id', '=', orgId).where('revoked_at', 'is', null).orderBy('id', 'desc').executeTakeFirst();
  const managed = await ex.selectFrom('users').select((eb) => eb.fn.countAll<string>().as('n')).where('org_id', '=', orgId).where('scim_managed', '=', 1).executeTakeFirstOrThrow();
  return {
    token: t ? { prefix: t.prefix, defaultRole: t.default_role, createdAt: new Date(t.created_at).toISOString(), lastUsedAt: t.last_used_at ? new Date(t.last_used_at).toISOString() : null } : null,
    managedUsers: Number(managed.n),
  };
}

/** A new token, shown once; the one before it stops working. */
export async function createScimToken(trx: Trx, orgId: number, userId: number, defaultRole: ProvisionedRole) {
  if (!ROLES.includes(defaultRole)) throw badRequest('Provisioned users start as an accountant, sales, staff or viewer: an admin is made in the app.');
  await trx.updateTable('scim_tokens').set({ revoked_at: new Date() }).where('org_id', '=', orgId).where('revoked_at', 'is', null).execute();
  const token = PREFIX + randomBytes(32).toString('base64url');
  await trx.insertInto('scim_tokens').values({ org_id: orgId, prefix: token.slice(0, 12), token_hash: sha256(token), default_role: defaultRole, created_by_user_id: userId }).execute();
  return token;
}

export async function revokeScimToken(trx: Trx, orgId: number) {
  const r = await trx.updateTable('scim_tokens').set({ revoked_at: new Date() }).where('org_id', '=', orgId).where('revoked_at', 'is', null).executeTakeFirst();
  if (!Number(r.numUpdatedRows)) throw notFound('There is no provisioning token to revoke.');
}

/** The company a request's bearer token belongs to, or null. */
export async function scimCaller(req: Request, ex: Executor = db): Promise<{ orgId: number; defaultRole: ProvisionedRole } | null> {
  const authz = req.headers.get('authorization') ?? '';
  const m = /^Bearer\s+(scim_[A-Za-z0-9_-]{20,})$/.exec(authz.trim());
  if (!m) return null;
  const t = await ex.selectFrom('scim_tokens as t').innerJoin('organizations as o', 'o.id', 't.org_id')
    .select(['t.id', 't.org_id', 't.default_role']).where('t.token_hash', '=', sha256(m[1])).where('t.revoked_at', 'is', null).executeTakeFirst();
  if (!t) return null;
  await ex.updateTable('scim_tokens').set({ last_used_at: new Date() }).where('id', '=', t.id).execute();
  return { orgId: t.org_id, defaultRole: t.default_role as ProvisionedRole };
}

// ── Users ────────────────────────────────────────────────────────────────────

export class ScimError extends ApiError {
  constructor(status: number, detail: string, readonly scimType?: string) { super(status, detail, scimType ?? 'scim'); }
}

interface UserRow { id: number; name: string; email: string; role: string; is_active: number; scim_external_id: string | null; created_at: Date; updated_at: Date }
const COLUMNS = ['id', 'name', 'email', 'role', 'is_active', 'scim_external_id', 'created_at', 'updated_at'] as const;

export function toScimUser(u: UserRow, base: string) {
  const parts = u.name.trim().split(/\s+/);
  return {
    schemas: [USER_SCHEMA],
    id: String(u.id),
    ...(u.scim_external_id ? { externalId: u.scim_external_id } : {}),
    userName: u.email,
    name: { formatted: u.name, givenName: parts.length > 1 ? parts.slice(0, -1).join(' ') : parts[0], familyName: parts.length > 1 ? parts[parts.length - 1] : '' },
    displayName: u.name,
    emails: [{ value: u.email, type: 'work', primary: true }],
    roles: [{ value: u.role, primary: true }],
    active: !!u.is_active,
    meta: { resourceType: 'User', created: new Date(u.created_at).toISOString(), lastModified: new Date(u.updated_at).toISOString(), location: `${base}/Users/${u.id}` },
  };
}

/** The filters providers send: userName, externalId or emails.value, with eq. */
export function parseFilter(filter: string | null): { field: 'email' | 'scim_external_id'; value: string } | null {
  if (!filter) return null;
  const m = /^\s*(userName|externalId|emails(?:\[type eq "work"\])?\.value|emails)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(filter);
  if (!m) throw new ScimError(400, `This filter is not supported: ${filter}. Use userName, externalId or emails.value with eq.`, 'invalidFilter');
  const value = m[2].replace(/\\(.)/g, '$1');
  return { field: /^externalId$/i.test(m[1]) ? 'scim_external_id' : 'email', value: /^externalId$/i.test(m[1]) ? value : value.toLowerCase() };
}

export async function listScimUsers(ex: Executor, orgId: number, base: string, q: { filter: string | null; startIndex: number; count: number }) {
  const f = parseFilter(q.filter);
  let query = ex.selectFrom('users').where('org_id', '=', orgId);
  if (f) query = query.where(f.field, '=', f.value);
  const total = Number((await query.select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirstOrThrow()).n);
  const start = Math.max(1, q.startIndex);
  const count = Math.min(200, Math.max(0, q.count));
  const rows = count ? await query.select([...COLUMNS]).orderBy('id').limit(count).offset(start - 1).execute() : [];
  return { schemas: [LIST_SCHEMA], totalResults: total, startIndex: start, itemsPerPage: rows.length, Resources: rows.map((u) => toScimUser(u as UserRow, base)) };
}

async function row(ex: Executor, orgId: number, id: string): Promise<UserRow> {
  if (!/^\d+$/.test(id)) throw new ScimError(404, `User ${id} not found.`);
  const u = await ex.selectFrom('users').select([...COLUMNS]).where('id', '=', Number(id)).where('org_id', '=', orgId).executeTakeFirst();
  if (!u) throw new ScimError(404, `User ${id} not found.`);
  return u as UserRow;
}

export const getScimUser = async (ex: Executor, orgId: number, id: string, base: string) => toScimUser(await row(ex, orgId, id), base);

interface ScimUserIn {
  userName?: string; externalId?: string | null; displayName?: string; active?: boolean;
  name?: { formatted?: string; givenName?: string; familyName?: string };
  emails?: { value?: string; primary?: boolean; type?: string }[];
  roles?: ({ value?: string } | string)[];
}

const emailOf = (u: ScimUserIn) => (u.emails?.find((e) => e.primary)?.value ?? u.emails?.[0]?.value ?? u.userName ?? '').trim().toLowerCase();
const nameOf = (u: ScimUserIn) => (u.displayName || u.name?.formatted || [u.name?.givenName, u.name?.familyName].filter(Boolean).join(' ') || '').trim();
function roleOf(u: ScimUserIn): ProvisionedRole | null {
  const r = u.roles?.[0];
  const v = (typeof r === 'string' ? r : r?.value ?? '').toLowerCase();
  if (!v) return null;
  if (v === 'admin') throw new ScimError(400, 'An admin is made in the app, not by provisioning.', 'invalidValue');
  if (!ROLES.includes(v as ProvisionedRole)) throw new ScimError(400, `${v} is not a role here: accountant, sales, staff or viewer.`, 'invalidValue');
  return v as ProvisionedRole;
}

function asScim(e: unknown): never {
  if (e instanceof ScimError) throw e;
  if (e instanceof ApiError) throw new ScimError(e.status, e.message, e.status === 409 ? 'uniqueness' : undefined);
  throw e;
}

export async function createScimUser(trx: Trx, orgId: number, defaultRole: ProvisionedRole, body: ScimUserIn, base: string) {
  const email = emailOf(body);
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new ScimError(400, 'A user needs an email address (userName or emails).', 'invalidValue');
  const name = nameOf(body) || email.split('@')[0];
  const existing = await trx.selectFrom('users').select(['id', 'org_id']).where('email', '=', email).executeTakeFirst();
  if (existing) throw new ScimError(409, `${email} already has an account${existing.org_id === orgId ? ' here' : ''}.`, 'uniqueness');
  let id: number;
  try {
    ({ id } = await addUser(trx, orgId, { name, email, role: roleOf(body) ?? defaultRole }));
  } catch (e) { asScim(e); }
  await trx.updateTable('users').set({ scim_managed: 1, scim_external_id: body.externalId ?? null, ...(body.active === false ? { is_active: 0 } : {}) }).where('id', '=', id!).execute();
  return toScimUser(await row(trx, orgId, String(id!)), base);
}

/** Apply the attributes given; the rest stay as they are. */
async function apply(trx: Trx, orgId: number, id: number, a: { name?: string; email?: string; active?: boolean; externalId?: string | null; role?: ProvisionedRole | null }) {
  const u = await trx.selectFrom('users').select(['role', 'email']).where('id', '=', id).where('org_id', '=', orgId).executeTakeFirstOrThrow();
  if (a.email && a.email !== u.email) {
    if (!/^\S+@\S+\.\S+$/.test(a.email)) throw new ScimError(400, `${a.email} is not an email address.`, 'invalidValue');
    if (await trx.selectFrom('users').select('id').where('email', '=', a.email).where('id', '!=', id).executeTakeFirst()) throw new ScimError(409, `${a.email} already has an account.`, 'uniqueness');
    await trx.updateTable('users').set({ email: a.email }).where('id', '=', id).execute();
  }
  // An admin's role is the app's to change.
  const role = a.role && u.role !== 'admin' ? a.role : undefined;
  try {
    await updateUser(trx, orgId, id, { ...(a.name ? { name: a.name } : {}), ...(a.active !== undefined ? { isActive: a.active } : {}), ...(role ? { role, customRoleId: null } : {}) });
  } catch (e) { asScim(e); }
  await trx.updateTable('users').set({ scim_managed: 1, ...(a.externalId !== undefined ? { scim_external_id: a.externalId } : {}) }).where('id', '=', id).execute();
}

export async function replaceScimUser(trx: Trx, orgId: number, idText: string, body: ScimUserIn, base: string) {
  const u = await row(trx, orgId, idText);
  await apply(trx, orgId, u.id, { name: nameOf(body) || undefined, email: emailOf(body) || undefined, active: body.active ?? true, externalId: body.externalId ?? null, role: roleOf(body) });
  return toScimUser(await row(trx, orgId, idText), base);
}

interface PatchOp { op: string; path?: string; value?: unknown }

/** PATCH, as Entra ID, Okta and others send it: replace or add with or without a path, and remove of externalId. */
export async function patchScimUser(trx: Trx, orgId: number, idText: string, body: { schemas?: string[]; Operations?: PatchOp[] }, base: string) {
  const u = await row(trx, orgId, idText);
  if (!Array.isArray(body.Operations) || !body.Operations.length) throw new ScimError(400, 'A PATCH needs Operations.', 'invalidSyntax');
  const a: { name?: string; email?: string; active?: boolean; externalId?: string | null; role?: ProvisionedRole | null } = {};
  const given = { first: u.name.split(/\s+/).slice(0, -1).join(' ') || u.name, last: u.name.split(/\s+/).length > 1 ? u.name.split(/\s+/).slice(-1)[0] : '' };
  let nameTouched = false;
  const bool = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() === 'true' : !!v);
  const set = (path: string, v: unknown) => {
    const p = path.toLowerCase();
    if (p === 'active') a.active = bool(v);
    else if (p === 'displayname' || p === 'name.formatted') a.name = String(v ?? '').trim() || undefined;
    else if (p === 'name.givenname') { given.first = String(v ?? ''); nameTouched = true; }
    else if (p === 'name.familyname') { given.last = String(v ?? ''); nameTouched = true; }
    else if (p === 'username' || /^emails(\[.*\])?(\.value)?$/.test(p)) {
      const value = Array.isArray(v) ? (v[0] as { value?: string })?.value : typeof v === 'object' && v ? (v as { value?: string }).value : v;
      if (value) a.email = String(value).trim().toLowerCase();
    } else if (p === 'externalid') a.externalId = v == null ? null : String(v);
    else if (p === 'roles' || /^roles(\[.*\])?(\.value)?$/.test(p)) a.role = roleOf({ roles: Array.isArray(v) ? v : [v as string] });
    else if (p === 'name' && v && typeof v === 'object') {
      const n = v as { givenName?: string; familyName?: string; formatted?: string };
      if (n.formatted) a.name = n.formatted;
      if (n.givenName !== undefined) { given.first = n.givenName; nameTouched = true; }
      if (n.familyName !== undefined) { given.last = n.familyName; nameTouched = true; }
    }
    // Attributes this app does not keep (title, phone numbers, addresses) are accepted and ignored.
  };
  for (const op of body.Operations) {
    const kind = String(op.op ?? '').toLowerCase();
    if (kind === 'remove') {
      if ((op.path ?? '').toLowerCase() === 'externalid') a.externalId = null;
      continue;
    }
    if (kind !== 'replace' && kind !== 'add') throw new ScimError(400, `The ${op.op} operation is not supported.`, 'invalidSyntax');
    if (op.path) set(op.path, op.value);
    else if (op.value && typeof op.value === 'object') for (const [k, v] of Object.entries(op.value as Record<string, unknown>)) set(k, v);
  }
  if (nameTouched && !a.name) a.name = `${given.first} ${given.last}`.trim();
  await apply(trx, orgId, u.id, a);
  return toScimUser(await row(trx, orgId, idText), base);
}

/** DELETE: the user is switched off, out of every session; their work stays theirs. */
export async function deactivateScimUser(trx: Trx, orgId: number, idText: string) {
  const u = await row(trx, orgId, idText);
  try { await updateUser(trx, orgId, u.id, { isActive: false }); } catch (e) { asScim(e); }
  return u;
}

// ── Discovery ────────────────────────────────────────────────────────────────

export function serviceProviderConfig(base: string) {
  return {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
    documentationUri: `${base.replace(/\/api\/scim\/v2$/, '')}/settings`,
    patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: 200 }, changePassword: { supported: false }, sort: { supported: false }, etag: { supported: false },
    authenticationSchemes: [{ type: 'oauthbearertoken', name: 'Bearer token', description: 'The provisioning token made in Settings → Single sign-on.', primary: true }],
    meta: { resourceType: 'ServiceProviderConfig', location: `${base}/ServiceProviderConfig` },
  };
}

export function resourceTypes(base: string) {
  return {
    schemas: [LIST_SCHEMA], totalResults: 1, startIndex: 1, itemsPerPage: 1,
    Resources: [{ schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'User', name: 'User', endpoint: '/Users', schema: USER_SCHEMA, meta: { resourceType: 'ResourceType', location: `${base}/ResourceTypes/User` } }],
  };
}

export function schemas(base: string) {
  const attr = (name: string, type = 'string', extra: Record<string, unknown> = {}) => ({ name, type, multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default', uniqueness: 'none', ...extra });
  return {
    schemas: [LIST_SCHEMA], totalResults: 1, startIndex: 1, itemsPerPage: 1,
    Resources: [{
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'], id: USER_SCHEMA, name: 'User', description: 'A person who signs in to the books',
      attributes: [
        attr('userName', 'string', { required: true, uniqueness: 'server' }), attr('displayName'), attr('active', 'boolean'), attr('externalId'),
        attr('name', 'complex', { subAttributes: [attr('formatted'), attr('givenName'), attr('familyName')] }),
        attr('emails', 'complex', { multiValued: true, subAttributes: [attr('value'), attr('type'), attr('primary', 'boolean')] }),
        attr('roles', 'complex', { multiValued: true, subAttributes: [attr('value'), attr('primary', 'boolean')] }),
      ],
      meta: { resourceType: 'Schema', location: `${base}/Schemas/${USER_SCHEMA}` },
    }],
  };
}

