// What the API returns: tasks and events in the user's local terms (day, HH:MM), with the raw
// instants alongside. Assistants read these, so field names say what they mean.

import type { ExternalEvent, Task } from '../db/schema';
import { describeRecurrence, parseRRule, type Recurrence } from './recurrence';
import { WEEKDAYS } from './schemas';
import { DEFAULT_DURATION_MIN, dayOf, seriesOf } from './store';
import { formatClock, toLocal } from './zoned';

export interface RepeatView {
  freq: Recurrence['freq'];
  interval: number;
  weekdays: (typeof WEEKDAYS)[number][];
  month_days: number[];
  until: string | null;
  /** 'Every 2 weeks on Mon, Thu'. */
  description: string;
}

export interface TaskView {
  /** Use this id to change the task. A repeating task's days each have their own id. */
  id: string;
  type: 'task' | 'list';
  title: string;
  notes: string | null;
  /** 0 = none, 1–3 = !, !!, !!!. */
  priority: number;
  done: boolean;
  /** Local day (YYYY-MM-DD), or null for no date. */
  date: string | null;
  /** Local HH:MM, or null for all day. */
  start_time: string | null;
  end_time: string | null;
  /** The end time is on the next day (e.g. 22:00–01:00). */
  ends_next_day: boolean;
  start_at: string | null;
  end_at: string | null;
  /** How it repeats (null: it doesn't). Changes to it ask for scope this_day / all_days. */
  repeat: RepeatView | null;
  /** The list or task this is an item of. */
  list_id: string | null;
  /** How many items it has (lists, and tasks with subtasks). */
  item_count: number;
  /** The items, in order (when fetching one task). */
  items?: TaskView[];
}

export interface EventView {
  id: string;
  title: string;
  /** 'google' | 'microsoft': read-only here, mirrored from the user's calendar. */
  provider: string;
  all_day: boolean;
  /** Timed events: local start/end on this day's terms (HH:MM; may begin on an earlier day). */
  start_time: string | null;
  end_time: string | null;
  start_at: string | null;
  end_at: string | null;
  location: string | null;
}

export function repeatView(rrule: string | null, start: string | null): RepeatView | null {
  const rule = parseRRule(rrule);
  if (!rule || !start) return null;
  return {
    freq: rule.freq,
    interval: rule.interval,
    weekdays: rule.weekdays.map((d) => WEEKDAYS[d]!),
    month_days: rule.monthDays,
    until: rule.until,
    description: describeRecurrence(rule, start),
  };
}

export function taskView(task: Task, rows: Task[], tz: string, withItems = false): TaskView {
  const series = seriesOf(rows, task);
  const start = task.start_at ? toLocal(task.start_at, tz) : null;
  const endIso =
    task.start_at && !task.end_at
      ? new Date(new Date(task.start_at).getTime() + DEFAULT_DURATION_MIN * 60_000).toISOString()
      : task.end_at;
  const end = start && endIso ? toLocal(endIso, tz) : null;
  const items = rows.filter((t) => t.list_id === task.id && t.status !== 'cancelled');
  return {
    id: task.id,
    type: task.type === 'list' ? 'list' : 'task',
    title: task.title,
    notes: task.notes,
    priority: task.priority,
    done: task.status === 'done',
    date: dayOf(task, tz),
    start_time: start && formatClock(start.minutes),
    end_time: end && formatClock(end.minutes),
    ends_next_day: !!(start && end && end.date > start.date),
    start_at: task.start_at,
    end_at: task.end_at,
    repeat: series ? repeatView(series.rrule, dayOf(series, tz)) : null,
    list_id: task.list_id,
    item_count: items.length,
    ...(withItems && { items: items.map((i) => taskView(i, rows, tz)) }),
  };
}

export function eventView(event: ExternalEvent, tz: string): EventView {
  const allDay = !event.start_at;
  return {
    id: event.id,
    title: event.title,
    provider: event.provider,
    all_day: allDay,
    start_time: event.start_at ? formatClock(toLocal(event.start_at, tz).minutes) : null,
    end_time: event.end_at ? formatClock(toLocal(event.end_at, tz).minutes) : null,
    start_at: event.start_at,
    end_at: event.end_at,
    location: event.location,
  };
}
