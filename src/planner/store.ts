// Reading and writing a user's tasks the way the apps do: recurring days worked out from the rule
// (virtual until changed), writes through applyBatch (same validation, RLS and calendar jobs as an
// app upload, so PowerSync carries the change to every device).

import { HTTPException } from 'hono/http-exception';

import { asUser } from '../db/as-user';
import { tasks, type Task } from '../db/schema';
import { applyBatch, type Change } from '../routes/sync';
import {
  addDaysToKey as addDays,
  occurrenceId,
  occurrencesBetween,
  parseRRule,
} from './recurrence';
import { fromLocal, isoIn, toLocal, todayIn } from './zoned';

/** Who is asking, and the time zone their dates and times are in. */
export interface Ctx {
  userId: string;
  tz: string;
}

/** Recurring days resolvable by id this far back and ahead of today (the apps show ~2 years). */
const RESOLVE_BACK_DAYS = 400;
const RESOLVE_AHEAD_DAYS = 800;

export const DEFAULT_DURATION_MIN = 30;

/** All of the user's task rows (a person's planner is small; this is what the apps sync too). */
export async function loadTasks(ctx: Ctx): Promise<Task[]> {
  return asUser(ctx.userId, (tx) => tx.select().from(tasks).orderBy(tasks.position));
}

/** The day a task is on, in the user's zone (null: no date). */
export function dayOf(task: Pick<Task, 'start_at' | 'all_day_date'>, tz: string): string | null {
  return task.start_at ? toLocal(task.start_at, tz).date : task.all_day_date;
}

/** One day of a series, as it shows before it's changed (a row the apps would write as is). */
export function virtualDay(series: Task, day: string, tz: string): Task {
  const base: Task = {
    ...series,
    id: occurrenceId(series.id, day),
    rrule: null,
    series_id: series.id,
    occurrence_date: day,
    status: 'open',
    completed_at: null,
  };
  if (!series.start_at) return { ...base, all_day_date: day };
  const start = fromLocal(day, toLocal(series.start_at, tz).minutes, tz);
  const durationMs = series.end_at
    ? new Date(series.end_at).getTime() - new Date(series.start_at).getTime()
    : null;
  // Same length as the series (in real time, like the apps).
  const end = durationMs === null ? null : isoIn(new Date(start).getTime() + durationMs, tz);
  return { ...base, all_day_date: null, start_at: start, end_at: end };
}

/**
 * The tasks with each series swapped for its days between `from` and `to` (stored days as they
 * are, the rest virtual). Series rows themselves never show.
 */
export function expand(rows: Task[], from: string, to: string, tz: string): Task[] {
  const stored = new Set(
    rows.filter((t) => t.series_id).map((t) => `${t.series_id}:${t.occurrence_date}`),
  );
  const out: Task[] = [];
  for (const task of rows) {
    if (!task.rrule) {
      out.push(task);
      continue;
    }
    const rule = parseRRule(task.rrule);
    const start = dayOf(task, tz);
    if (!rule || !start) continue;
    for (const day of occurrencesBetween(rule, start, from, to)) {
      if (!stored.has(`${task.id}:${day}`)) out.push(virtualDay(task, day, tz));
    }
  }
  return out;
}

/** A task by id: a stored row, or a recurring day that hasn't been changed yet. */
export function findTask(rows: Task[], id: string, tz: string): Task | null {
  const row = rows.find((t) => t.id === id);
  if (row) return row;
  const today = todayIn(tz);
  const from = addDays(today, -RESOLVE_BACK_DAYS);
  const to = addDays(today, RESOLVE_AHEAD_DAYS);
  for (const series of rows) {
    const rule = series.rrule && parseRRule(series.rrule);
    const start = rule && dayOf(series, tz);
    if (!rule || !start) continue;
    for (const day of occurrencesBetween(rule, start, from, to)) {
      if (occurrenceId(series.id, day) === id) return virtualDay(series, day, tz);
    }
  }
  return null;
}

export function getOrThrow(rows: Task[], id: string, tz: string): Task {
  const task = findTask(rows, id, tz);
  if (!task || task.status === 'cancelled')
    throw new HTTPException(404, { message: 'No such task' });
  return task;
}

/** The series a task belongs to (or itself, when it is the series row). */
export function seriesOf(rows: Task[], task: Task): Task | null {
  if (task.rrule) return task;
  return task.series_id ? (rows.find((t) => t.id === task.series_id) ?? null) : null;
}

export const isStored = (rows: Task[], id: string) => rows.some((t) => t.id === id);

const now = () => new Date().toISOString();

/** Builds one atomic set of changes. */
export class Batch {
  readonly changes: Change[] = [];

  constructor(private readonly ctx: Ctx) {}

  put(row: Task) {
    // user_id is checked against the caller by applyBatch.
    const { id, ...data } = row;
    this.changes.push({ op: 'PUT', type: 'tasks', id, data: { ...data, updated_at: now() } });
  }

  patch(id: string, data: Partial<Task>) {
    if (!Object.keys(data).length) return;
    this.changes.push({ op: 'PATCH', type: 'tasks', id, data: { ...data, updated_at: now() } });
  }

  delete(id: string) {
    this.changes.push({ op: 'DELETE', type: 'tasks', id });
  }

  /** Applies every change or none (a rejected change is a 400 with the reason). */
  async commit() {
    if (!this.changes.length) return;
    const rejected = await applyBatch(this.ctx.userId, this.changes, { atomic: true });
    if (rejected.length) {
      throw new HTTPException(400, { message: rejected.map((r) => r.reason).join('; ') });
    }
  }
}

/** A new row with the apps' defaults. */
export function blankTask(ctx: Ctx, fields: Partial<Task>): Task {
  const stamp = now();
  return {
    id: crypto.randomUUID(),
    user_id: ctx.userId,
    type: 'task',
    title: '',
    notes: null,
    start_at: null,
    end_at: null,
    time_zone: null,
    all_day_date: null,
    rrule: null,
    series_id: null,
    occurrence_date: null,
    status: 'open',
    completed_at: null,
    priority: 0,
    list_id: null,
    color: null,
    icon: null,
    position: 0,
    show_in_calendar: false,
    created_at: stamp,
    updated_at: stamp,
    ...fields,
  };
}

/** After every other task (new tasks go last, like in the apps). */
export const lastPosition = (rows: Task[]) =>
  rows.length ? Math.max(...rows.map((t) => t.position)) + 1 : 0;
