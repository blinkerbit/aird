// Free start times: which dates to ask for, and the times grouped by day in the
// guest's time zone.
import type { BookingSlots } from '@contracts/wire.generated';
import { addDays, compareDates, daysInMonth, type PlainDate, toISODate, zonedParts } from '@lib/time';

export interface MonthRef {
  readonly year: number;
  readonly month: number;
}

/** Start times (UTC instants) by their date in `zone` (YYYY-MM-DD), each day in order. */
export function groupSlots(instants: readonly string[], zone: string): Map<string, string[]> {
  const timed = instants.map((instant) => [Date.parse(instant), instant] as const).filter(([ms]) => !Number.isNaN(ms));
  timed.sort((a, b) => a[0] - b[0]);
  const days = new Map<string, string[]>();
  for (const [ms, instant] of timed) {
    const date = toISODate(zonedParts(ms, zone).date);
    const list = days.get(date);
    if (list) list.push(instant);
    else days.set(date, [instant]);
  }
  return days;
}

/** A slots reply, regrouped in the zone the guest sees (the server groups in the zone it was asked for). */
export function slotDays(reply: BookingSlots, zone: string): Map<string, string[]> {
  return groupSlots(
    reply.days.flatMap((day) => day.slots),
    zone,
  );
}

/**
 * The dates to ask for to show a month: from its first day or `min`, whichever
 * is later, to its last day or `max`, whichever is earlier. Null when nothing
 * in the month can be booked. (The server takes at most 42 days at a time.)
 */
export function monthRange(month: MonthRef, min: PlainDate, max: PlainDate | null): { from: PlainDate; to: PlainDate } | null {
  const first: PlainDate = { year: month.year, month: month.month, day: 1 };
  const last: PlainDate = { year: month.year, month: month.month, day: daysInMonth(month.year, month.month) };
  const from = compareDates(first, min) < 0 ? min : first;
  const to = max && compareDates(last, max) > 0 ? max : last;
  return compareDates(from, to) > 0 ? null : { from, to };
}

/** The first date with a free time on or after `from`, if the loaded days have one. */
export function firstFreeDay(days: ReadonlyMap<string, readonly string[]>, from?: PlainDate): string | null {
  const after = from ? toISODate(from) : '';
  const dates = [...days.entries()].filter(([date, list]) => list.length && date >= after).map(([date]) => date);
  dates.sort((a, b) => a.localeCompare(b));
  return dates[0] ?? null;
}

/** The last date the guest may book: today plus the booking window. */
export function lastBookable(today: PlainDate, horizonDays: number): PlainDate {
  return addDays(today, Math.max(0, horizonDays));
}
