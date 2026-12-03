import { NextResponse } from 'next/server';
import { db, transaction } from '@/lib/server/db';
import { ApiError } from '@/lib/server/http';
import { logAudit } from '@/lib/server/audit';
import { finishSignIn } from '@/lib/server/auth/oidc';
import { createSession, cookieOptions, SESSION_COOKIE } from '@/lib/server/auth/session';
import { afterSignIn, assertSignInAllowed, knownDevice } from '@/lib/server/auth/sign-in-rules';
import { clientIp } from '@/lib/server/client-ip';
import { siteUrl } from '@/lib/server/mail/mailer';

// Single sign-on, step 2 (lib/server/auth/oidc.ts): the provider sends the
// browser back with a code. The code is exchanged and the ID token checked;
// the user it names is signed in as a password would sign them in, with the
// book's address rules, session limit and new-device notice.

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const site = siteUrl(req);
  const back = (message: string) => NextResponse.redirect(`${site}/login?sso_error=${encodeURIComponent(message)}`, 303);
  const q = new URL(req.url).searchParams;
  const error = q.get('error');
  if (error) return back(`The identity provider refused the sign-in: ${q.get('error_description') || error}.`);
  const code = q.get('code');
  const state = q.get('state');
  if (!code || !state) return back('The identity provider sent no sign-in. Start again.');
  const ip = clientIp(req);
  const userAgent = req.headers.get('user-agent');
  try {
    const { user, issuer } = await transaction((trx) => finishSignIn(trx, { code, state }));
    const who = { id: user.id, orgId: user.org_id, name: user.name, role: user.role };
    await assertSignInAllowed(db, who, ip, userAgent);
    await db.updateTable('users').set({ failed_logins: 0, locked_until: null, last_login_at: new Date() }).where('id', '=', user.id).execute();
    const device = await knownDevice(db, user.id, userAgent);
    const { token, expiresAt } = await createSession(user.id, user.org_id, { ip, userAgent, activeBranchId: user.home_branch_id });
    await afterSignIn(db, who, ip, userAgent, device);
    await logAudit({
      orgId: user.org_id, actorUserId: user.id, actorName: user.name, action: 'login', targetType: 'session', targetId: String(user.id),
      detail: `Signed in with single sign-on (${new URL(issuer).host})${user.mfa_enabled_at ? '; the provider\'s sign-in stands for the two-step code' : ''}`, ip, userAgent,
    });
    const res = NextResponse.redirect(`${site}/`, 303);
    res.cookies.set(SESSION_COOKIE, token, cookieOptions(expiresAt));
    return res;
  } catch (e) {
    if (e instanceof ApiError) return back(e.message);
    console.error('[sso] callback failed', e);
    return back('The sign-in could not be completed. Try again, or sign in with your password.');
  }
}
