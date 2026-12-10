// Where things go on screen: side-by-side columns for overlapping events in a
// day, and lanes for bars that span days (the all-day lane and the month).
import { compareDates, daysBetween } from '@lib/time';
import type { PlainDate } from '@lib/time';
import type { Occurrence } from './occurrences';
import { daysOf } from './occurrences';

export interface Placed<T> {
  readonly item: T;
  /** Column within its group of overlapping items, from 0. */
  readonly column: number;
  /** Columns in its group. */
  readonly columns: number;
  /** Columns it may stretch over to the right (free space), at least 1. */
  readonly span: number;
}

export interface Timed {
  readonly start: number;
  readonly end: number;
}

/**
 * Lay out overlapping items side by side: groups of items that overlap share
 * columns; each takes the first free column and stretches right while free.
 * Items shorter than `minLength` count as that long, so short events stay readable.
 */
export function placeColumns<T extends Timed>(items: readonly T[], minLength = 0): Placed<T>[] {
  const sorted = [...items].sort((a, b) => a.start - b.start || b.end - a.end);
  const endOf = (item: T) => Math.max(item.end, item.start + minLength);
  const out: Placed<T>[] = [];
  let group: { item: T; column: number }[] = [];
  let columnsEnd: number[] = [];
  let groupEnd = Number.NEGATIVE_INFINITY;
  const flush = () => {
    const columns = columnsEnd.length;
    for (const entry of group) {
      let span = 1;
      for (let next = entry.column + 1; next < columns; next++) {
        const blocked = group.some((other) => other.column === next && other.item.start < endOf(entry.item) && endOf(other.item) > entry.item.start);
        if (blocked) break;
        span += 1;
      }
      out.push({ item: entry.item, column: entry.column, columns, span });
    }
    group = [];
    columnsEnd = [];
  };
  for (const item of sorted) {
    if (item.start >= groupEnd && group.length) flush();
    let column = columnsEnd.findIndex((end) => end <= item.start);
    if (column < 0) {
      column = columnsEnd.length;
      columnsEnd.push(endOf(item));
    } else {
      columnsEnd[column] = endOf(item);
    }
    group.push({ item, column });
    groupEnd = Math.max(groupEnd === Number.NEGATIVE_INFINITY ? endOf(item) : groupEnd, endOf(item));
  }
  if (group.length) flush();
  return out;
}

export interface Bar {
  readonly occurrence: Occurrence;
  /** First day column (from 0) and the column after its last. */
  readonly from: number;
  readonly to: number;
  readonly lane: number;
  /** It started before / goes on after the shown days. */
  readonly continuesBefore: boolean;
  readonly continuesAfter: boolean;
}

/** Bars for items over a row of days, each in the first lane where it fits. */
export function placeBars(occurrences: readonly Occurrence[], days: readonly PlainDate[], zone: string): Bar[] {
  const first = days[0];
  const last = days[days.length - 1];
  if (!first || !last) return [];
  const spans = occurrences
    .map((occurrence) => {
      const span = daysOf(occurrence, zone);
      if (compareDates(span.last, first) < 0 || compareDates(span.first, last) > 0) return null;
      const from = Math.max(0, daysBetween(first, span.first));
      const to = Math.min(days.length, daysBetween(first, span.last) + 1);
      return { occurrence, from, to, continuesBefore: compareDates(span.first, first) < 0, continuesAfter: compareDates(span.last, last) > 0 };
    })
    .filter((bar): bar is Omit<Bar, 'lane'> => bar !== null)
    .sort((a, b) => a.from - b.from || b.to - b.from - (a.to - a.from) || a.occurrence.start - b.occurrence.start);
  const lanes: number[][] = [];
  const out: Bar[] = [];
  for (const bar of spans) {
    let lane = lanes.findIndex((taken) => taken.every((column) => column < bar.from || column >= bar.to));
    if (lane < 0) {
      lane = lanes.length;
      lanes.push([]);
    }
    for (let column = bar.from; column < bar.to; column++) lanes[lane]?.push(column);
    out.push({ ...bar, lane });
  }
  return out;
}

/** Snap minutes to a step (15 by default), rounding to the nearest. */
export function snapMinutes(minutes: number, step = 15): number {
  return Math.round(minutes / step) * step;
}
