// Weekly hours and date exceptions as the editor holds them, and the checks
// and conversions to and from what the server keeps.
import type { BookingInterval, BookingPage } from '@contracts/wire.generated';
import type { PlainTime } from '@lib/time';
import { DAYS, type Day, type PageInput } from './api';
import { toWireTime, wireMinutes, wireTime } from './format';

export const MAX_INTERVALS = 8;
export const DEFAULT_HOURS: BookingInterval = { start: '09:00', end: '17:00' };

export interface IntervalDraft {
  readonly key: string;
  readonly start: PlainTime | null;
  readonly end: PlainTime | null;
}

export interface ExceptionDraft {
  readonly key: string;
  /** YYYY-MM-DD */
  readonly date: string;
  /** Empty: not available that day. */
  readonly intervals: readonly IntervalDraft[];
}

export interface AvailabilityDraft {
  readonly timeZone: string;
  readonly weekly: Readonly<Record<Day, readonly IntervalDraft[]>>;
  readonly exceptions: readonly ExceptionDraft[];
}

/** What a page's hours are made of. */
export type PageHours = Pick<BookingPage, 'timeZone' | 'weekly' | 'exceptions'>;

let next = 0;
export const newKey = () => `i${++next}`;

export function intervalDraft(interval: BookingInterval): IntervalDraft {
  return { key: newKey(), start: wireTime(interval.start), end: wireTime(interval.end) };
}

export function availabilityDraft(page: PageHours): AvailabilityDraft {
  const weekly = Object.fromEntries(DAYS.map((day) => [day, (page.weekly[day] as readonly BookingInterval[]).map(intervalDraft)])) as Record<Day, IntervalDraft[]>;
  return {
    timeZone: page.timeZone,
    weekly,
    exceptions: [...page.exceptions]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((exception) => ({ key: newKey(), date: exception.date, intervals: (exception.intervals as readonly BookingInterval[]).map(intervalDraft) })),
  };
}

const minutes = (time: PlainTime, asEnd: boolean) => wireMinutes(toWireTime(time, asEnd), asEnd);

export type HoursProblem = 'missing' | 'order' | 'overlap' | 'tooMany';

/** What's wrong with one day's hours; null when they're fine. */
export function intervalProblem(intervals: readonly IntervalDraft[]): HoursProblem | null {
  if (intervals.length > MAX_INTERVALS) return 'tooMany';
  const spans: [number, number][] = [];
  for (const interval of intervals) {
    if (!interval.start || !interval.end) return 'missing';
    const start = minutes(interval.start, false);
    const end = minutes(interval.end, true);
    if (end <= start) return 'order';
    spans.push([start, end]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  for (let at = 1; at < spans.length; at++) {
    const before = spans[at - 1];
    const span = spans[at];
    if (before && span && span[0] < before[1]) return 'overlap';
  }
  return null;
}

export function wireIntervals(intervals: readonly IntervalDraft[]): BookingInterval[] {
  return intervals
    .filter((interval): interval is IntervalDraft & { start: PlainTime; end: PlainTime } => !!interval.start && !!interval.end)
    .map((interval) => ({ start: toWireTime(interval.start), end: toWireTime(interval.end, true) }))
    .sort((a, b) => a.start.localeCompare(b.start));
}

export function availabilityInput(draft: AvailabilityDraft): Required<Pick<PageInput, 'timeZone' | 'weekly' | 'exceptions'>> {
  return {
    timeZone: draft.timeZone,
    weekly: Object.fromEntries(DAYS.map((day) => [day, wireIntervals(draft.weekly[day])])) as Record<Day, BookingInterval[]>,
    exceptions: [...draft.exceptions].sort((a, b) => a.date.localeCompare(b.date)).map((exception) => ({ date: exception.date, intervals: wireIntervals(exception.intervals) })),
  };
}

/** Whether the draft says something other than the page. */
export function availabilityChanged(draft: AvailabilityDraft, page: PageHours): boolean {
  return JSON.stringify(availabilityInput(draft)) !== JSON.stringify(availabilityInput(availabilityDraft(page)));
}

/** Every problem, by day or exception key. */
export function availabilityProblems(draft: AvailabilityDraft): Map<string, HoursProblem> {
  const problems = new Map<string, HoursProblem>();
  for (const day of DAYS) {
    const problem = intervalProblem(draft.weekly[day]);
    if (problem) problems.set(day, problem);
  }
  for (const exception of draft.exceptions) {
    const problem = intervalProblem(exception.intervals);
    if (problem) problems.set(exception.key, problem);
  }
  return problems;
}

/** The days in the order this locale's week runs (weekStart: 0 Sunday … 6 Saturday). */
export function daysFrom(weekStart: number): Day[] {
  const sundayFirst: Day[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  return [...sundayFirst.slice(weekStart), ...sundayFirst.slice(0, weekStart)];
}
