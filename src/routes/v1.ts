// The public API: everything outside the apps' own sync (Siri, Shortcuts, the MCP server) does
// its work through these endpoints. Dates and times are local to the user's time zone: the
// X-Time-Zone header if sent (Siri sends the phone's), else the one the apps saved (PUT /v1/me).
// See planner-app/notes/agent-access-plan.md.

import { and, desc, eq, isNull } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { z } from 'zod';

import { hashToken, newDeviceToken, requireCaller, type CallerVariables } from '../auth';
import { asUser } from '../db/as-user';
import { apiTokens, userProfiles } from '../db/schema';
import { getDays, MAX_RANGE_DAYS } from '../planner/days';
import { addDaysToKey } from '../planner/recurrence';
import {
  createTaskSchema,
  daysQuerySchema,
  newTokenSchema,
  profileSchema,
  scopeSchema,
  searchQuerySchema,
  updateTaskSchema,
} from '../planner/schemas';
import type { Ctx } from '../planner/store';
import {
  createTask,
  deleteTask,
  getTask,
  listLists,
  searchTasks,
  updateTask,
} from '../planner/tasks';
import { isTimeZone, todayIn } from '../planner/zoned';

type C = Context<{ Variables: CallerVariables }>;

/** Parses with `schema`, or answers 400 with what's wrong. */
function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const message = result.error.issues
      .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
      .join('; ');
    throw new HTTPException(400, { message });
  }
  return result.data;
}

const body = async (c: C) =>
  c.req.json().catch(() => {
    throw new HTTPException(400, { message: 'Expected a JSON body' });
  });

async function savedTimeZone(userId: string): Promise<string | null> {
  const [row] = await asUser(userId, (tx) =>
    tx.select().from(userProfiles).where(eq(userProfiles.user_id, userId)),
  );
  return row?.time_zone ?? null;
}

/** The caller and their time zone (header, else saved, else UTC). */
async function ctxOf(c: C): Promise<Ctx> {
  const userId = c.get('userId');
  const header = c.req.header('X-Time-Zone');
  if (header && isTimeZone(header)) return { userId, tz: header };
  return { userId, tz: (await savedTimeZone(userId)) ?? 'UTC' };
}

/** Only an app's own sign-in may manage device tokens (not a token, not an assistant). */
function requireSession(c: C) {
  if (c.get('caller') !== 'session') {
    throw new HTTPException(403, { message: 'Manage tokens from the Planner app' });
  }
}

