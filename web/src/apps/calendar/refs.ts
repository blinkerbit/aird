// Events as references ('!!' tokens, docs/references-api.md): the suggestions
// (events matching the text, or the next two weeks' when nothing is typed),
// a short name from the server's registry, the peek and large view (loaded
// when first shown), the calendar link "Go to Calendar" opens, and the
// read-only copy for "Let people here see it?". A repeat asks first whether
// the reference is to the next time only or to the whole series:
//   '<eventId>'                  the event (or the whole series)
//   '<eventId>/<recurrenceId>'   one time of it ("Standup (Mon 22 Dec)")
import type { RefKindDef, RefKindExtras, RefOption, ResolvedRef } from '@contracts/refs';
import { CAPABILITIES, getEngine } from '@engine';
import { serverName } from '@lib/refs/api';
import { formatLocale, localTimeZone, zonedParts } from '@lib/time';
import { getSetting, t } from '@shell';
import { calendarAccounts } from './data';
import { spanText } from './format';
import { airdCopy } from './model/links';
import { registerCalendarIcons } from './icons';
import { eventSnapshot, eventTarget, instanceAt, occurrenceDay, occurrenceTitle } from './model/refs';
import type { EventSnapshot } from './model/refs';
import { eventSpan, expand, isRecurring, nextInstance } from './model/recur';
import { DAY_MS, HOUR_MS, validZone } from './model/time';
import type { CalendarEvent } from './model/types';
import { placeUrl } from './range';

/** With nothing typed: events in the next two weeks, soonest first. */
const UPCOMING_DAYS = 14;
/** Events asked for per account for the upcoming list (the server's range filter may be loose). */
const UPCOMING_ASK = 100;
/** Without the range filter: this many events, the next two weeks' picked out here. */
const UPCOMING_FALLBACK = 300;

/** The display zone the calendar uses (Settings → Calendar), else this device's. */
export function displayZone(): string {
  return validZone(getSetting<string>('calendar.zone')) ?? localTimeZone();
}

interface Known {
  readonly account: string;
  readonly event: CalendarEvent;
}

/** Events seen in suggestions, by account and id, so a pick doesn't ask the server again. */
const known = new Map<string, Known>();
/** What each picked option became (the whole series or one time), for its snapshot. */
const chosen = new Map<string, string>();
const KNOWN_MAX = 500;

const keyOf = (account: string | undefined, id: string) => `${account ?? ''}|${id}`;

function remember(account: string, event: CalendarEvent): void {
  if (known.size >= KNOWN_MAX) known.clear();
  known.set(keyOf(account, event.id), { account, event });
}

/** UTCDate as JMAP wants it: whole seconds and 'Z'. */
const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;

async function accounts(): Promise<{ ids: string[]; primary: string | null }> {
  const session = await getEngine().jmapSession();
  return { ids: calendarAccounts(session).map((account) => account.id), primary: session.primaryAccounts[CAPABILITIES.calendars] ?? null };
}

function listOf(reply: Readonly<Record<string, unknown>> | undefined): CalendarEvent[] {
  return Array.isArray(reply?.list) ? (reply.list as CalendarEvent[]).filter((event) => event && typeof event.id === 'string') : [];
}

/** Not Aird's own copies of list items and meetings: those are referenced as what they are. */
function suggestible(events: readonly CalendarEvent[]): CalendarEvent[] {
  return events.filter((event) => !airdCopy(event));
}

/** An event by account and id: from the suggestions just shown, else from the server (null when it's gone). */
export async function loadEvent(account: string | undefined, id: string, fresh = false): Promise<Known | null> {
  const accountId = account || (await accounts()).primary;
  if (!accountId) return null;
  const cached = fresh ? undefined : known.get(keyOf(accountId, id));
  if (cached) return cached;
  const [got] = await getEngine().jmap([['CalendarEvent/get', { accountId, ids: [id] }]]);
  const event = listOf(got)[0];
  if (!event) return null;
  remember(accountId, event);
  return { account: accountId, event };
}

