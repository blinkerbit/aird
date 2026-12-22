// What a view shows: its days, its title, and where previous/next go.
import { addDays, addMonths, compareDates, dayOfWeek, formatter, fromISODate, monthGrid, plainDate, startOfWeek, toISODate } from '@lib/time';
import type { PlainDate } from '@lib/time';

export type View = 'day' | '3day' | 'workweek' | 'week' | 'month' | 'year' | 'agenda' | 'tasks';

export const VIEWS: readonly View[] = ['day', '3day', 'workweek', 'week', 'month', 'year', 'agenda', 'tasks'];
/** Views that list days (with "show more") rather than draw a grid. */
export const LIST_VIEWS: ReadonlySet<View> = new Set(['agenda', 'tasks']);
export const GRID_VIEWS: ReadonlySet<View> = new Set(['day', '3day', 'workweek', 'week']);
/** Days the agenda lists at a time (more load as it scrolls). */
export const AGENDA_DAYS = 30;

/** Single-key shortcuts for the views. */
export const VIEW_KEYS: Readonly<Partial<Record<View, string>>> = { day: 'd', '3day': 'x', week: 'w', month: 'm', year: 'y', agenda: 'a' };

export function isView(value: unknown): value is View {
  return typeof value === 'string' && (VIEWS as readonly string[]).includes(value);
}

export interface ViewOptions {
  /** 0 = Sunday … 6 = Saturday. */
  readonly weekStart: number;
  /** Days of the work week, 0 = Sunday … 6 = Saturday. */
  readonly workDays: readonly number[];
}

/** Every day the view shows, in order. */
export function viewDays(view: View, anchor: PlainDate, options: ViewOptions): PlainDate[] {
  switch (view) {
    case 'day':
      return [anchor];
    case '3day':
      return [anchor, addDays(anchor, 1), addDays(anchor, 2)];
    case 'workweek': {
      const first = startOfWeek(anchor, options.weekStart);
      const days = Array.from({ length: 7 }, (_, index) => addDays(first, index)).filter((day) => options.workDays.includes(dayOfWeek(day)));
      return days.length ? days : [anchor];
    }
    case 'week': {
      const first = startOfWeek(anchor, options.weekStart);
      return Array.from({ length: 7 }, (_, index) => addDays(first, index));
    }
    case 'month':
      return monthGrid(anchor.year, anchor.month, options.weekStart).flat();
    case 'year': {
      const first = plainDate(anchor.year, 1, 1);
      const count = anchor.year % 4 === 0 && (anchor.year % 100 !== 0 || anchor.year % 400 === 0) ? 366 : 365;
      return Array.from({ length: count }, (_, index) => addDays(first, index));
    }
    case 'agenda':
    case 'tasks':
      return Array.from({ length: AGENDA_DAYS }, (_, index) => addDays(anchor, index));
  }
}

/** The anchor after moving one view's worth back (-1) or forward (+1). */
export function step(view: View, anchor: PlainDate, direction: -1 | 1): PlainDate {
  switch (view) {
    case 'day':
      return addDays(anchor, direction);
    case '3day':
      return addDays(anchor, 3 * direction);
    case 'workweek':
    case 'week':
      return addDays(anchor, 7 * direction);
    case 'month':
      return addMonths(anchor, direction);
    case 'year':
      return addMonths(anchor, 12 * direction);
    case 'agenda':
    case 'tasks':
      return addDays(anchor, AGENDA_DAYS * direction);
  }
}

function utcNoon(date: PlainDate): Date {
  return new Date(Date.UTC(date.year, date.month - 1, date.day, 12));
}

/** "December 2026", "7 – 13 Dec 2026", "Thursday 10 December 2026", "2026". */
export function rangeTitle(view: View, days: readonly PlainDate[], anchor: PlainDate, locale: string): string {
  const first = days[0] ?? anchor;
  const last = days[days.length - 1] ?? anchor;
  switch (view) {
    case 'day':
      return formatter(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(utcNoon(anchor));
    case 'month':
      return formatter(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(utcNoon(anchor));
    case 'year':
      return formatter(locale, { year: 'numeric', timeZone: 'UTC' }).format(utcNoon(anchor));
    default: {
      const format = formatter(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
      return compareDates(first, last) === 0 ? format.format(utcNoon(first)) : format.formatRange(utcNoon(first), utcNoon(last));
    }
  }
}

/** A short title for narrow screens: "Dec 2026". */
export function shortTitle(view: View, anchor: PlainDate, locale: string): string {
  if (view === 'year') return String(anchor.year);
  return formatter(locale, { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(utcNoon(anchor));
}

// ---- the address bar -------------------------------------------------------

export interface Place {
  readonly view: View | null;
  readonly date: PlainDate | null;
  /** An event to open: its account, id and (for one occurrence of a repeat) recurrence id. */
  readonly account: string | null;
  readonly event: string | null;
  readonly occurrence: string | null;
}

export function readPlace(query: Readonly<Record<string, string>>): Place {
  // A reference to one occurrence names it as event=<id>/<recurrenceId> (JMAP ids never hold '/').
  const [event = '', inEvent = ''] = (query.event ?? '').split('/', 2);
  return {
    view: isView(query.view) ? query.view : null,
    date: query.date ? fromISODate(query.date) : null,
    account: query.account || null,
    event: event || null,
    occurrence: query.rid || inEvent || null,
  };
}

/** /calendar?view=…&date=… (and an open event), for links and the address bar. */
export function placeUrl(place: Partial<Place>): string {
  const params = new URLSearchParams();
  if (place.view) params.set('view', place.view);
  if (place.date) params.set('date', toISODate(place.date));
  if (place.event) {
    if (place.account) params.set('account', place.account);
    params.set('event', place.event);
    if (place.occurrence) params.set('rid', place.occurrence);
  }
  const text = params.toString();
  return text ? `/calendar?${text}` : '/calendar';
}