export const v1Routes = new Hono<{ Variables: CallerVariables }>()
  .onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    console.error(err);
    return c.json({ error: 'Internal error' }, 500);
  })
  .use(requireCaller)

  // ─── Me ────────────────────────────────────────────────────────────────────────────────────
  .get('/me', async (c) => {
    const ctx = await ctxOf(c);
    return c.json({
      user_id: ctx.userId,
      time_zone: ctx.tz,
      today: todayIn(ctx.tz),
      time_zone_saved: (await savedTimeZone(ctx.userId)) !== null,
    });
  })
  .put('/me', async (c) => {
    const { time_zone } = parse(profileSchema, await body(c));
    if (!isTimeZone(time_zone)) throw new HTTPException(400, { message: 'Unknown time zone' });
    const userId = c.get('userId');
    await asUser(userId, (tx) =>
      tx
        .insert(userProfiles)
        .values({ user_id: userId, time_zone })
        .onConflictDoUpdate({
          target: userProfiles.user_id,
          set: { time_zone, updated_at: new Date().toISOString() },
        }),
    );
    return c.json({ time_zone });
  })

  // ─── Days ──────────────────────────────────────────────────────────────────────────────────
  // A date, or 'today' / 'tomorrow' in the user's zone (callers needn't know the zone).
  .get('/days/:date', async (c) => {
    const ctx = await ctxOf(c);
    const param = c.req.param('date');
    const today = todayIn(ctx.tz);
    const date = param === 'today' ? today : param === 'tomorrow' ? addDaysToKey(today, 1) : param;
    const { from } = parse(daysQuerySchema, { from: date });
    const [day] = await getDays(ctx, from, from);
    return c.json(day);
  })
  .get('/days', async (c) => {
    const ctx = await ctxOf(c);
    const q = parse(daysQuerySchema, c.req.query());
    const to = q.to ?? q.from;
    if (to < q.from) throw new HTTPException(400, { message: 'to is before from' });
    if (to > addDaysToKey(q.from, MAX_RANGE_DAYS)) {
      throw new HTTPException(400, { message: `At most ${MAX_RANGE_DAYS} days at a time` });
    }
    return c.json({ days: await getDays(ctx, q.from, to) });
  })

  // ─── Tasks ─────────────────────────────────────────────────────────────────────────────────
  .get('/tasks', async (c) => {
    const ctx = await ctxOf(c);
    const q = parse(searchQuerySchema, c.req.query());
    const today = todayIn(ctx.tz);
    const from = q.from ?? addDaysToKey(today, -7);
    const to = q.to ?? addDaysToKey(today, 60);
    if (to < from || to > addDaysToKey(from, 400)) {
      throw new HTTPException(400, { message: 'Search at most 400 days at a time' });
    }
    return c.json({ tasks: await searchTasks(ctx, q.q, from, to, q.include_done) });
  })
  .get('/tasks/:id', async (c) => c.json(await getTask(await ctxOf(c), c.req.param('id'))))
  .post('/tasks', async (c) => {
    const ctx = await ctxOf(c);
    const input = parse(createTaskSchema, await body(c));
    return c.json(await createTask(ctx, input), 201);
  })
  .patch('/tasks/:id', async (c) => {
    const ctx = await ctxOf(c);
    const input = parse(updateTaskSchema, await body(c));
    const scope = parse(scopeSchema, c.req.query('scope'));
    return c.json(await updateTask(ctx, c.req.param('id'), input, scope));
  })
  .delete('/tasks/:id', async (c) => {
    const ctx = await ctxOf(c);
    const scope = parse(scopeSchema, c.req.query('scope'));
    return c.json(await deleteTask(ctx, c.req.param('id'), scope));
  })

  // ─── Lists ─────────────────────────────────────────────────────────────────────────────────
  .get('/lists', async (c) => c.json({ lists: await listLists(await ctxOf(c)) }))

  // ─── Device tokens ─────────────────────────────────────────────────────────────────────────
  .get('/tokens', async (c) => {
    const userId = c.get('userId');
    const rows = await asUser(userId, (tx) =>
      tx
        .select({
          id: apiTokens.id,
          name: apiTokens.name,
          created_at: apiTokens.created_at,
          last_used_at: apiTokens.last_used_at,
        })
        .from(apiTokens)
        .where(and(eq(apiTokens.user_id, userId), isNull(apiTokens.revoked_at)))
        .orderBy(desc(apiTokens.created_at)),
    );
    return c.json({ tokens: rows });
  })
  .post('/tokens', async (c) => {
    requireSession(c);
    const { name } = parse(newTokenSchema, await body(c));
    const userId = c.get('userId');
    const token = newDeviceToken();
    const [row] = await asUser(userId, (tx) =>
      tx
        .insert(apiTokens)
        .values({ user_id: userId, name, token_hash: hashToken(token) })
        .returning({ id: apiTokens.id, name: apiTokens.name, created_at: apiTokens.created_at }),
    );
    // The only time the token is shown.
    return c.json({ ...row, token }, 201);
  })
  .delete('/tokens/:id', async (c) => {
    requireSession(c);
    const userId = c.get('userId');
    const revoked = await asUser(userId, (tx) =>
      tx
        .update(apiTokens)
        .set({ revoked_at: new Date().toISOString() })
        .where(and(eq(apiTokens.id, c.req.param('id')), isNull(apiTokens.revoked_at)))
        .returning({ id: apiTokens.id }),
    );
    if (!revoked.length) throw new HTTPException(404, { message: 'No such token' });
    return c.json({ revoked: revoked[0]!.id });
  });
