import { NextResponse } from 'next/server';
import { transaction } from '@/lib/server/db';
import { ApiError } from '@/lib/server/http';
import { finishSamlSignIn } from '@/lib/server/auth/oidc';
import { completeSsoSignIn } from '@/lib/server/auth/sso-session';
import { clientIp } from '@/lib/server/client-ip';
import { siteUrl } from '@/lib/server/mail/mailer';

// SAML single sign-on, the assertion consumer (lib/server/auth/saml.ts): the
// provider posts the SAMLResponse here, for this company. Checked, then the
// user it names is signed in as a password would sign them in. Anything wrong
// goes back to the sign-in page as a message.

export const dynamic = 'force-dynamic';

export async function POST(req: Request, ctx: { params: Promise<{ orgId: string }> }) {
  const site = siteUrl(req);
  const back = (message: string) => NextResponse.redirect(`${site}/login?sso_error=${encodeURIComponent(message)}`, 303);
  const orgId = Number((await ctx.params).orgId);
  if (!Number.isInteger(orgId) || orgId <= 0) return back('That sign-in address is not right. Start again from the sign-in page.');
  let samlResponse = '';
  try {
    const form = await req.formData();
    samlResponse = String(form.get('SAMLResponse') ?? '');
  } catch { /* not a form post */ }
  if (!samlResponse) return back('The identity provider sent no sign-in. Start again from the sign-in page.');
  if (samlResponse.length > 1_000_000) return back('The identity provider’s answer is too large.');
  try {
    const { user, issuer } = await transaction((trx) => finishSamlSignIn(trx, { orgId, samlResponse, site }));
    return await completeSsoSignIn(user, { ip: clientIp(req), userAgent: req.headers.get('user-agent'), site, how: `SAML, ${issuer}` });
  } catch (e) {
    if (e instanceof ApiError) return back(e.message);
    console.error('[sso] SAML sign-in failed', e);
    return back('The sign-in could not be completed. Try again, or sign in with your password.');
  }
}
