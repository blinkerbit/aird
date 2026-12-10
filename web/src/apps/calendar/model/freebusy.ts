// Free/busy: busy time from occurrences or availability replies, and "suggest
// times" (the first few slots where everyone is free within working hours).
import { addDays, dayOfWeek, toInstant, zonedParts } from '@lib/time';
import type { PlainDate } from '@lib/time';
import type { Occurrence } from './occurrences';
import { MINUTE_MS } from './time';

export interface Interval {
  readonly start: number;
  readonly end: number;
}

export interface BusyBlock extends Interval {
  /** 'tentative' busy shows lighter; 'unavailable' is outside working hours. */
  readonly kind: 'busy' | 'tentative' | 'unavailable';
  readonly title?: string;
}

/** Sorted, merged intervals. */
export function merge(intervals: readonly Interval[]): Interval[] {
  const sorted = intervals.filter((i) => i.end > i.start).sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const interval of sorted) {
    const last = out[out.length - 1];
    if (last && interval.start <= last.end) out[out.length - 1] = { start: last.start, end: Math.max(last.end, interval.end) };
    else out.push({ start: interval.start, end: interval.end });
  }
  return out;
}

/** Busy time from my own occurrences: free, cancelled and declined ones don't count. */
export function busyFromOccurrences(occurrences: readonly Occurrence[], skipKey?: string): BusyBlock[] {
  return occurrences
    .filter((o) => !o.free && o.status !== 'cancelled' && o.myStatus !== 'declined' && o.key !== skipKey && !o.allDay)
    .map((o) => ({ start: o.start, end: o.end, kind: o.status === 'tentative' || o.myStatus === 'tentative' ? 'tentative' : 'busy', title: o.event.title ?? '' }));
}

export function busyKind(status: unknown): BusyBlock['kind'] {
  if (status === 'tentative' || status === 'unavailable') return status;
  return 'busy';
}

/** Busy blocks from a Principal/getAvailability reply. */
export function busyFromAvailability(list: readonly { utcStart?: unknown; utcEnd?: unknown; busyStatus?: unknown }[]): BusyBlock[] {
  const out: BusyBlock[] = [];
  for (const item of list) {
    const start = typeof item.utcStart === 'string' ? Date.parse(item.utcStart) : Number.NaN;
    const end = typeof item.utcEnd === 'string' ? Date.parse(item.utcEnd) : Number.NaN;
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    out.push({ start, end, kind: busyKind(item.busyStatus) });
  }
  return out;
}

export interface WorkHours {
  /** Minutes after midnight. */
  readonly start: number;
  readonly end: number;
  /** JS weekdays (0 Sunday) that are working days. */
  readonly days: readonly number[];
}

export const DEFAULT_WORK_HOURS: WorkHours = { start: 9 * 60, end: 17 * 60, days: [1, 2, 3, 4, 5] };

export interface SuggestOptions {
  /** Busy blocks of each person who must be free. */
  readonly busy: readonly (readonly Interval[])[];
  readonly durationMinutes: number;
  /** Look from here (rounded up to the step) … */
  readonly from: number;
  /** … for this many days. */
  readonly days: number;
  readonly zone: string;
  readonly hours?: WorkHours;
  readonly stepMinutes?: number;
  readonly count?: number;
}

/** The first `count` start times (instants) when everyone is free, inside working hours. */
export function suggestTimes(options: SuggestOptions): number[] {
  const hours = options.hours ?? DEFAULT_WORK_HOURS;
  const step = (options.stepMinutes ?? 30) * MINUTE_MS;
  const length = options.durationMinutes * MINUTE_MS;
  const count = options.count ?? 5;
  const busy = merge(options.busy.flat());
  const out: number[] = [];
  let day: PlainDate = zonedParts(options.from, options.zone).date;
  for (let n = 0; n < options.days && out.length < count; n++, day = addDays(day, 1)) {
    if (!hours.days.includes(dayOfWeek(day))) continue;
    const open = toInstant(day, { hour: Math.floor(hours.start / 60), minute: hours.start % 60 }, options.zone);
    const close = toInstant(day, { hour: Math.floor(hours.end / 60) % 24, minute: hours.end % 60 }, options.zone) + (hours.end >= 1440 ? 86_400_000 : 0);
    let at = Math.max(open, Math.ceil(options.from / step) * step);
    while (at + length <= close && out.length < count) {
      const clash = busy.find((b) => b.start < at + length && b.end > at);
      if (!clash) {
        out.push(at);
        at += step;
      } else {
        at = Math.ceil(clash.end / step) * step;
      }
    }
  }
  return out;
}

/** Whether [start, end) overlaps any of the blocks. */
export function overlapsAny(start: number, end: number, blocks: readonly Interval[]): boolean {
  return blocks.some((b) => b.start < end && b.end > start);
}
