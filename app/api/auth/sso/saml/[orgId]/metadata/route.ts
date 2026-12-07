import { NextResponse } from 'next/server';
import { db } from '@/lib/server/db';
import { samlSettingsOf } from '@/lib/server/auth/oidc';
import { samlFor } from '@/lib/server/auth/saml';
import { siteUrl } from '@/lib/server/mail/mailer';

// This app's SAML service-provider metadata for one company (lib/server/auth/saml.ts):
// its entity ID and assertion consumer URL, for the company's identity provider
// to import. Public by design, as every SP's metadata is; nothing secret is in it.

export const dynamic = 'force-dynamic';

export async function GET(req: Request, ctx: { params: Promise<{ orgId: string }> }) {
  const orgId = Number((await ctx.params).orgId);
  const s = Number.isInteger(orgId) && orgId > 0 ? await samlSettingsOf(db, orgId) : null;
  if (!s) return NextResponse.json({ error: 'SAML single sign-on is not set up for that company.', code: 'not_found' }, { status: 404 });
  const xml = samlFor(db, s, siteUrl(req)).generateServiceProviderMetadata(null, null);
  return new NextResponse(xml, { headers: { 'Content-Type': 'application/samlmetadata+xml; charset=utf-8', 'Cache-Control': 'no-store' } });
}