interface Found {
  readonly option: RefOption;
  readonly at: number;
}

/** A suggestion for an event: its title, and when it next happens. */
function optionOf(account: string, event: CalendarEvent, span: { start: number; end: number }, zone: string, locale: string): Found {
  remember(account, event);
  const repeats = isRecurring(event);
  return {
    option: {
      kind: 'event',
      id: event.id,
      accountId: account,
      title: event.title || t('calendar.untitled'),
      subtitle: spanText({ ...span, allDay: Boolean(event.showWithoutTime) }, zone, locale),
      icon: repeats ? 'repeat' : 'calendar',
      personal: true,
    },
    at: span.start,
  };
}

/** The next time an event happens (the one going on now counts), or its own time. */
function nextSpan(event: CalendarEvent, now: number, zone: string): { start: number; end: number } {
  if (!isRecurring(event)) return eventSpan(event, zone);
  const going = expand(event, { from: now, to: now + DAY_MS, zone, limit: 5 })[0];
  const next = going ?? nextInstance(event, now, zone);
  return next ? { start: next.start, end: next.end } : eventSpan(event, zone);
}

async function matching(account: string, text: string, limit: number): Promise<CalendarEvent[]> {
  const engine = getEngine();
  const [query] = await engine.jmap([['CalendarEvent/query', { accountId: account, filter: { text }, limit }]]);
  const ids = Array.isArray(query?.ids) ? (query.ids as string[]) : [];
  if (!ids.length) return [];
  const [got] = await engine.jmap([['CalendarEvent/get', { accountId: account, ids }]]);
  return listOf(got);
}

async function queryIds(account: string, filter: Readonly<Record<string, unknown>> | null, limit: number): Promise<string[]> {
  const [query] = await getEngine().jmap([['CalendarEvent/query', { accountId: account, ...(filter ? { filter } : {}), limit }]]);
  return Array.isArray(query?.ids) ? (query.ids as string[]) : [];
}

async function upcoming(account: string, now: number): Promise<CalendarEvent[]> {
  let ids: string[];
  try {
    ids = await queryIds(account, { after: utc(now), before: utc(now + UPCOMING_DAYS * DAY_MS) }, UPCOMING_ASK);
  } catch {
    // A server that can't filter by time: the events it lists first, checked here.
    ids = await queryIds(account, null, UPCOMING_FALLBACK);
  }
  if (!ids.length) return [];
  const [got] = await getEngine().jmap([['CalendarEvent/get', { accountId: account, ids }]]);
  return listOf(got);
}

/** The first time an event overlaps [from, to), or null. */
function firstIn(event: CalendarEvent, from: number, to: number, zone: string): { start: number; end: number } | null {
  const first = expand(event, { from, to, zone, limit: 5 })[0];
  return first ? { start: first.start, end: first.end } : null;
}

async function searchEvents(text: string, opts: { limit: number; signal: AbortSignal }): Promise<readonly RefOption[]> {
  registerCalendarIcons();
  const words = text.trim();
  const zone = displayZone();
  const locale = formatLocale();
  const now = Date.now();
  const { ids } = await accounts();
  if (opts.signal.aborted) return [];
  const found = await Promise.all(
    ids.map(async (account): Promise<Found[]> => {
      // One account that can't answer leaves the others.
      try {
        return await accountOptions(account, words, now, zone, locale, opts.limit);
      } catch {
        return [];
      }
    }),
  );
  if (opts.signal.aborted) return [];
  const list = found.flat();
  // Nothing typed: soonest first. Typed: nearest to now first (the next standup before last year's).
  list.sort(words ? (a, b) => Math.abs(a.at - now) - Math.abs(b.at - now) : (a, b) => a.at - b.at);
  return list.slice(0, opts.limit).map((item) => item.option);
}

