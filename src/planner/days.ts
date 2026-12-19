// What's on a day: the same tasks the apps' day view shows, plus the user's calendar events.

import { and, eq, ne } from 'drizzle-orm';

import { asUser } from '../db/as-user';
import { calendars, externalEvents, type ExternalEvent, type Task } from '../db/schema';
import { addDaysToKey } from './recurrence';
import { DEFAULT_DURATION_MIN, expand, loadTasks, type Ctx } from './store';
import { eventView, taskView, type EventView, type TaskView } from './views';
import { fromLocal, todayIn } from './zoned';

export interface DayView {
  date: string;
  time_zone: string;
  /** Tasks with a time, by start (a task past midnight shows on both days). */
  scheduled: TaskView[];
  /** All-day tasks, in the order the user arranged them. */
  all_day: TaskView[];
  /** Calendar events (read-only). */
  events: EventView[];
}

export const MAX_RANGE_DAYS = 31;

/** Shown on a day view at all: not deleted, not a list's item, not a habit. */
const onDayView = (t: Task) => t.status !== 'cancelled' && !t.list_id && t.type !== 'habit';

const endMs = (t: Task) =>
  t.end_at
    ? new Date(t.end_at).getTime()
    : new Date(t.start_at!).getTime() + DEFAULT_DURATION_MIN * 60_000;

/** Every day from `from` to `to`, inclusive. */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to && out.length <= MAX_RANGE_DAYS; d = addDaysToKey(d, 1)) out.push(d);
  return out;
}

async function loadEvents(ctx: Ctx): Promise<ExternalEvent[]> {
  const rows = await asUser(ctx.userId, (tx) =>
    tx
      .select({ event: externalEvents })
      .from(externalEvents)
      .innerJoin(calendars, eq(calendars.id, externalEvents.calendar_id))
      .where(and(eq(calendars.is_selected, true), ne(externalEvents.status, 'cancelled'))),
  );
  return rows.map((r) => r.event);
}

/** Days from `from` to `to` (inclusive, at most MAX_RANGE_DAYS + 1). */
export async function getDays(ctx: Ctx, from: string, to: string): Promise<DayView[]> {
  const [rows, events] = await Promise.all([loadTasks(ctx), loadEvents(ctx)]);
  // A day before, so a task from the evening before that runs past midnight is included.
  const shown = expand(rows, addDaysToKey(from, -1), to, ctx.tz).filter(onDayView);
  const today = todayIn(ctx.tz);

  return daysBetween(from, to).map((date) => {
    const dayStart = new Date(fromLocal(date, 0, ctx.tz)).getTime();
    const dayEnd = new Date(fromLocal(addDaysToKey(date, 1), 0, ctx.tz)).getTime();
    const overlaps = (start: number, end: number) =>
      start < dayEnd && (end > dayStart || start >= dayStart);

    const scheduled = shown
      .filter((t) => t.start_at && overlaps(new Date(t.start_at).getTime(), endMs(t)))
      .sort((a, b) => a.start_at!.localeCompare(b.start_at!));
    // Undated tasks show on today, like in the apps (lists need a date to show).
    const allDay = shown.filter(
      (t) =>
        !t.start_at &&
        (t.all_day_date === date || (!t.all_day_date && date === today && t.type !== 'list')),
    );
    const dayEvents = events
      .filter((e) =>
        e.start_at
          ? overlaps(new Date(e.start_at).getTime(), new Date(e.end_at ?? e.start_at).getTime())
          : !!e.all_day_start && e.all_day_start <= date && date < (e.all_day_end ?? date),
      )
      .sort((a, b) => (a.start_at ?? '').localeCompare(b.start_at ?? ''));

    return {
      date,
      time_zone: ctx.tz,
      scheduled: scheduled.map((t) => taskView(t, rows, ctx.tz)),
      all_day: allDay.map((t) => taskView(t, rows, ctx.tz)),
      events: dayEvents.map((e) => eventView(e, ctx.tz)),
    };
  });
}
