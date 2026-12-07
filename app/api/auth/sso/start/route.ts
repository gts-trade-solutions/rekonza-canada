import { NextResponse } from 'next/server';
import { transaction } from '@/lib/server/db';
import { ApiError } from '@/lib/server/http';
import { startSignIn } from '@/lib/server/auth/oidc';
import { siteUrl } from '@/lib/server/mail/mailer';

// Single sign-on, step 1 (lib/server/auth/oidc.ts): the email's domain names
// the company's identity provider, and the browser is sent there. Anything
// wrong comes back to the sign-in page as a message.

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const site = siteUrl(req);
  const back = (message: string) => NextResponse.redirect(`${site}/login?sso_error=${encodeURIComponent(message)}`, 303);
  const email = new URL(req.url).searchParams.get('email')?.trim() ?? '';
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return back('Give your work email to sign in with single sign-on.');
  try {
    const { url } = await transaction((trx) => startSignIn(trx, { email, redirectUri: `${site}/api/auth/sso/callback`, site }));
    return NextResponse.redirect(url, 303);
  } catch (e) {
    if (e instanceof ApiError) return back(e.message);
    console.error('[sso] start failed', e);
    return back('Could not reach the identity provider. Try again, or sign in with your password.');
  }
}
