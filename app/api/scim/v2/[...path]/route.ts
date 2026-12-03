import { NextResponse } from 'next/server';
import { db, transaction } from '@/lib/server/db';
import { ApiError } from '@/lib/server/http';
import { logAudit } from '@/lib/server/audit';
import { clientIp } from '@/lib/server/client-ip';
import { siteUrl } from '@/lib/server/mail/mailer';
import {
  createScimUser, deactivateScimUser, ERROR_SCHEMA, getScimUser, listScimUsers, patchScimUser, replaceScimUser,
  resourceTypes, schemas, scimCaller, serviceProviderConfig,
} from '@/lib/server/auth/scim';

// SCIM 2.0 (lib/server/auth/scim.ts): the identity provider's own sign-in,
// a bearer token, not a person's session. Every change it makes is in the
// audit trail as "SCIM provisioning".

export const dynamic = 'force-dynamic';

const scim = (body: unknown, status = 200) => new NextResponse(body == null ? null : JSON.stringify(body), {
  status, headers: { 'content-type': 'application/scim+json; charset=utf-8' },
});
const fail = (status: number, detail: string, scimType?: string) => scim({ schemas: [ERROR_SCHEMA], status: String(status), ...(scimType ? { scimType } : {}), detail }, status);

async function handle(req: Request, ctx: { params: Promise<{ path: string[] }> }, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE') {
  const caller = await scimCaller(req);
  if (!caller) return fail(401, 'A valid provisioning token is needed: Authorization: Bearer scim_…');
  const { orgId, defaultRole } = caller;
  const base = `${siteUrl(req)}/api/scim/v2`;
  const [resource, id, ...rest] = (await ctx.params).path;
  if (rest.length) return fail(404, 'No such resource.');
  const audit = (detail: string, targetId: number | string) => logAudit({
    orgId, actorUserId: null, actorName: 'SCIM provisioning', action: 'update', targetType: 'user', targetId: String(targetId), detail,
    ip: clientIp(req), userAgent: req.headers.get('user-agent'),
  });
  const json = async () => {
    try { return await req.json(); } catch { throw new ApiError(400, 'The body is not JSON.', 'invalidSyntax'); }
  };
  try {
    if (method === 'GET' && resource === 'ServiceProviderConfig' && !id) return scim(serviceProviderConfig(base));
    if (method === 'GET' && resource === 'ResourceTypes') return scim(id ? resourceTypes(base).Resources.find((r) => r.id === id) ?? null : resourceTypes(base), id && id !== 'User' ? 404 : 200);
    if (method === 'GET' && resource === 'Schemas') return scim(id ? schemas(base).Resources[0] : schemas(base));
    if (resource !== 'Users') return fail(404, `${resource ?? 'That'} is not a resource here: only Users are provisioned.`);

    if (method === 'GET') {
      if (id) return scim(await getScimUser(db, orgId, id, base));
      const q = new URL(req.url).searchParams;
      return scim(await listScimUsers(db, orgId, base, { filter: q.get('filter'), startIndex: Number(q.get('startIndex') ?? 1) || 1, count: Number(q.get('count') ?? 100) }));
    }
    if (method === 'POST' && !id) {
      const body = await json();
      const user = await transaction(async (trx) => {
        const u = await createScimUser(trx, orgId, defaultRole, body, base);
        await logAudit({ trx, orgId, actorUserId: null, actorName: 'SCIM provisioning', action: 'create', targetType: 'user', targetId: u.id, detail: `${u.displayName} (${u.userName}) added by the identity provider as ${u.roles[0].value}`, ip: clientIp(req), userAgent: req.headers.get('user-agent') });
        return u;
      });
      return scim(user, 201);
    }
    if (!id) return fail(405, `${method} needs a user id.`);
    if (method === 'PUT' || method === 'PATCH') {
      const body = await json();
      const user = await transaction((trx) => (method === 'PUT' ? replaceScimUser(trx, orgId, id, body, base) : patchScimUser(trx, orgId, id, body, base)));
      await audit(`${user.displayName} (${user.userName}) updated by the identity provider${user.active ? '' : '; switched off'}`, id);
      return scim(user);
    }
    if (method === 'DELETE') {
      const u = await transaction((trx) => deactivateScimUser(trx, orgId, id));
      await audit(`${u.name} (${u.email}) removed by the identity provider: switched off, their work kept`, id);
      return scim(null, 204);
    }
    return fail(405, `${method} is not supported here.`);
  } catch (e) {
    if (e instanceof ApiError) return fail(e.status, e.message, e.code !== 'error' && e.code !== 'scim' ? e.code : undefined);
    console.error('SCIM', e);
    return fail(500, 'Something went wrong on our side.');
  }
}

type Ctx = { params: Promise<{ path: string[] }> };
export const GET = (req: Request, ctx: Ctx) => handle(req, ctx, 'GET');
export const POST = (req: Request, ctx: Ctx) => handle(req, ctx, 'POST');
export const PUT = (req: Request, ctx: Ctx) => handle(req, ctx, 'PUT');
export const PATCH = (req: Request, ctx: Ctx) => handle(req, ctx, 'PATCH');
export const DELETE = (req: Request, ctx: Ctx) => handle(req, ctx, 'DELETE');
