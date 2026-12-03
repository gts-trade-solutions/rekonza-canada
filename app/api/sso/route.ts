import { z } from 'zod';
import { db, transaction } from '@/lib/server/db';
import { route, body, forbidden } from '@/lib/server/http';
import { logAudit, auditMeta } from '@/lib/server/audit';
import { deleteSsoConfig, discover, getSsoConfig, issuerProblem, saveSsoConfig } from '@/lib/server/auth/oidc';
import { siteUrl } from '@/lib/server/mail/mailer';
import { createScimToken, revokeScimToken, scimStatus } from '@/lib/server/auth/scim';

// The company's single sign-on (lib/server/auth/oidc.ts): its identity
// provider, the email domains it signs in, and whether a password is still
// accepted. An admin's to set: it decides how everyone gets in.

export const GET = route(async ({ orgId, user, req }) => {
  if (user.role !== 'admin') throw forbidden('Only an admin sets up single sign-on.');
  return {
    config: await getSsoConfig(db, orgId), redirectUri: `${siteUrl(req)}/api/auth/sso/callback`,
    // SCIM user provisioning (lib/server/auth/scim.ts).
    scim: { ...(await scimStatus(db, orgId)), baseUrl: `${siteUrl(req)}/api/scim/v2` },
  };
}, { permission: { module: 'settings', action: 'view' } });

const Input = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('save'), issuer: z.string().max(300), clientId: z.string().max(300), clientSecret: z.string().max(1000).nullish(),
    domains: z.array(z.string().max(253)).max(20), enabled: z.boolean(), enforce: z.boolean(),
  }),
  // Reach the provider: its discovery document, as a check before saving.
  z.object({ action: z.literal('test'), issuer: z.string().max(300) }),
  z.object({ action: z.literal('delete') }),
  // A provisioning token for the identity provider (shown once), or revoking it.
  z.object({ action: z.literal('scim-token'), defaultRole: z.enum(['accountant', 'sales', 'staff', 'viewer']) }),
  z.object({ action: z.literal('scim-revoke') }),
]);

export const POST = route(async ({ orgId, user, req }) => {
  if (user.role !== 'admin') throw forbidden('Only an admin sets up single sign-on.');
  const input = await body(req, Input);
  if (input.action === 'test') {
    const issuer = input.issuer.trim().replace(/\/+$/, '');
    const p = issuerProblem(issuer);
    if (p) return { ok: false, message: p };
    try {
      const d = await discover(issuer);
      return { ok: true, message: `Reached ${new URL(d.authorization_endpoint).host}: it signs in at ${d.authorization_endpoint}.` };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : 'The provider could not be reached.' };
    }
  }
  return transaction(async (trx) => {
    const audit = (detail: string) => logAudit({ trx, orgId, actorUserId: user.userId, actorName: user.name, action: 'update', targetType: 'sso', targetId: orgId, detail, ...auditMeta(req) });
    if (input.action === 'scim-token') {
      const token = await createScimToken(trx, orgId, user.userId, input.defaultRole);
      await audit(`SCIM provisioning token made (${token.slice(0, 12)}…); new users start as ${input.defaultRole}; any earlier token stopped`);
      return { token };
    }
    if (input.action === 'scim-revoke') {
      await revokeScimToken(trx, orgId);
      await audit('SCIM provisioning token revoked: the identity provider can no longer change users');
      return { ok: true };
    }
    if (input.action === 'delete') {
      await deleteSsoConfig(trx, orgId);
      await audit('Single sign-on removed: everyone signs in with a password');
      return { config: null };
    }
    // An edit that sends no secret keeps the one on file.
    const config = await saveSsoConfig(trx, orgId, user.userId, { ...input, clientSecret: input.clientSecret === null || input.clientSecret === undefined || input.clientSecret === '' ? undefined : input.clientSecret });
    await audit(`Single sign-on ${config!.enabled ? 'on' : 'off'} through ${config!.issuer} for ${config!.domains.join(', ')}${config!.enforce ? '; passwords refused except to admins' : ''}`);
    return { config };
  });
}, { permission: { module: 'settings', action: 'edit' } });
