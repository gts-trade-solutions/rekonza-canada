'use client';

// Single sign-on (migrations 147 and 172; lib/server/auth/oidc.ts and saml.ts):
// the company's own identity provider by OpenID Connect or SAML 2.0, the email
// domains it signs in, and whether a password is still accepted. Admins only.

import { useState } from 'react';
import { KeyRound } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Field } from '@/components/shared/form-bits';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { useAppStore } from '@/lib/store';

type Protocol = 'oidc' | 'saml';
interface CertInfo { subject: string; validTo: string; expired: boolean; fingerprint: string }
interface Config {
  protocol: Protocol; issuer: string; clientId: string | null; hasSecret: boolean; domains: string[]; enabled: boolean; enforce: boolean;
  samlEntryPoint: string | null; certificates: CertInfo[];
}
interface Sso { config: Config | null; redirectUri: string; saml: { entityId: string; acsUrl: string; metadataUrl: string } }
interface Form { protocol: Protocol; issuer: string; clientId: string; clientSecret: string; domains: string; enabled: boolean; enforce: boolean; samlEntryPoint: string; samlCertificate: string }
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function SsoPanel() {
  const isAdmin = useAppStore((s) => s.session?.role) === 'admin';
  const data = useApi(() => (isAdmin ? api.get<Sso>('/api/sso') : Promise.resolve(null)), [isAdmin]);
  const [f, setF] = useState<Form | null>(null);
  const [busy, setBusy] = useState(false);
  const [tested, setTested] = useState<{ ok: boolean; message: string } | null>(null);
  if (!isAdmin || !data.data) return null;
  const c = data.data.config;
  const v: Form = f ?? {
    protocol: c?.protocol ?? 'oidc', issuer: c?.issuer ?? '', clientId: c?.clientId ?? '', clientSecret: '', domains: c?.domains.join(', ') ?? '',
    enabled: c?.enabled ?? true, enforce: c?.enforce ?? false, samlEntryPoint: c?.samlEntryPoint ?? '', samlCertificate: '',
  };
  const saml = v.protocol === 'saml';
  const set = (patch: Partial<Form>) => { setF({ ...v, ...patch }); setTested(null); };
  const post = async (payload: Record<string, unknown>, ok: string) => {
    setBusy(true);
    try { await api.post('/api/sso', payload); toast.success(ok); setF(null); await data.refetch(); } catch (e) { toast.error('Not saved', { description: errorText(e) }); } finally { setBusy(false); }
  };
  const hasCert = c?.protocol === 'saml' && c.certificates.length > 0;
  const ready = !!v.issuer.trim() && !!v.domains.trim() && (saml ? !!v.samlEntryPoint.trim() && (hasCert || !!v.samlCertificate.trim()) : !!v.clientId.trim());
  const copy = (text: string) => { void navigator.clipboard?.writeText(text).then(() => toast.success('Copied')); };
  return (
    <Card className="space-y-3 p-5" data-slot="sso-panel">
      <div className="flex items-start gap-2">
        <KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            Single sign-on
            {c && <Badge variant="outline" className="text-[10px]" data-slot="sso-status">{c.protocol === 'saml' ? 'SAML · ' : 'OpenID · '}{c.enabled ? (c.enforce ? 'On, required' : 'On') : 'Off'}</Badge>}
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            Sign your people in through your own identity provider: by OpenID Connect (Microsoft Entra ID, Google Workspace, Okta, Auth0, Keycloak) or by SAML 2.0 (Entra ID, Okta, OneLogin, ADFS, JumpCloud).
            Only people already added as users can sign in; the provider&apos;s own sign-in stands for the two-step code.
          </p>
        </div>
      </div>
      <div className="inline-flex rounded-md border p-0.5 text-[12px]" data-slot="sso-protocol">
        {(['oidc', 'saml'] as const).map((p) => (
          <button key={p} type="button" onClick={() => set({ protocol: p })} data-slot={`sso-protocol-${p}`}
            className={v.protocol === p ? 'rounded bg-primary px-2.5 py-1 text-primary-foreground' : 'rounded px-2.5 py-1 text-muted-foreground hover:bg-muted'}>
            {p === 'oidc' ? 'OpenID Connect' : 'SAML 2.0'}
          </button>
        ))}
      </div>
      {saml ? (
        <div className="space-y-1 rounded-md bg-muted/40 px-3 py-2 text-xs" data-slot="sso-saml-sp">
          <p className="text-muted-foreground">Give your provider these, or have it import the metadata URL:</p>
          {([['Entity ID (audience)', data.data.saml.entityId], ['Reply / ACS URL', data.data.saml.acsUrl], ['Metadata URL', data.data.saml.metadataUrl]] as const).map(([label, value]) => (
            <p key={label} className="flex flex-wrap items-center gap-2"><span className="w-40 text-muted-foreground">{label}</span><span className="font-mono">{value}</span>
              <button type="button" className="text-link hover:underline" onClick={() => copy(value)}>Copy</button></p>
          ))}
          <p className="text-muted-foreground">Send the user&apos;s email as the NameID (email address format) or as an &quot;email&quot; attribute, and sign the assertion.</p>
        </div>
      ) : (
        <p className="rounded-md bg-muted/40 px-3 py-2 font-mono text-xs" data-slot="sso-redirect">Redirect address: {data.data.redirectUri}</p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={saml ? 'Provider entity ID (Issuer)' : 'Issuer'} hint={saml ? 'e.g. https://sts.windows.net/<tenant id>/ or http://www.okta.com/<id>' : 'e.g. https://login.microsoftonline.com/<tenant id>/v2.0'}>
          <Input value={v.issuer} onChange={(e) => set({ issuer: e.target.value })} placeholder={saml ? '' : 'https://'} data-slot="sso-issuer" />
        </Field>
        <Field label="Email domains" hint="Comma-separated: the emails this provider signs in.">
          <Input value={v.domains} onChange={(e) => set({ domains: e.target.value })} placeholder="example.ca" data-slot="sso-domains" />
        </Field>
        {saml ? (
          <>
            <Field label="Single sign-on URL" hint="Where the browser is sent to sign in, from the provider's SAML set-up" className="sm:col-span-2">
              <Input value={v.samlEntryPoint} onChange={(e) => set({ samlEntryPoint: e.target.value })} placeholder="https://" data-slot="sso-saml-entry" />
            </Field>
            <Field label="Signing certificate" className="sm:col-span-2"
              hint={hasCert ? `On file: ${c!.certificates.map((x) => `${x.subject}, until ${x.validTo}${x.expired ? ' (expired)' : ''}`).join('; ')}. Paste a new one to replace it.` : 'The X.509 certificate (PEM, or the base64 from the metadata). Every assertion is checked against it.'}>
              <textarea value={v.samlCertificate} onChange={(e) => set({ samlCertificate: e.target.value })} rows={4} placeholder="-----BEGIN CERTIFICATE-----"
                className="w-full rounded-md border border-input bg-surface px-2 py-1.5 font-mono text-[11px]" data-slot="sso-saml-cert" />
            </Field>
          </>
        ) : (
          <>
            <Field label="Client id">
              <Input value={v.clientId} onChange={(e) => set({ clientId: e.target.value })} className="font-mono" data-slot="sso-client" />
            </Field>
            <Field label="Client secret" hint={c?.hasSecret ? 'On file, sealed. Type a new one to replace it.' : 'Stored sealed.'}>
              <Input type="password" value={v.clientSecret} onChange={(e) => set({ clientSecret: e.target.value })} autoComplete="new-password" data-slot="sso-secret" />
            </Field>
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-4 text-[13px]">
        <label className="flex items-center gap-2"><input type="checkbox" className="accent-primary" checked={v.enabled} onChange={(e) => set({ enabled: e.target.checked })} data-slot="sso-enabled" />On</label>
        <label className="flex items-center gap-2"><input type="checkbox" className="accent-primary" checked={v.enforce} disabled={!v.enabled} onChange={(e) => set({ enforce: e.target.checked })} data-slot="sso-enforce" />Require it: refuse passwords, except to admins</label>
      </div>
      {tested && <p className={tested.ok ? 'text-xs text-emerald-700 dark:text-emerald-400' : 'text-xs text-destructive'} data-slot="sso-test-result">{tested.message}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy || (saml ? !v.samlEntryPoint.trim() : !v.issuer.trim())} data-slot="sso-test"
          onClick={async () => { setBusy(true); try { setTested(await api.post<{ ok: boolean; message: string }>('/api/sso', { action: 'test', protocol: v.protocol, issuer: v.issuer, samlEntryPoint: v.samlEntryPoint, samlCertificate: v.samlCertificate || null })); } catch (e) { setTested({ ok: false, message: errorText(e) }); } finally { setBusy(false); } }}>
          {saml ? 'Check the settings' : 'Test the provider'}
        </Button>
        <Button size="sm" disabled={busy || !ready} data-slot="sso-save"
          onClick={() => void post({
            action: 'save', protocol: v.protocol, issuer: v.issuer, domains: v.domains.split(/[\s,;]+/).filter(Boolean), enabled: v.enabled, enforce: v.enforce,
            ...(saml ? { samlEntryPoint: v.samlEntryPoint, samlCertificate: v.samlCertificate || null } : { clientId: v.clientId, clientSecret: v.clientSecret || null }),
          }, 'Single sign-on saved')}>
          Save
        </Button>
        {c && <Button size="sm" variant="ghost" disabled={busy} onClick={() => window.confirm('Remove single sign-on? Everyone signs in with a password again.') && void post({ action: 'delete' }, 'Single sign-on removed')}>Remove</Button>}
      </div>
    </Card>
  );
}
