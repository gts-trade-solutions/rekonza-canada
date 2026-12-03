'use client';

// Single sign-on (migration 147, lib/server/auth/oidc.ts): the company's own
// identity provider by OpenID Connect, the email domains it signs in, and
// whether a password is still accepted. Shown to admins only.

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

interface Config { issuer: string; clientId: string; hasSecret: boolean; domains: string[]; enabled: boolean; enforce: boolean }
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function SsoPanel() {
  const isAdmin = useAppStore((s) => s.session?.role) === 'admin';
  const data = useApi(() => (isAdmin ? api.get<{ config: Config | null; redirectUri: string }>('/api/sso') : Promise.resolve(null)), [isAdmin]);
  const [f, setF] = useState<{ issuer: string; clientId: string; clientSecret: string; domains: string; enabled: boolean; enforce: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [tested, setTested] = useState<{ ok: boolean; message: string } | null>(null);
  if (!isAdmin || !data.data) return null;
  const c = data.data.config;
  const v = f ?? { issuer: c?.issuer ?? '', clientId: c?.clientId ?? '', clientSecret: '', domains: c?.domains.join(', ') ?? '', enabled: c?.enabled ?? true, enforce: c?.enforce ?? false };
  const set = (patch: Partial<typeof v>) => setF({ ...v, ...patch });
  const post = async (payload: Record<string, unknown>, ok: string) => {
    setBusy(true);
    try { await api.post('/api/sso', payload); toast.success(ok); setF(null); await data.refetch(); } catch (e) { toast.error('Not saved', { description: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <Card className="space-y-3 p-5" data-slot="sso-panel">
      <div className="flex items-start gap-2">
        <KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            Single sign-on
            {c && <Badge variant="outline" className="text-[10px]" data-slot="sso-status">{c.enabled ? (c.enforce ? 'On, required' : 'On') : 'Off'}</Badge>}
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            Sign your people in through your own identity provider (Microsoft Entra ID, Google Workspace, Okta, Auth0, Keycloak) by OpenID Connect.
            Register this app with the provider as a web application with the redirect address below, then enter what it gives you.
            Only people already added as users can sign in; the provider&apos;s own sign-in stands for the two-step code.
          </p>
        </div>
      </div>
      <p className="rounded-md bg-muted/40 px-3 py-2 font-mono text-xs" data-slot="sso-redirect">Redirect address: {data.data.redirectUri}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Issuer" hint="e.g. https://login.microsoftonline.com/<tenant id>/v2.0">
          <Input value={v.issuer} onChange={(e) => set({ issuer: e.target.value })} placeholder="https://" data-slot="sso-issuer" />
        </Field>
        <Field label="Email domains" hint="Comma-separated: the emails this provider signs in.">
          <Input value={v.domains} onChange={(e) => set({ domains: e.target.value })} placeholder="example.ca" data-slot="sso-domains" />
        </Field>
        <Field label="Client id">
          <Input value={v.clientId} onChange={(e) => set({ clientId: e.target.value })} className="font-mono" data-slot="sso-client" />
        </Field>
        <Field label="Client secret" hint={c?.hasSecret ? 'On file, sealed. Type a new one to replace it.' : 'Stored sealed.'}>
          <Input type="password" value={v.clientSecret} onChange={(e) => set({ clientSecret: e.target.value })} autoComplete="new-password" data-slot="sso-secret" />
        </Field>
      </div>
      <div className="flex flex-wrap items-center gap-4 text-[13px]">
        <label className="flex items-center gap-2"><input type="checkbox" className="accent-primary" checked={v.enabled} onChange={(e) => set({ enabled: e.target.checked })} data-slot="sso-enabled" />On</label>
        <label className="flex items-center gap-2"><input type="checkbox" className="accent-primary" checked={v.enforce} disabled={!v.enabled} onChange={(e) => set({ enforce: e.target.checked })} data-slot="sso-enforce" />Require it: refuse passwords, except to admins</label>
      </div>
      {tested && <p className={tested.ok ? 'text-xs text-emerald-700 dark:text-emerald-400' : 'text-xs text-destructive'} data-slot="sso-test-result">{tested.message}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy || !v.issuer.trim()} data-slot="sso-test"
          onClick={async () => { setBusy(true); try { setTested(await api.post<{ ok: boolean; message: string }>('/api/sso', { action: 'test', issuer: v.issuer })); } catch (e) { setTested({ ok: false, message: errorText(e) }); } finally { setBusy(false); } }}>
          Test the provider
        </Button>
        <Button size="sm" disabled={busy || !v.issuer.trim() || !v.clientId.trim() || !v.domains.trim()} data-slot="sso-save"
          onClick={() => void post({ action: 'save', issuer: v.issuer, clientId: v.clientId, clientSecret: v.clientSecret || null, domains: v.domains.split(/[\s,;]+/).filter(Boolean), enabled: v.enabled, enforce: v.enforce }, 'Single sign-on saved')}>
          Save
        </Button>
        {c && <Button size="sm" variant="ghost" disabled={busy} onClick={() => window.confirm('Remove single sign-on? Everyone signs in with a password again.') && void post({ action: 'delete' }, 'Single sign-on removed')}>Remove</Button>}
      </div>
    </Card>
  );
}
