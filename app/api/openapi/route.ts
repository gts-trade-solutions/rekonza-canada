import { route } from '@/lib/server/http';
import { openApiDocument } from '@/lib/server/openapi';

// The API described in OpenAPI 3.1 (lib/server/openapi.ts), for whoever
// signs in or holds a key: Settings → Developer → API documentation reads it,
// and so can Postman or a code generator.

export const GET = route(async ({ req }) => openApiDocument(new URL(req.url).origin), { permission: { module: 'settings', action: 'view' } });
