// What the views draw: every occurrence of every visible event in a range, with
// its calendar colour, my answer, its status and any Aird item it stands for.
import type { TagColor } from '@contracts/wire.generated';
import { addDays, compareDates, zonedParts } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { airdCopy } from './links';
import type { AirdCopy } from './links';
import { myStatus } from './people';
import { expand } from './recur';
import type { Instance } from './recur';
import { DAY_MS } from './time';
import type { CalendarEvent, LocalDateTime, ParticipationStatus } from './types';

export interface Occurrence {
  /** Unique in the view: account, event id and recurrence id. */
  readonly key: string;
  readonly account: string;
  readonly eventId: string;
  readonly recurrenceId: LocalDateTime | null;
  /** The event as this occurrence is. */
  readonly event: CalendarEvent;
  /** The stored event (the series master for repeats). */
  readonly base: CalendarEvent;
  readonly calendarId: string;
  readonly tone: TagColor;
  readonly start: number;
  readonly end: number;
  readonly allDay: boolean;
  readonly status: 'confirmed' | 'tentative' | 'cancelled';
  readonly myStatus: ParticipationStatus | null;
  readonly free: boolean;
  readonly copy: AirdCopy | null;
  /** Saved here, not yet confirmed by the server. */
  readonly pending: boolean;
}

export interface EventSet {
  readonly account: string;
  readonly events: readonly CalendarEvent[];
  readonly pending?: boolean;
}

export interface BuildOptions {
  readonly from: number;
  readonly to: number;
  /** Display zone (floating and all-day times are shown in it). */
  readonly zone: string;
  /** `${account}/${calendarId}` of calendars switched off. */
  readonly hidden: ReadonlySet<string>;
  readonly tone: (account: string, calendarId: string) => TagColor;
  /** My addresses, lower-cased. */
  readonly mine: ReadonlySet<string>;
  /** Show invitations I declined (struck through). */
  readonly showDeclined?: boolean;
}

export function occurrenceKey(account: string, eventId: string, recurrenceId: string | null): string {
  return `${account}/${eventId}/${recurrenceId ?? ''}`;
}

const cache = new WeakMap<CalendarEvent, { key: string; instances: Instance[] }>();

function instancesOf(event: CalendarEvent, from: number, to: number, zone: string): Instance[] {
  const key = `${from}|${to}|${zone}`;
  const hit = cache.get(event);
  if (hit?.key === key) return hit.instances;
  const instances = expand(event, { from, to, zone });
  cache.set(event, { key, instances });
  return instances;
}

export function firstCalendar(event: CalendarEvent): string {
  return Object.entries(event.calendarIds ?? {}).find(([, on]) => on)?.[0] ?? '';
}

/** One event's occurrences, added to `out`. */
function addOccurrences(out: Occurrence[], set: EventSet, base: CalendarEvent, options: BuildOptions): void {
  const calendarId = firstCalendar(base);
  if (options.hidden.has(`${set.account}/${calendarId}`)) return;
  const copy = airdCopy(base);
  for (const instance of instancesOf(base, options.from, options.to, options.zone)) {
    const event = instance.event;
    const mine = myStatus(event, options.mine);
    if (mine === 'declined' && !options.showDeclined) continue;
    out.push({
      key: occurrenceKey(set.account, base.id, instance.recurrenceId),
      account: set.account,
      eventId: base.id,
      recurrenceId: instance.recurrenceId,
      event,
      base,
      calendarId,
      tone: options.tone(set.account, calendarId),
      start: instance.start,
      end: Math.max(instance.end, instance.start),
      allDay: Boolean(event.showWithoutTime),
      status: event.status ?? 'confirmed',
      myStatus: mine,
      free: event.freeBusyStatus === 'free',
      copy,
      pending: Boolean(set.pending),
    });
  }
}

export function buildOccurrences(sets: readonly EventSet[], options: BuildOptions): Occurrence[] {
  const out: Occurrence[] = [];
  for (const set of sets) {
    for (const base of set.events) if (base?.start) addOccurrences(out, set, base, options);
  }
  return out.sort(compareOccurrences);
}

export function compareOccurrences(a: Occurrence, b: Occurrence): number {
  if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
  return a.start - b.start || b.end - a.end || (a.event.title ?? '').localeCompare(b.event.title ?? '');
}

/** Spans a whole day or more: drawn in the all-day lane and as bars in the month. */
export function isLong(occurrence: Occurrence): boolean {
  return occurrence.allDay || occurrence.end - occurrence.start >= DAY_MS;
}

/** First and last day (inclusive) an occurrence touches in the display zone. */
export function daysOf(occurrence: Pick<Occurrence, 'start' | 'end'>, zone: string): { first: PlainDate; last: PlainDate } {
  const first = zonedParts(occurrence.start, zone).date;
  const lastMs = occurrence.end > occurrence.start ? occurrence.end - 1 : occurrence.start;
  const last = zonedParts(lastMs, zone).date;
  return { first, last: compareDates(last, first) < 0 ? first : last };
}

/** Occurrences touching each day of a list, by ISO date. */
export function byDay(occurrences: readonly Occurrence[], days: readonly PlainDate[], zone: string): Map<string, Occurrence[]> {
  const map = new Map<string, Occurrence[]>();
  const first = days[0];
  const last = days[days.length - 1];
  if (!first || !last) return map;
  for (const occurrence of occurrences) {
    const span = daysOf(occurrence, zone);
    let day = compareDates(span.first, first) < 0 ? first : span.first;
    const end = compareDates(span.last, last) > 0 ? last : span.last;
    while (compareDates(day, end) <= 0) {
      const key = isoKey(day);
      const list = map.get(key) ?? [];
      list.push(occurrence);
      map.set(key, list);
      day = addDays(day, 1);
    }
  }
  return map;
}

export function isoKey(date: PlainDate): string {
  return `${date.year}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`;
}
