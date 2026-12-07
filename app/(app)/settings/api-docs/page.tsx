'use client';

// The API documentation, read from /api/openapi: every path with its methods,
// parameters and request body, and the JSON document to download for Postman
// or a code generator (lib/server/openapi.ts).

import { useState } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { AsyncPage, LoadingRows } from '@/components/shared/async-state';
import { downloadJson } from '@/components/shared/report-shell';
import { api } from '@/lib/api/client';
import { useApi } from '@/lib/api/use-api';
import { cn } from '@/lib/utils';

type Schema = Record<string, unknown>;
interface Operation { tags?: string[]; summary?: string; description?: string; parameters?: { name: string; in: string; required?: boolean; description?: string; schema?: Schema }[]; requestBody?: { content: Record<string, { schema: Schema }> } }
interface Doc { openapi: string; info: { title: string; version: string; description: string }; servers: { url: string }[]; components: { schemas: Record<string, Schema> }; paths: Record<string, Record<string, Operation>> }

const METHOD_TONE: Record<string, string> = { get: 'bg-sky-500/15 text-sky-700 dark:text-sky-300', post: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300', put: 'bg-amber-500/15 text-amber-700 dark:text-amber-300', patch: 'bg-amber-500/15 text-amber-700 dark:text-amber-300', delete: 'bg-red-500/15 text-red-700 dark:text-red-300' };

/** A JSON Schema as a short, readable list of its fields. */
function Fields({ schema, doc, depth = 0 }: { schema: Schema; doc: Doc; depth?: number }) {
  const ref = schema.$ref as string | undefined;
  const s = ref ? doc.components.schemas[ref.split('/').pop()!] : schema;
  if (!s) return null;
  const props = (s.properties ?? {}) as Record<string, Schema>;
  const required = new Set((s.required as string[] | undefined) ?? []);
  if (!Object.keys(props).length) return <p className="text-[11.5px] text-muted-foreground">{String(s.type ?? 'object')}{s.description ? ` — ${String(s.description)}` : ''}</p>;
  return (
    <ul className={cn('space-y-0.5 text-[12px]', depth > 0 && 'ml-4 border-l pl-3')}>
      {Object.entries(props).map(([k, v]) => {
        const type = Array.isArray(v.type) ? (v.type as string[]).join(' | ') : (v.type as string | undefined) ?? (v.$ref ? 'object' : v.anyOf || v.oneOf ? 'one of' : '');
        const en = v.enum as string[] | undefined;
        const items = v.items as Schema | undefined;
        return (
          <li key={k}>
            <span className="font-mono">{k}</span>{required.has(k) && <span className="text-destructive">*</span>}
            <span className="text-muted-foreground"> {type}{en ? `: ${en.join(', ')}` : ''}{v.format ? ` (${String(v.format)})` : ''}{v.description ? ` — ${String(v.description)}` : ''}</span>
            {!!(v.properties || v.$ref) && depth < 2 && <Fields schema={v} doc={doc} depth={depth + 1} />}
            {!!items && !!(items.properties || items.$ref) && depth < 2 && <Fields schema={items} doc={doc} depth={depth + 1} />}
          </li>
        );
      })}
    </ul>
  );
}

export default function ApiDocsPage() {
  const state = useApi<Doc>(() => api.get('/api/openapi'), []);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="space-y-4" data-slot="api-docs-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold">API documentation</h1>
          <p className="max-w-3xl text-[13px] text-muted-foreground">Every route an integration can call, with its parameters and the JSON it takes. The request bodies for invoices and bills are rendered from the same rules that check them in the app. Keys are made under <Link className="text-link hover:underline" href="/settings?tab=developer">Settings → Developer</Link>.</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => state.data && downloadJson('rekonza-openapi.json', state.data)} disabled={!state.data} data-slot="api-docs-download">Download OpenAPI JSON</Button>
        </div>
      </div>
      <AsyncPage state={state} loading={<LoadingRows rows={8} />}>
        {(d) => (
          <div className="space-y-3">
            <Card className="p-4 text-[13px]">
              <p className="font-semibold">{d.info.title} · v{d.info.version} · OpenAPI {d.openapi}</p>
              <p className="mt-1 text-muted-foreground">{d.info.description}</p>
              <pre className="mt-2 overflow-x-auto rounded-md bg-muted p-3 text-xs">{`curl ${d.servers[0]?.url ?? ''}/api/invoices -H "Authorization: Bearer rk_live_…"`}</pre>
            </Card>
            {Object.entries(d.paths).map(([path, ops]) => (
              <Card key={path} className="p-0" data-slot="api-path">
                {Object.entries(ops).map(([method, op]) => {
                  const key = `${method} ${path}`;
                  const bodySchema = op.requestBody?.content['application/json']?.schema;
                  return (
                    <div key={key} className="border-b last:border-0">
                      <button type="button" className="flex w-full items-center gap-3 px-4 py-2.5 text-left text-[13px] hover:bg-muted/40" onClick={() => setOpen(open === key ? null : key)} data-slot="api-op">
                        <span className={cn('w-14 rounded px-1.5 py-0.5 text-center text-[10px] font-semibold uppercase', METHOD_TONE[method] ?? 'bg-muted')}>{method}</span>
                        <span className="font-mono">{path}</span>
                        <span className="text-muted-foreground">{op.summary}</span>
                        {op.tags?.[0] && <span className="ml-auto text-[11px] text-muted-foreground">{op.tags[0]}</span>}
                      </button>
                      {open === key && (
                        <div className="space-y-2 border-t bg-muted/20 px-4 py-3">
                          {op.description && <p className="text-[12.5px] text-muted-foreground">{op.description}</p>}
                          {op.parameters?.length ? <div><p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Parameters</p><ul className="text-[12px]">{op.parameters.map((p) => <li key={p.name}><span className="font-mono">{p.name}</span>{p.required && <span className="text-destructive">*</span>} <span className="text-muted-foreground">({p.in}) {p.description}</span></li>)}</ul></div> : null}
                          {bodySchema && <div><p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Request body (JSON)</p><Fields schema={bodySchema} doc={d} /></div>}
                        </div>
                      )}
                    </div>
                  );
                })}
              </Card>
            ))}
          </div>
        )}
      </AsyncPage>
    </div>
  );
}
