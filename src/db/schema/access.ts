// Outside access (the /v1 API, MCP, Siri): the user's time zone and device tokens. Server-only:
// not in the PowerSync publication; the apps read and change them through /v1.

import { index, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { authUsers } from 'drizzle-orm/supabase';

import { ownerId, ownRows, timestamptz } from './columns';

/** Per-user settings the server needs: the time zone "today" and "3pm" are in. */
export const userProfiles = pgTable(
  'user_profiles',
  {
    user_id: uuid()
      .primaryKey()
      .references(() => authUsers.id, { onDelete: 'cascade' }),
    /** IANA zone, e.g. 'America/Denver'. Set by the apps on launch. */
    time_zone: text().notNull(),
    updated_at: timestamptz().notNull().defaultNow(),
  },
  (t) => [ownRows('user_profiles', t.user_id)],
);

/**
 * Long-lived tokens for a device's own access (Siri on an iPhone), separate from its sign-in
 * session: revocable one by one. Only a hash is stored; the token is shown once.
 */
export const apiTokens = pgTable(
  'api_tokens',
  {
    id: uuid().primaryKey().defaultRandom(),
    user_id: ownerId(),
    /** 'Siri on iPhone'. */
    name: text().notNull(),
    /** SHA-256 (hex) of the token. */
    token_hash: text().notNull(),
    created_at: timestamptz().notNull().defaultNow(),
    last_used_at: timestamptz(),
    revoked_at: timestamptz(),
  },
  (t) => [
    uniqueIndex('api_tokens_hash_idx').on(t.token_hash),
    index('api_tokens_user_idx').on(t.user_id),
    ownRows('api_tokens', t.user_id),
  ],
);

export type UserProfile = typeof userProfiles.$inferSelect;
export type ApiToken = typeof apiTokens.$inferSelect;
