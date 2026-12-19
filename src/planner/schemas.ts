// Inputs of the /v1 API. The MCP tools reuse these exact schemas (each tool is one endpoint), so
// the descriptions here are what assistants read: keep them plain and specific.

import { z } from 'zod';

import { MAX_PRIORITY } from '../db/schema';
import { parseClock } from './zoned';

export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

const dateKey = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), 'Not a real date');

const clock = z
  .string()
  .refine((s) => parseClock(s) !== null, 'Use 24-hour HH:MM, e.g. 09:30 or 15:00');

export const scopeSchema = z
  .enum(['this_day', 'all_days'])
  .default('this_day')
  .describe(
    'Repeating tasks only: change just this day, or every day of the series. Ignored otherwise.',
  );

export const repeatSchema = z
  .object({
    freq: z.enum(['daily', 'weekly', 'monthly']),
    interval: z
      .number()
      .int()
      .min(1)
      .max(99)
      .default(1)
      .describe('Every N days/weeks/months (1 = every one).'),
    weekdays: z
      .array(z.enum(WEEKDAYS))
      .default([])
      .describe('Weekly only: which weekdays. Empty = the weekday of its first day.'),
    month_days: z
      .array(z.number().int().min(1).max(31))
      .default([])
      .describe(
        'Monthly only: days of the month (months without that day skip it). Empty = its first day’s date.',
      ),
    until: dateKey
      .nullable()
      .default(null)
      .describe('Last day it can fall on, or null for forever.'),
  })
  .describe('How the task repeats.');

const title = z.string().trim().min(1).max(500);
const priority = z
  .number()
  .int()
  .min(0)
  .max(MAX_PRIORITY)
  .describe('0 = none, 1 = !, 2 = !!, 3 = !!! (highest).');

export const createTaskSchema = z.object({
  title,
  notes: z.string().max(20_000).nullable().optional(),
  date: dateKey
    .nullable()
    .optional()
    .describe('Local day (YYYY-MM-DD). Omitted: today. null: no date (shows on today until done).'),
  start_time: clock.optional().describe('Local start time (HH:MM, 24-hour). Omitted: all day.'),
  end_time: clock
    .optional()
    .describe('Local end time (HH:MM). Earlier than start_time means it ends the next day.'),
  duration_min: z
    .number()
    .int()
    .min(15)
    .max(1425)
    .optional()
    .describe('Length in minutes when there is no end_time (default 30).'),
  priority: priority.optional(),
  type: z.enum(['task', 'list']).default('task').describe('A list holds items (see list_id).'),
  list_id: z
    .string()
    .uuid()
    .optional()
    .describe(
      'Add this as an item of that list or task (a task with items becomes a list). Items have no date or time.',
    ),
  repeat: repeatSchema.optional(),
});

export const updateTaskSchema = z.object({
  title: title.optional(),
  notes: z.string().max(20_000).nullable().optional(),
  priority: priority.optional(),
  done: z.boolean().optional().describe('Check off (true) or reopen (false). One day at a time.'),
  date: dateKey
    .nullable()
    .optional()
    .describe('Move to this local day, keeping its time. null: no date. One day at a time.'),
  start_time: clock
    .optional()
    .describe('New local start time; keeps the length unless end_time is given.'),
  end_time: clock.optional().describe('New local end time (earlier than the start = next day).'),
  all_day: z.literal(true).optional().describe('Remove the time: it becomes an all-day task.'),
  repeat: repeatSchema
    .nullable()
    .optional()
    .describe('Make it repeat, change how, or null to stop repeating (keeps this day).'),
});

export const daysQuerySchema = z.object({
  from: dateKey.describe('First local day (YYYY-MM-DD).'),
  to: dateKey.optional().describe('Last local day, inclusive (at most 31 days after from).'),
});

export const searchQuerySchema = z.object({
  q: z.string().trim().max(200).default('').describe('Words in the title (case-insensitive).'),
  from: dateKey.optional().describe('Search days from (default: 7 days ago).'),
  to: dateKey.optional().describe('Search days until (default: 60 days ahead).'),
  include_done: z.coerce.boolean().default(false),
});

export const profileSchema = z.object({
  time_zone: z.string().min(1).max(64).describe('IANA time zone, e.g. America/Denver.'),
});

export const newTokenSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe('Shown in Connected apps, e.g. "Siri on iPhone".'),
});

export type CreateTaskInput = z.infer<typeof createTaskSchema>;
export type UpdateTaskInput = z.infer<typeof updateTaskSchema>;
export type RepeatInput = z.infer<typeof repeatSchema>;
export type Scope = z.infer<typeof scopeSchema>;
