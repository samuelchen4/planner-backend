// Task operations, with the apps' rules: repeating tasks change one day (saved as its own row the
// first time) or all days; times are local; an end before the start runs into the next day.

import { HTTPException } from 'hono/http-exception';

import type { Task } from '../db/schema';
import { formatRRule, type Recurrence } from './recurrence';
import type { CreateTaskInput, RepeatInput, Scope, UpdateTaskInput } from './schemas';
import { WEEKDAYS } from './schemas';
import {
  Batch,
  blankTask,
  DEFAULT_DURATION_MIN,
  dayOf,
  expand,
  getOrThrow,
  isStored,
  lastPosition,
  loadTasks,
  seriesOf,
  type Ctx,
} from './store';
import { taskView, type TaskView } from './views';
import { fromLocal, MINUTES_PER_DAY, parseClock, toLocal, todayIn } from './zoned';

const MIN_SPAN = 15;
const MAX_SPAN = MINUTES_PER_DAY - MIN_SPAN;

const bad = (message: string) => new HTTPException(400, { message });
const stamp = () => new Date().toISOString();

export function toRecurrence(r: RepeatInput): Recurrence {
  return {
    freq: r.freq,
    interval: r.interval,
    weekdays: [...new Set(r.weekdays.map((d) => WEEKDAYS.indexOf(d)))].sort(),
    monthDays: [...new Set(r.month_days)].sort((a, b) => a - b),
    until: r.until,
  };
}

/** start_at / end_at for a time on `day`: an end at or before the start is the next day. */
function timesOn(day: string, start: number, end: number, tz: string) {
  const span = end > start ? end - start : end + MINUTES_PER_DAY - start;
  const length = Math.min(Math.max(span, MIN_SPAN), MAX_SPAN);
  return {
    start_at: fromLocal(day, start, tz),
    end_at: fromLocal(day, start + length, tz),
    all_day_date: null,
  };
}

/** A task's current local start and length in minutes (null: all day). */
function timesOf(task: Task, tz: string): { start: number; length: number } | null {
  if (!task.start_at) return null;
  const start = toLocal(task.start_at, tz).minutes;
  const length = task.end_at
    ? Math.round((new Date(task.end_at).getTime() - new Date(task.start_at).getTime()) / 60_000)
    : DEFAULT_DURATION_MIN;
  return { start, length: length > 0 ? length : DEFAULT_DURATION_MIN };
}

type TimeChange =
  { kind: 'none' } | { kind: 'allDay' } | { kind: 'set'; start?: number; end?: number };

function timeChange(input: UpdateTaskInput): TimeChange {
  if (input.all_day) {
    if (input.start_time || input.end_time) throw bad('all_day can’t be combined with a time');
    return { kind: 'allDay' };
  }
  if (!input.start_time && !input.end_time) return { kind: 'none' };
  return {
    kind: 'set',
    start: input.start_time ? parseClock(input.start_time)! : undefined,
    end: input.end_time ? parseClock(input.end_time)! : undefined,
  };
}

/** The fields that put `task` on `day` (null: no date) with the time change applied. */
function placement(task: Task, day: string | null, change: TimeChange, tz: string): Partial<Task> {
  const current = timesOf(task, tz);
  if (change.kind === 'allDay' || (!current && change.kind === 'none')) {
    return { start_at: null, end_at: null, all_day_date: day };
  }
  if (!day) {
    if (change.kind === 'set') throw bad('A task without a date can’t have a time; give it a date');
    return { start_at: null, end_at: null, all_day_date: null };
  }
  const start =
    change.kind === 'set' && change.start !== undefined ? change.start : (current?.start ?? 9 * 60);
  const end =
    change.kind === 'set' && change.end !== undefined
      ? change.end
      : start + (current?.length ?? DEFAULT_DURATION_MIN);
  return timesOn(day, start, end, tz);
}

// ─── Read ────────────────────────────────────────────────────────────────────────────────────

export async function getTask(ctx: Ctx, id: string): Promise<TaskView> {
  const rows = await loadTasks(ctx);
  return taskView(getOrThrow(rows, id, ctx.tz), rows, ctx.tz, true);
}

