import {
  offsetAt,
  wallClock,
  zonedMoment,
} from '../../core/time/zoned-time.js';

/** A span of one day's clock, `HH:MM`; `end` may be `24:00`. */
export interface DayHours {
  start: string;
  end: string;
}

/** The hours the calendar works on a weekday (0 Sunday … 6 Saturday). */
export interface WeekdayHours extends DayHours {
  weekday: number;
}

/** A date that differs from the week: closed (a holiday), or other `hours`. */
export interface CalendarException {
  /** YYYY-MM-DD in the calendar's zone. */
  date: string;
  name: string;
  hours?: DayHours[];
}

/** What deadline math needs of a calendar. */
export interface CalendarDefinition {
  timezone: string;
  hours: WeekdayHours[];
  exceptions: CalendarException[];
}

/** Longest wait for working time, in days: a calendar with none fails instead of looping. */
export const MAX_SEARCH_DAYS = 3660;
/** Most minutes one deadline may add. */
export const MAX_DEADLINE_MINUTES = 100_000;

const DAY = 86_400_000;
const MINUTE = 60_000;

/** `HH:MM` as minutes since midnight; NaN when it is not a time (`24:00` is the day's end). */
export function minuteOf(clock: string) {
  const match = /^(\d{2}):(\d{2})$/.exec(clock);
  if (!match) return NaN;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  return Number(match[2]) < 60 && minutes <= 1440 ? minutes : NaN;
}

/** Why the spans are not usable (a bad time, an end before its start, an overlap), or null. */
export function spansProblem(spans: readonly DayHours[]) {
  const parsed = spans.map((span) => [
    minuteOf(span.start),
    minuteOf(span.end),
  ]);
  if (parsed.some(([start, end]) => Number.isNaN(start! + end!))) {
    return 'Times are HH:MM, from 00:00 to 24:00.';
  }
  if (parsed.some(([start, end]) => start! >= end!)) {
    return 'A span ends after it starts.';
  }
  const sorted = parsed.sort((a, b) => a[0]! - b[0]!);
  return sorted.some((span, i) => i > 0 && span[0]! < sorted[i - 1]![1]!)
    ? 'Spans of one day must not overlap.'
    : null;
}

const nextDate = (date: string) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + DAY).toISOString().slice(0, 10);

/** Spans as minutes since midnight, the earliest first. */
const minutesOf = (spans: readonly DayHours[]) =>
  spans
    .map((span) => [minuteOf(span.start), minuteOf(span.end)] as const)
    .sort((a, b) => a[0] - b[0]);

/** A calendar that no span of can ever work: nothing to wait for. */
export class NoWorkingTimeError extends Error {
  constructor() {
    super('The calendar has no working time in the next ten years.');
  }
}

/**
 * The moment `minutes` of working time have passed since `from`: the
 * calendar's hours on the wall clock of its zone, less its exceptions
 * (closed days, special hours). Working time counts as elapsed time, so
 * a span that a daylight-saving change cuts or stretches is shorter or
 * longer on the clock but counts what really passed. `minutes: 0` gives
 * the first working moment at or after `from` (`from` itself while it is
 * working time). Starting outside working time waits for the next span.
 */
export function addWorkingMinutes(
  definition: CalendarDefinition,
  from: Date,
  minutes: number,
): Date {
  const exceptions = new Map(definition.exceptions.map((e) => [e.date, e]));
  const { timezone } = definition;
  // Reading a zone is the slow part (Intl): once per UTC midnight, not per span.
  const offsets = new Map<number, number>();
  const offsetOn = (time: number) => {
    let offset = offsets.get(time);
    if (offset === undefined) {
      offsets.set(time, (offset = offsetAt(time, timezone)));
    }
    return offset;
  };
  /** `zonedMoment()` of the date's minutes, by subtraction where no offset changes around it. */
  const clockOf = (date: string) => {
    const midnight = Date.parse(`${date}T00:00:00Z`);
    const offset = offsetOn(midnight - DAY);
    const steady = [midnight, midnight + DAY, midnight + 2 * DAY].every(
      (time) => offsetOn(time) === offset,
    );
    return (minute: number) =>
      steady
        ? midnight + minute * MINUTE - offset
        : zonedMoment(date, minute, timezone);
  };
  // Read once: a search walks up to ten years of days.
  const week = [0, 1, 2, 3, 4, 5, 6].map((weekday) =>
    minutesOf(definition.hours.filter((span) => span.weekday === weekday)),
  );
  let remaining = minutes;
  let date = wallClock(from.getTime(), timezone).date;
  for (let days = 0; days <= MAX_SEARCH_DAYS; days++, date = nextDate(date)) {
    // The date's own hours: its exception's, else its weekday's.
    const exception = exceptions.get(date);
    const spans = exception
      ? minutesOf(exception.hours ?? [])
      : week[new Date(`${date}T00:00:00Z`).getUTCDay()]!;
    if (spans.length === 0) continue;
    const momentOf = clockOf(date);
    for (const [start, end] of spans) {
      const spanEnd = momentOf(end);
      const cursor = Math.max(momentOf(start), from.getTime());
      if (cursor >= spanEnd) continue;
      const available = (spanEnd - cursor) / MINUTE;
      if (remaining <= available) {
        return new Date(cursor + remaining * MINUTE);
      }
      remaining -= available;
    }
  }
  throw new NoWorkingTimeError();
}