/** One account's suggestions: the next two weeks' events, or those matching the text. */
async function accountOptions(account: string, words: string, now: number, zone: string, locale: string, limit: number): Promise<Found[]> {
  if (!words) {
    const end = now + UPCOMING_DAYS * DAY_MS;
    return suggestible(await upcoming(account, now)).flatMap((event) => {
      const span = firstIn(event, now, end, zone);
      return span ? [optionOf(account, event, span, zone, locale)] : [];
    });
  }
  return suggestible(await matching(account, words, limit)).map((event) => optionOf(account, event, nextSpan(event, now, zone), zone, locale));
}

/** The short name for a picked event; a repeat asks "this one or the whole series" first (cancel: no reference). */
async function nameEvent(option: RefOption): Promise<string> {
  const target = eventTarget(option.id);
  const key = keyOf(option.accountId, option.id);
  if (target.recurrenceId) {
    chosen.set(key, option.id);
    return serverName(option);
  }
  const found = await loadEvent(option.accountId, target.eventId);
  const zone = displayZone();
  const next = found && isRecurring(found.event) ? nextInstance(found.event, Date.now() - HOUR_MS, zone) : null;
  if (!found || !next?.recurrenceId) {
    chosen.set(key, option.id);
    return serverName(option);
  }
  const locale = formatLocale();
  const { askWhich } = await import('./refs/which');
  const answer = await askWhich(found.event.title || t('calendar.untitled'), occurrenceDay(next.start, zone, locale));
  if (!answer) throw new DOMException('No reference: the question was cancelled.', 'AbortError');
  if (answer === 'series') {
    chosen.set(key, option.id);
    return serverName(option);
  }
  const id = `${target.eventId}/${next.recurrenceId}`;
  chosen.set(key, id);
  return serverName({ ...option, id, title: occurrenceTitle(found.event.title ?? '', next.start, zone, locale) });
}

/** The copy of a target: the whole event as it is, or one time of it. */
export function snapshotOf(event: CalendarEvent, recurrenceId: string | null, zone: string): EventSnapshot | null {
  if (!recurrenceId) return eventSnapshot(event, null, zone);
  const instance = instanceAt(event, recurrenceId, zone);
  return instance ? eventSnapshot(instance.event, instance, zone) : null;
}

async function snapshotEvent(option: RefOption): Promise<EventSnapshot> {
  const target = eventTarget(chosen.get(keyOf(option.accountId, option.id)) ?? option.id);
  const found = await loadEvent(option.accountId, target.eventId, true);
  const snapshot = found ? snapshotOf(found.event, target.recurrenceId, displayZone()) : null;
  if (!snapshot) throw new Error('That event is gone.');
  return snapshot;
}

/** "Go to Calendar": the event in your calendar; someone else's (seen through a copy) on its day. */
function eventHref(item: ResolvedRef): string {
  const url = item.entity?.url ?? '';
  if (url.startsWith('/calendar')) return url;
  const start = typeof item.live?.start === 'string' ? Date.parse(item.live.start) : Number.NaN;
  if (!item.shareId && item.entity?.id) {
    const target = eventTarget(item.entity.id);
    return placeUrl({ account: item.entity.accountId ?? null, event: target.eventId, occurrence: target.recurrenceId });
  }
  return Number.isFinite(start) ? placeUrl({ date: zonedParts(start, displayZone()).date }) : '/calendar';
}

const eventKind: RefKindDef & RefKindExtras = {
  kind: 'event',
  icon: 'calendar',
  label: 'core.refs.kind.event',
  search: searchEvents,
  name: nameEvent,
  peek: () => import('./refs/peek'),
  view: () => import('./refs/peek').then((module) => ({ default: module.EventView })),
  href: eventHref,
  snapshot: snapshotEvent,
};

const defs: readonly RefKindDef[] = [eventKind];

export default defs;
