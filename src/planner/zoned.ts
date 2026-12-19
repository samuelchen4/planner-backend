// Local dates and times in a user's time zone, the way the apps see them. The apps store
// timestamps with their device's offset and show them in local time; the API speaks the same
// local 'YYYY-MM-DD' / minutes-of-day, converted with the user's IANA zone (Intl, no library).

export const MINUTES_PER_DAY = 24 * 60;

const pad = (n: number) => String(n).padStart(2, '0');

/** Whether `tz` is a time zone this runtime knows ('America/Denver', 'UTC', …). */
export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function partsIn(tz: string, ms: number) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year!, mo: +p.month!, d: +p.day!, h: +p.hour!, mi: +p.minute!, s: +p.second! };
}

/** Minutes the zone is ahead of UTC at instant `ms` (-420 for Denver in winter). */
function offsetAt(tz: string, ms: number): number {
  const p = partsIn(tz, ms);
  const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60_000);
}

/** A local date and time of day in `tz`. */
export interface Local {
  /** 'YYYY-MM-DD'. */
  date: string;
  /** Minutes since local midnight, 0–1439. */
  minutes: number;
}

/** Where an instant falls in `tz`. */
export function toLocal(iso: string | number | Date, tz: string): Local {
  const ms = new Date(iso).getTime();
  const p = partsIn(tz, ms);
  return { date: `${p.y}-${pad(p.mo)}-${pad(p.d)}`, minutes: p.h * 60 + p.mi };
}

/** Today's date in `tz`. */
export const todayIn = (tz: string, now = Date.now()) => toLocal(now, tz).date;

/**
 * The instant of local `date` + `minutes` in `tz`, as ISO with the zone's offset
 * ('2026-12-19T15:00:00-07:00', like the apps write). Minutes past 1440 run into the next day(s).
 * A time skipped by a DST jump lands just after it; a repeated one takes the first.
 */
export function fromLocal(date: string, minutes: number, tz: string): string {
  const wall =
    Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10)) + minutes * 60_000;
  // Two passes settle the offset around DST changes.
  let offset = offsetAt(tz, wall);
  offset = offsetAt(tz, wall - offset * 60_000);
  const ms = wall - offset * 60_000;
  const real = offsetAt(tz, ms);
  return isoWithOffset(ms, real);
}

/** An instant as ISO with `tz`'s offset at that moment. */
export const isoIn = (ms: number, tz: string) => isoWithOffset(ms, offsetAt(tz, ms));

function isoWithOffset(ms: number, offset: number): string {
  const local = new Date(ms + offset * 60_000);
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return (
    `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}` +
    `T${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:00` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/** '15:05' ↔ 905. */
export const formatClock = (minutes: number) => {
  const m = ((minutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
};
export function parseClock(text: string): number | null {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text.trim());
  return m ? +m[1]! * 60 + +m[2]! : null;
}