export async function searchTasks(
  ctx: Ctx,
  q: string,
  from: string,
  to: string,
  includeDone: boolean,
): Promise<TaskView[]> {
  const rows = await loadTasks(ctx);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = expand(rows, from, to, ctx.tz).filter((t) => {
    if (t.status === 'cancelled' || t.type === 'habit') return false;
    if (!includeDone && t.status === 'done') return false;
    const day = dayOf(t, ctx.tz);
    // Dated tasks inside the range; undated ones (and list items) always.
    if (day && (day < from || day > to)) return false;
    const title = t.title.toLowerCase();
    return words.every((w) => title.includes(w));
  });
  matches.sort((a, b) => (dayOf(a, ctx.tz) ?? '').localeCompare(dayOf(b, ctx.tz) ?? ''));
  return matches.slice(0, 50).map((t) => taskView(t, rows, ctx.tz));
}

export async function listLists(ctx: Ctx): Promise<TaskView[]> {
  const rows = await loadTasks(ctx);
  return rows
    .filter((t) => t.type === 'list' && t.status !== 'cancelled' && !t.series_id && !t.rrule)
    .map((t) => taskView(t, rows, ctx.tz));
}

// ─── Create ──────────────────────────────────────────────────────────────────────────────────

export async function createTask(ctx: Ctx, input: CreateTaskInput): Promise<TaskView> {
  const rows = await loadTasks(ctx);
  const batch = new Batch(ctx);
  const fields: Partial<Task> = {
    type: input.type,
    title: input.title,
    notes: input.notes ?? null,
    priority: input.priority ?? 0,
    position: lastPosition(rows),
  };

  if (input.list_id) {
    const parent = getOrThrow(rows, input.list_id, ctx.tz);
    if (parent.list_id) throw bad('Items can’t have items of their own');
    if (input.date || input.start_time || input.repeat) {
      throw bad('List items have no date, time or repeat');
    }
    if (!isStored(rows, parent.id)) batch.put(parent);
    // A task that gets items becomes a list, like in the apps.
    if (parent.type !== 'list')
      batch.patch(parent.id, { type: 'list', color: parent.color ?? 'yellow' });
    const item = blankTask(ctx, { ...fields, type: 'task', list_id: parent.id });
    batch.put(item);
    await batch.commit();
    return taskView(item, [...rows, item], ctx.tz);
  }

  if (input.type === 'list') fields.color = 'yellow';
  const day = input.date === undefined ? todayIn(ctx.tz) : input.date;
  if (input.end_time && !input.start_time) throw bad('end_time needs a start_time');
  if (input.start_time) {
    if (!day) throw bad('A task with a time needs a date');
    const start = parseClock(input.start_time)!;
    const end = input.end_time
      ? parseClock(input.end_time)!
      : start + (input.duration_min ?? DEFAULT_DURATION_MIN);
    Object.assign(fields, timesOn(day, start, end, ctx.tz));
  } else {
    fields.all_day_date = day;
  }
  if (input.repeat) {
    if (!day) throw bad('A repeating task needs a first day (date)');
    // A new series: every day shows from the rule, the first one included.
    fields.rrule = formatRRule(toRecurrence(input.repeat));
  }

  const task = blankTask(ctx, fields);
  batch.put(task);
  await batch.commit();
  const after = [...rows, task];
  const shown = task.rrule ? expand([task], day!, day!, ctx.tz)[0] : task;
  return taskView(shown ?? task, after, ctx.tz);
}

// ─── Update ──────────────────────────────────────────────────────────────────────────────────

