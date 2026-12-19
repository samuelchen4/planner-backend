import { describe, expect, it } from 'vitest';

import type { Task } from '../db/schema';
import { formatRRule, occurrenceId } from './recurrence';
import { expand, findTask, virtualDay } from './store';
import { fromLocal, toLocal, todayIn } from './zoned';

const DENVER = 'America/Denver';

describe('zoned', () => {
  it('turns local times into instants with the zone’s offset', () => {
    expect(fromLocal('2026-12-19', 15 * 60, DENVER)).toBe('2026-12-19T15:00:00-07:00');
    expect(fromLocal('2026-07-04', 9 * 60, DENVER)).toBe('2026-07-04T09:00:00-06:00');
    expect(fromLocal('2026-12-19', 0, 'UTC')).toBe('2026-12-19T00:00:00+00:00');
  });

  it('runs minutes past midnight into the next day', () => {
    expect(fromLocal('2026-12-19', 25 * 60, DENVER)).toBe('2026-12-20T01:00:00-07:00');
  });

  it('reads instants back as local day and minutes', () => {
    expect(toLocal('2026-12-20T05:30:00Z', DENVER)).toEqual({
      date: '2026-12-19',
      minutes: 22 * 60 + 30,
    });
    expect(toLocal('2026-12-19T15:00:00-07:00', 'Asia/Tokyo')).toEqual({
      date: '2026-12-20',
      minutes: 7 * 60,
    });
  });

  it('keeps the wall time across a DST change', () => {
    // US DST starts 2026-03-08: 9 AM the day before and the day after are both 9 AM local.
    expect(fromLocal('2026-03-07', 9 * 60, DENVER)).toBe('2026-03-07T09:00:00-07:00');
    expect(fromLocal('2026-03-09', 9 * 60, DENVER)).toBe('2026-03-09T09:00:00-06:00');
  });

  it('knows today in a zone', () => {
    const late = Date.parse('2026-12-20T05:00:00Z');
    expect(todayIn(DENVER, late)).toBe('2026-12-19');
    expect(todayIn('UTC', late)).toBe('2026-12-20');
  });
});

describe('recurring ids', () => {
  it('match the apps byte for byte', () => {
    expect(occurrenceId('6f1c2a50-0000-4000-8000-000000000001', '2026-11-27')).toBe(
      '2972471a-b802-81f3-b5a5-61b087ce1b29',
    );
  });
});

const series = (fields: Partial<Task>): Task => ({
  id: '6f1c2a50-0000-4000-8000-000000000001',
  user_id: '00000000-0000-4000-8000-0000000000aa',
  type: 'task',
  title: 'Standup',
  notes: null,
  start_at: null,
  end_at: null,
  time_zone: null,
  all_day_date: null,
  rrule: formatRRule({ freq: 'weekly', interval: 1, weekdays: [1, 3], monthDays: [], until: null }),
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
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  ...fields,
});

describe('recurring days', () => {
  const timed = series({
    start_at: '2026-12-14T09:00:00-07:00',
    end_at: '2026-12-14T09:15:00-07:00',
  });

  it('fall on the rule’s days at the series’ local time', () => {
    const days = expand([timed], '2026-12-14', '2026-12-20', DENVER);
    expect(days.map((d) => [d.occurrence_date, d.start_at, d.end_at])).toEqual([
      ['2026-12-14', '2026-12-14T09:00:00-07:00', '2026-12-14T09:15:00-07:00'],
      ['2026-12-16', '2026-12-16T09:00:00-07:00', '2026-12-16T09:15:00-07:00'],
    ]);
    expect(days[0]!.id).toBe(occurrenceId(timed.id, '2026-12-14'));
    expect(days[0]!.series_id).toBe(timed.id);
  });

  it('skip days saved as their own rows (changed or deleted)', () => {
    const saved = { ...virtualDay(timed, '2026-12-16', DENVER), status: 'cancelled' as const };
    const days = expand([timed, saved], '2026-12-14', '2026-12-20', DENVER);
    expect(days.filter((d) => d.series_id).map((d) => [d.occurrence_date, d.status])).toEqual([
      ['2026-12-14', 'open'],
      ['2026-12-16', 'cancelled'],
    ]);
  });

  it('are found by id', () => {
    const id = occurrenceId(timed.id, '2027-01-04');
    expect(findTask([timed], id, DENVER)?.occurrence_date).toBe('2027-01-04');
    expect(findTask([timed], '00000000-0000-4000-8000-000000000000', DENVER)).toBeNull();
  });

  it('all-day series repeat as all-day days', () => {
    const allDay = series({ all_day_date: '2026-12-14' });
    const [first] = expand([allDay], '2026-12-14', '2026-12-14', DENVER);
    expect(first).toMatchObject({ all_day_date: '2026-12-14', start_at: null });
  });
});
