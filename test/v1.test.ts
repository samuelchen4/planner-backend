import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';

import { app } from '../src/app';
import { db } from '../src/db/client';
import { tasks } from '../src/db/schema';
import { occurrenceId } from '../src/planner/recurrence';
import { todayIn } from '../src/planner/zoned';
import { createUser, type TestUser } from './helpers';

const TZ = 'America/Denver';

let alice: TestUser;
let bob: TestUser;

beforeAll(async () => {
  [alice, bob] = await Promise.all([createUser(), createUser()]);
});

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function call(
  user: TestUser | { token: string } | null,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = { 'X-Time-Zone': TZ },
): Promise<{ status: number; body: Json }> {
  const res = await app.request(`/v1${path}`, {
    method,
    headers: {
      ...headers,
      ...(user && { Authorization: `Bearer ${user.token}` }),
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

const row = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0];

describe('auth', () => {
  it('requires a sign-in', async () => {
    expect((await call(null, 'GET', '/me')).status).toBe(401);
    expect((await call({ token: 'plt_nope' }, 'GET', '/me')).status).toBe(401);
  });
});

describe('time zone', () => {
  it('saves the zone and uses it without the header', async () => {
    expect((await call(alice, 'PUT', '/me', { time_zone: 'Mars/Base' })).status).toBe(400);
    expect((await call(alice, 'PUT', '/me', { time_zone: TZ })).status).toBe(200);
    const me = await call(alice, 'GET', '/me', undefined, {});
    expect(me.body).toMatchObject({ user_id: alice.id, time_zone: TZ, time_zone_saved: true });
    expect(me.body.today).toBe(todayIn(TZ));
  });
});

describe('tasks', () => {
  it('creates a timed task in local time and shows it on its day', async () => {
    const created = await call(alice, 'POST', '/tasks', {
      title: 'Dentist',
      date: '2027-01-05',
      start_time: '15:00',
      priority: 2,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      title: 'Dentist',
      date: '2027-01-05',
      start_time: '15:00',
      end_time: '15:30',
      priority: 2,
      done: false,
      repeat: null,
    });
    expect(new Date((await row(created.body.id))!.start_at!).toISOString()).toBe(
      '2027-01-05T22:00:00.000Z',
    );

    const day = await call(alice, 'GET', '/days/2027-01-05');
    expect(day.body.scheduled.map((t: Json) => t.title)).toEqual(['Dentist']);
    // Not Bob's.
    expect((await call(bob, 'GET', '/days/2027-01-05')).body.scheduled).toEqual([]);
    expect((await call(bob, 'GET', `/tasks/${created.body.id}`)).status).toBe(404);
  });

  it('runs an end before the start into the next day, on both days', async () => {
    const { body } = await call(alice, 'POST', '/tasks', {
      title: 'Late shift',
      date: '2027-01-06',
      start_time: '22:00',
      end_time: '01:00',
    });
    expect(body).toMatchObject({ start_time: '22:00', end_time: '01:00', ends_next_day: true });
    const days = await call(alice, 'GET', '/days?from=2027-01-06&to=2027-01-07');
    expect(days.body.days.map((d: Json) => d.scheduled.map((t: Json) => t.title))).toEqual([
      ['Late shift'],
      ['Late shift'],
    ]);
  });

  it('defaults to an all-day task today', async () => {
    const { body } = await call(alice, 'POST', '/tasks', { title: 'Buy milk' });
    expect(body).toMatchObject({ date: todayIn(TZ), start_time: null });
    const today = await call(alice, 'GET', `/days/${todayIn(TZ)}`);
    expect(today.body.all_day.map((t: Json) => t.title)).toContain('Buy milk');
  });

  it('updates, checks off and deletes', async () => {
    const { body: task } = await call(alice, 'POST', '/tasks', {
      title: 'Call mom',
      date: '2027-01-08',
    });
    const moved = await call(alice, 'PATCH', `/tasks/${task.id}`, {
      date: '2027-01-09',
      start_time: '18:00',
      priority: 3,
    });
    expect(moved.body).toMatchObject({ date: '2027-01-09', start_time: '18:00', priority: 3 });

    const done = await call(alice, 'PATCH', `/tasks/${task.id}`, { done: true });
    expect(done.body.done).toBe(true);
    expect((await row(task.id))!.completed_at).not.toBeNull();

    const allDay = await call(alice, 'PATCH', `/tasks/${task.id}`, { all_day: true });
    expect(allDay.body).toMatchObject({ date: '2027-01-09', start_time: null });

    expect((await call(bob, 'DELETE', `/tasks/${task.id}`)).status).toBe(404);
    expect((await call(alice, 'DELETE', `/tasks/${task.id}`)).status).toBe(200);
    expect(await row(task.id)).toBeUndefined();
  });

  it('rejects bad input with a reason', async () => {
    const res = await call(alice, 'POST', '/tasks', { title: '', start_time: '25:00' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/title|HH:MM/);
  });

  it('searches by title', async () => {
    await call(alice, 'POST', '/tasks', { title: 'Renew passport', date: todayIn(TZ) });
    const res = await call(alice, 'GET', '/tasks?q=passport');
    expect(res.body.tasks.map((t: Json) => t.title)).toEqual(['Renew passport']);
  });
});

describe('repeating tasks', () => {
  let seriesDayId: string;
  let seriesId: string;

  it('creates a series whose days show from the rule', async () => {
    const { body } = await call(alice, 'POST', '/tasks', {
      title: 'Gym',
      date: '2027-02-01', // a Monday
      start_time: '07:00',
      duration_min: 60,
      repeat: { freq: 'weekly', weekdays: ['mon', 'wed'] },
    });
    expect(body.repeat).toMatchObject({ freq: 'weekly', weekdays: ['mon', 'wed'] });
    expect(body.repeat.description).toBe('Weekly on Mon, Wed');
    const week = await call(alice, 'GET', '/days?from=2027-02-01&to=2027-02-07');
    const gym = week.body.days.map((d: Json) =>
      d.scheduled.filter((t: Json) => t.title === 'Gym').map((t: Json) => t.start_time),
    );
    expect(gym).toEqual([['07:00'], [], ['07:00'], [], [], [], []]);
    seriesDayId = week.body.days[2].scheduled.find((t: Json) => t.title === 'Gym').id;
    seriesId = (await db.select().from(tasks).where(eq(tasks.title, 'Gym')))[0]!.id;
    expect(seriesDayId).toBe(occurrenceId(seriesId, '2027-02-03'));
  });

  it('changes one day: saved as its own row with the apps’ id', async () => {
    const res = await call(alice, 'PATCH', `/tasks/${seriesDayId}?scope=this_day`, {
      start_time: '08:00',
    });
    expect(res.body).toMatchObject({ id: seriesDayId, start_time: '08:00', end_time: '09:00' });
    expect(await row(seriesDayId)).toMatchObject({
      series_id: seriesId,
      occurrence_date: '2027-02-03',
    });
    const day = await call(alice, 'GET', '/days/2027-02-03');
    expect(day.body.scheduled.filter((t: Json) => t.title === 'Gym')).toHaveLength(1);
  });

  it('changes all days: series and saved open days, one-day-only fields refused', async () => {
    expect(
      (await call(alice, 'PATCH', `/tasks/${seriesDayId}?scope=all_days`, { done: true })).status,
    ).toBe(400);
    const res = await call(alice, 'PATCH', `/tasks/${seriesDayId}?scope=all_days`, {
      title: 'Gym session',
      start_time: '06:30',
    });
    expect(res.status).toBe(200);
    const week = await call(alice, 'GET', '/days?from=2027-02-08&to=2027-02-10');
    expect(
      week.body.days[0].scheduled.find((t: Json) => t.title === 'Gym session').start_time,
    ).toBe('06:30');
    expect((await row(seriesDayId))!.title).toBe('Gym session');
  });

  it('deletes one day (kept as cancelled), then all days', async () => {
    const monday = occurrenceId(seriesId, '2027-02-08');
    expect((await call(alice, 'DELETE', `/tasks/${monday}`)).status).toBe(200);
    expect((await row(monday))!.status).toBe('cancelled');
    const day = await call(alice, 'GET', '/days/2027-02-08');
    expect(day.body.scheduled.filter((t: Json) => t.title.startsWith('Gym'))).toEqual([]);

    expect((await call(alice, 'DELETE', `/tasks/${seriesDayId}?scope=all_days`)).status).toBe(200);
    expect(await row(seriesId)).toBeUndefined();
    expect(await row(seriesDayId)).toBeUndefined();
  });

  it('makes a plain task repeat, and stops it again keeping that day', async () => {
    const { body: task } = await call(alice, 'POST', '/tasks', {
      title: 'Water plants',
      date: '2027-03-01',
    });
    const repeating = await call(alice, 'PATCH', `/tasks/${task.id}`, {
      repeat: { freq: 'daily' },
    });
    expect(repeating.body.repeat.freq).toBe('daily');
    const days = await call(alice, 'GET', '/days?from=2027-03-01&to=2027-03-03');
    expect(
      days.body.days.map(
        (d: Json) => d.all_day.filter((t: Json) => t.title === 'Water plants').length,
      ),
    ).toEqual([1, 1, 1]);

    const stopped = await call(alice, 'PATCH', `/tasks/${task.id}`, { repeat: null });
    expect(stopped.body.repeat).toBeNull();
    const after = await call(alice, 'GET', '/days?from=2027-03-01&to=2027-03-03');
    expect(
      after.body.days.map(
        (d: Json) => d.all_day.filter((t: Json) => t.title === 'Water plants').length,
      ),
    ).toEqual([1, 0, 0]);
  });
});

describe('lists and items', () => {
  it('adds items to a list; a task with items becomes a list', async () => {
    const { body: list } = await call(alice, 'POST', '/tasks', {
      title: 'Groceries',
      type: 'list',
    });
    await call(alice, 'POST', '/tasks', { title: 'Eggs', list_id: list.id });
    await call(alice, 'POST', '/tasks', { title: 'Bread', list_id: list.id });
    const full = await call(alice, 'GET', `/tasks/${list.id}`);
    expect(full.body.items.map((i: Json) => i.title)).toEqual(['Eggs', 'Bread']);
    expect((await call(alice, 'GET', '/lists')).body.lists.map((l: Json) => l.title)).toContain(
      'Groceries',
    );

    const { body: task } = await call(alice, 'POST', '/tasks', { title: 'Pack' });
    await call(alice, 'POST', '/tasks', { title: 'Charger', list_id: task.id });
    expect((await call(alice, 'GET', `/tasks/${task.id}`)).body.type).toBe('list');

    expect((await call(bob, 'POST', '/tasks', { title: 'Sneaky', list_id: list.id })).status).toBe(
      404,
    );
    expect(
      (await call(alice, 'POST', '/tasks', { title: 'x', list_id: list.id, date: '2027-01-01' }))
        .status,
    ).toBe(400);
  });
});

describe('device tokens', () => {
  it('are made by the app, work as a sign-in, and can be revoked', async () => {
    const made = await call(alice, 'POST', '/tokens', { name: 'Siri on iPhone' });
    expect(made.status).toBe(201);
    const device = { token: made.body.token as string };
    expect(device.token).toMatch(/^plt_/);

    expect((await call(device, 'GET', '/me')).body.user_id).toBe(alice.id);
    // A token can't make more tokens or revoke them.
    expect((await call(device, 'POST', '/tokens', { name: 'x' })).status).toBe(403);

    const list = await call(alice, 'GET', '/tokens');
    expect(list.body.tokens.map((t: Json) => t.name)).toContain('Siri on iPhone');
    expect(JSON.stringify(list.body)).not.toContain(device.token);

    expect((await call(bob, 'DELETE', `/tokens/${made.body.id}`)).status).toBe(404);
    expect((await call(alice, 'DELETE', `/tokens/${made.body.id}`)).status).toBe(200);
    expect((await call(device, 'GET', '/me')).status).toBe(401);
  });
});