export async function updateTask(
  ctx: Ctx,
  id: string,
  input: UpdateTaskInput,
  scope: Scope,
): Promise<TaskView> {
  const rows = await loadTasks(ctx);
  const task = getOrThrow(rows, id, ctx.tz);
  const series = seriesOf(rows, task);
  const batch = new Batch(ctx);
  const tz = ctx.tz;

  let result: Task = task;

  // Repeat: start, change or stop (the rest of the input then applies as usual).
  if (input.repeat !== undefined) {
    if (input.repeat === null) {
      if (series) result = stopRepeating(rows, task, series, batch);
    } else {
      const rrule = formatRRule(toRecurrence(input.repeat));
      if (series) batch.patch(series.id, { rrule });
      else result = startRepeating(ctx, rows, task, rrule, batch);
    }
  }

  const change = timeChange(input);
  const details: Partial<Task> = {};
  if (input.title !== undefined) details.title = input.title;
  if (input.notes !== undefined) details.notes = input.notes;
  if (input.priority !== undefined) details.priority = input.priority;

  // All days: the series and its saved days (passing the series' own id means all days too).
  const repeating = input.repeat !== null && !!(series || result.series_id);
  if (repeating && (scope === 'all_days' || task.rrule)) {
    if (input.done !== undefined) throw bad('done applies to one day: use scope this_day');
    if (input.date !== undefined) {
      throw bad('Repeating days can’t all move to one date: change the repeat, or use this_day');
    }
    const theSeries = series ?? rows.find((t) => t.id === result.series_id)!;
    const stored = rows.filter((t) => t.series_id === theSeries.id && t.status !== 'cancelled');
    const targets = [theSeries, ...stored];
    for (const row of targets) {
      const fields: Partial<Task> = { ...details };
      // Times move on open days only (a checked-off day keeps when it happened).
      if (change.kind !== 'none' && (row === theSeries || row.status === 'open')) {
        Object.assign(fields, placement(row, dayOf(row, tz) ?? todayIn(tz), change, tz));
      }
      batch.patch(row.id, fields);
    }
    await batch.commit();
    const fresh = await loadTasks(ctx);
    return taskView(getOrThrow(fresh, id, tz), fresh, tz, true);
  }

  // One task (or one day of a repeating one).
  const fields: Partial<Task> = { ...details };
  if (input.done !== undefined) {
    fields.status = input.done ? 'done' : 'open';
    fields.completed_at = input.done ? stamp() : null;
  }
  if (input.date !== undefined || change.kind !== 'none') {
    if (result.list_id) throw bad('List items have no date or time');
    const day = input.date !== undefined ? input.date : dayOf(result, tz);
    Object.assign(fields, placement(result, day, change, tz));
  }
  if (!isStored(rows, result.id) && result === task) batch.put(task);
  batch.patch(result.id, fields);
  await batch.commit();
  const fresh = await loadTasks(ctx);
  return taskView(getOrThrow(fresh, result.id, tz), fresh, tz, true);
}

/** Makes `task` the first day of a new series (like "Make recurring" in the apps). */
function startRepeating(ctx: Ctx, rows: Task[], task: Task, rrule: string, batch: Batch): Task {
  if (task.list_id) throw bad('List items can’t repeat');
  const day = dayOf(task, ctx.tz) ?? todayIn(ctx.tz);
  const current = task.start_at || task.all_day_date ? task : { ...task, all_day_date: day };
  const series = blankTask(ctx, {
    ...current,
    id: crypto.randomUUID(),
    user_id: ctx.userId,
    rrule,
    series_id: null,
    occurrence_date: null,
    status: 'open',
    completed_at: null,
  });
  batch.put(series);
  batch.patch(task.id, {
    all_day_date: current.all_day_date,
    series_id: series.id,
    occurrence_date: day,
  });
  rows.push(series);
  return { ...current, series_id: series.id, occurrence_date: day };
}

/** Stops repeating: this day stays as a plain task, checked-off days stay, the rest go. */
function stopRepeating(rows: Task[], task: Task, series: Task, batch: Batch): Task {
  if (task.rrule) throw bad('Pass one day’s id to stop repeating (that day is kept)');
  const detach = { series_id: null, occurrence_date: null };
  if (!isStored(rows, task.id)) batch.put({ ...task, ...detach });
  else batch.patch(task.id, detach);
  for (const day of rows.filter((t) => t.series_id === series.id && t.id !== task.id)) {
    if (day.status === 'done') batch.patch(day.id, detach);
    else batch.delete(day.id);
  }
  batch.delete(series.id);
  return { ...task, ...detach };
}

// ─── Delete ──────────────────────────────────────────────────────────────────────────────────

export async function deleteTask(
  ctx: Ctx,
  id: string,
  scope: Scope,
): Promise<{ deleted: string[] }> {
  const rows = await loadTasks(ctx);
  const task = getOrThrow(rows, id, ctx.tz);
  const series = seriesOf(rows, task);
  const batch = new Batch(ctx);

  if (series && (scope === 'all_days' || task.rrule)) {
    const days = rows.filter((t) => t.series_id === series.id);
    for (const day of days) batch.delete(day.id);
    batch.delete(series.id);
    await batch.commit();
    return { deleted: [series.id, ...days.map((d) => d.id)] };
  }
  if (series) {
    // One day: kept as a cancelled row, so the rule doesn't bring it back.
    if (!isStored(rows, task.id)) batch.put(task);
    batch.patch(task.id, { status: 'cancelled', completed_at: null });
    await batch.commit();
    return { deleted: [task.id] };
  }
  const items = rows.filter((t) => t.list_id === task.id);
  for (const item of items) batch.delete(item.id);
  batch.delete(task.id);
  await batch.commit();
  return { deleted: [task.id, ...items.map((i) => i.id)] };
}
