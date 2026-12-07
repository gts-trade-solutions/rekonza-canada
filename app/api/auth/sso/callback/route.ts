import { NextResponse } from 'next/server';
import { transaction } from '@/lib/server/db';
import { ApiError } from '@/lib/server/http';
import { finishSignIn } from '@/lib/server/auth/oidc';
import { completeSsoSignIn } from '@/lib/server/auth/sso-session';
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
    return await completeSsoSignIn(user, { ip, userAgent, site, how: new URL(issuer).host });
  } catch (e) {
    if (e instanceof ApiError) return back(e.message);
    console.error('[sso] callback failed', e);
    return back('The sign-in could not be completed. Try again, or sign in with your password.');
  }
}
