import 'server-only';

// The last step of single sign-on, by OpenID (app/api/auth/sso/callback) or
// SAML (app/api/auth/sso/saml/[orgId]/acs): the user the provider named is
// signed in as a password would sign them in, with the book's address rules,
// session limit and new-device notice, and the sign-in is in the audit trail.

import { NextResponse } from 'next/server';
import { db } from '../db';
import { logAudit } from '../audit';
import { createSession, cookieOptions, SESSION_COOKIE } from './session';
import { afterSignIn, assertSignInAllowed, knownDevice } from './sign-in-rules';

export interface SsoUser { id: number; org_id: number; name: string; role: string; home_branch_id: number | null; mfa_enabled_at: Date | null }

export async function completeSsoSignIn(
  user: SsoUser, opts: { ip: string | null; userAgent: string | null; site: string; how: string },
): Promise<NextResponse> {
  const who = { id: user.id, orgId: user.org_id, name: user.name, role: user.role };
  await assertSignInAllowed(db, who, opts.ip, opts.userAgent);
  await db.updateTable('users').set({ failed_logins: 0, locked_until: null, last_login_at: new Date() }).where('id', '=', user.id).execute();
  const device = await knownDevice(db, user.id, opts.userAgent);
  const { token, expiresAt } = await createSession(user.id, user.org_id, { ip: opts.ip, userAgent: opts.userAgent, activeBranchId: user.home_branch_id });
  await afterSignIn(db, who, opts.ip, opts.userAgent, device);
  await logAudit({
    orgId: user.org_id, actorUserId: user.id, actorName: user.name, action: 'login', targetType: 'session', targetId: String(user.id),
    detail: `Signed in with single sign-on (${opts.how})${user.mfa_enabled_at ? '; the provider\'s sign-in stands for the two-step code' : ''}`, ip: opts.ip, userAgent: opts.userAgent,
  });
  const res = NextResponse.redirect(`${opts.site}/`, 303);
  res.cookies.set(SESSION_COOKIE, token, cookieOptions(expiresAt));
  return res;
}
