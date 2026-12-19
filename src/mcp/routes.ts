// /mcp over Streamable HTTP (stateless: a fresh server per request, which suits Cloud Run), and
// the OAuth discovery documents that send assistants to Supabase to sign in (RFC 9728).
// Supabase is the authorization server (its OAuth 2.1 server, with dynamic client registration);
// the consent screen is planner-web's /oauth/consent.

import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono, type Context } from 'hono';

import { env } from '../env';
import { v1Routes } from '../routes/v1';
import { createMcpServer } from './server';

const authServer = () => new URL('/auth/v1', env.SUPABASE_URL).toString();

/** This API's public origin (Cloud Run terminates TLS, so trust the forwarded protocol). */
function origin(c: Context): string {
  if (env.PUBLIC_URL) return env.PUBLIC_URL.replace(/\/$/, '');
  const url = new URL(c.req.url);
  const proto = c.req.header('X-Forwarded-Proto') ?? url.protocol.replace(':', '');
  return `${proto}://${c.req.header('Host') ?? url.host}`;
}

const resourceMetadata = (c: Context) => ({
  resource: `${origin(c)}/mcp`,
  authorization_servers: [authServer()],
  bearer_methods_supported: ['header'],
  resource_name: 'Planner',
});

/** Asks the client to sign in, pointing it at the metadata above. */
function unauthorized(c: Context, error?: string) {
  const params = [
    `resource_metadata="${origin(c)}/.well-known/oauth-protected-resource/mcp"`,
    ...(error ? [`error="${error}"`] : []),
  ];
  c.header('WWW-Authenticate', `Bearer ${params.join(', ')}`);
  return c.json({ error: 'Sign-in required' }, 401);
}

let asMetadata: { body: unknown; at: number } | null = null;
const AS_METADATA_TTL_MS = 60 * 60 * 1000;

export const mcpRoutes = new Hono()
  .get('/.well-known/oauth-protected-resource', (c) => c.json(resourceMetadata(c)))
  .get('/.well-known/oauth-protected-resource/mcp', (c) => c.json(resourceMetadata(c)))
  // For clients that look for the authorization server on this host (older MCP spec): Supabase's.
  .get('/.well-known/oauth-authorization-server', async (c) => {
    if (!asMetadata || Date.now() - asMetadata.at > AS_METADATA_TTL_MS) {
      const res = await fetch(
        new URL('/.well-known/oauth-authorization-server/auth/v1', env.SUPABASE_URL),
      );
      if (!res.ok) return c.json({ error: 'Authorization server unavailable' }, 502);
      asMetadata = { body: await res.json(), at: Date.now() };
    }
    return c.json(asMetadata.body as Record<string, unknown>);
  })
  .all('/mcp', async (c) => {
    const token = c.req.header('Authorization')?.match(/^Bearer (.+)$/)?.[1];
    if (!token) return unauthorized(c);
    // The API decides who this is, as for every other caller.
    const me = await v1Routes.request('/me', { headers: { Authorization: `Bearer ${token}` } });
    if (me.status === 401) return unauthorized(c, 'invalid_token');
    if (!me.ok) return c.json({ error: 'Temporary failure, retry' }, 503);

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = createMcpServer(token);
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      void server.close();
    }
  });
