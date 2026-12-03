'use client';

// SCIM user provisioning (migration 156, lib/server/auth/scim.ts): the
// identity provider adds, changes and switches off users here. An admin makes
// the token (shown once) and chooses the role new users start with.

import { useState } from 'react';
import { Users } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { useAppStore } from '@/lib/store';

interface Scim { token: { prefix: string; defaultRole: string; createdAt: string; lastUsedAt: string | null } | null; managedUsers: number; baseUrl: string }
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function ScimPanel() {
  const isAdmin = useAppStore((s) => s.session?.role) === 'admin';
  const data = useApi(() => (isAdmin ? api.get<{ scim: Scim }>('/api/sso') : Promise.resolve(null)), [isAdmin]);
  const [role, setRole] = useState('viewer');
  const [shown, setShown] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!isAdmin || !data.data) return null;
  const s = data.data.scim;
  const make = async () => {
    if (s.token && !confirm('A new token stops the one the identity provider uses now. Make a new one?')) return;
    setBusy(true);
    try {
      const r = await api.post<{ token: string }>('/api/sso', { action: 'scim-token', defaultRole: role });
      setShown(r.token);
      await data.refetch();
    } catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };
  const revoke = async () => {
    if (!confirm('Revoke the token? The identity provider will no longer be able to add or switch off users.')) return;
    setBusy(true);
    try { await api.post('/api/sso', { action: 'scim-revoke' }); setShown(null); toast.success('Token revoked'); await data.refetch(); } catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <Card className="space-y-3 p-5" data-slot="scim-panel">
      <div className="flex items-center gap-2">
        <Users className="size-4 text-muted-foreground" />
        <p className="font-semibold">User provisioning (SCIM)</p>
        <Badge variant="outline" className="text-[10px]" data-slot="scim-status">{s.token ? 'On' : 'Off'}</Badge>
      </div>
      <p className="text-[13px] text-muted-foreground">
        Your identity provider (Microsoft Entra ID, Okta, Google Workspace and others) can add people when they are given the app, change their name or email, and switch them off when they leave.
        Admins are made here, never by the provider; a user it removes is switched off, and their work stays theirs.
      </p>
      <p className="rounded-md bg-muted/40 px-3 py-2 font-mono text-xs" data-slot="scim-base">SCIM base URL: {s.baseUrl}</p>
      {s.token && (
        <p className="text-[13px]" data-slot="scim-token-info">
          Token <span className="font-mono">{s.token.prefix}…</span>, new users start as <span className="font-medium">{s.token.defaultRole}</span>
          {' · '}{s.token.lastUsedAt ? `last used ${new Date(s.token.lastUsedAt).toLocaleString()}` : 'not used yet'} · {s.managedUsers} user{s.managedUsers === 1 ? '' : 's'} provisioned
        </p>
      )}
      {shown && (
        <div className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[13px]" data-slot="scim-token-shown">
          <p className="font-medium">Copy this token into the identity provider now: it is not shown again.</p>
          <p className="break-all font-mono text-xs" data-slot="scim-token-value">{shown}</p>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <label className="flex items-center gap-2">New users start as
          <select className="h-8 rounded-md border bg-background px-2" value={role} onChange={(e) => setRole(e.target.value)} data-slot="scim-role">
            <option value="viewer">Viewer</option><option value="staff">Staff</option><option value="sales">Sales</option><option value="accountant">Accountant</option>
          </select>
        </label>
        <Button size="sm" onClick={() => void make()} disabled={busy} data-slot="scim-make">{s.token ? 'Make a new token' : 'Make a token'}</Button>
        {s.token && <Button size="sm" variant="outline" onClick={() => void revoke()} disabled={busy} data-slot="scim-revoke">Revoke</Button>}
      </div>
    </Card>
  );
}
