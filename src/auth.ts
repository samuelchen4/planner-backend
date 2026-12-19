import { createHash, randomBytes } from 'node:crypto';

import { and, eq, isNull } from 'drizzle-orm';
import { createMiddleware } from 'hono/factory';
import { HTTPException } from 'hono/http-exception';
import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify, type JWTPayload } from 'jose';

import { db } from './db/client';
import { apiTokens } from './db/schema';
import { env } from './env';

export interface AuthVariables {
  userId: string;
}

const jwks = createRemoteJWKSet(new URL('/auth/v1/.well-known/jwks.json', env.SUPABASE_URL));
const secret = env.SUPABASE_JWT_SECRET && new TextEncoder().encode(env.SUPABASE_JWT_SECRET);

export async function verifyToken(token: string): Promise<JWTPayload> {
  const { alg } = decodeProtectedHeader(token);
  const options = { audience: 'authenticated' };
  if (alg === 'HS256') {
    if (!secret) throw new Error('HS256 token, but SUPABASE_JWT_SECRET is not set');
    return (await jwtVerify(token, secret, options)).payload;
  }
  return (await jwtVerify(token, jwks, options)).payload;
}

/** How a /v1 caller signed in. */
export type CallerKind = 'session' | 'oauth' | 'device';

export interface CallerVariables extends AuthVariables {
  caller: CallerKind;
}

/** Device tokens (see api_tokens) start with this, so they're told apart from JWTs at a glance. */
export const DEVICE_TOKEN_PREFIX = 'plt_';

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export const newDeviceToken = () => DEVICE_TOKEN_PREFIX + randomBytes(32).toString('base64url');

/** Don't write last_used_at more often than this per token. */
const LAST_USED_EVERY_MS = 60 * 60 * 1000;

/**
 * /v1 callers: an app's session, an assistant's OAuth token (Supabase JWTs carrying a client_id)
 * or a device token.
 */
export const requireCaller = createMiddleware<{ Variables: CallerVariables }>(async (c, next) => {
  const token = c.req.header('Authorization')?.match(/^Bearer (.+)$/)?.[1];
  if (!token) throw new HTTPException(401, { message: 'Sign-in required' });

  if (token.startsWith(DEVICE_TOKEN_PREFIX)) {
    const [row] = await db
      .select()
      .from(apiTokens)
      .where(and(eq(apiTokens.token_hash, hashToken(token)), isNull(apiTokens.revoked_at)));
    if (!row) throw new HTTPException(401, { message: 'Invalid or revoked token' });
    const lastUsed = row.last_used_at ? new Date(row.last_used_at).getTime() : 0;
    if (Date.now() - lastUsed > LAST_USED_EVERY_MS) {
      await db
        .update(apiTokens)
        .set({ last_used_at: new Date().toISOString() })
        .where(eq(apiTokens.id, row.id));
    }
    c.set('userId', row.user_id);
    c.set('caller', 'device');
    return next();
  }

  let claims: JWTPayload;
  try {
    claims = await verifyToken(token);
  } catch {
    throw new HTTPException(401, { message: 'Invalid or expired token' });
  }
  if (!claims.sub) throw new HTTPException(401, { message: 'Token has no user' });
  c.set('userId', claims.sub);
  c.set('caller', typeof claims.client_id === 'string' ? 'oauth' : 'session');
  await next();
});

export const requireUser = createMiddleware<{ Variables: AuthVariables }>(async (c, next) => {
  const token = c.req.header('Authorization')?.match(/^Bearer (.+)$/)?.[1];
  if (!token) throw new HTTPException(401, { message: 'Sign-in required' });
  let claims: JWTPayload;
  try {
    claims = await verifyToken(token);
  } catch {
    throw new HTTPException(401, { message: 'Invalid or expired token' });
  }
  if (!claims.sub) throw new HTTPException(401, { message: 'Token has no user' });
  c.set('userId', claims.sub);
  await next();
});
