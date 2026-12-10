// Extra calendars made in the page: birthdays from contacts, and holidays
// (India's national holidays always; state lists when the server has them).
// They show like calendars but can't be changed.
import { useEffect, useLayoutEffect, useMemo, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import type { DataRecord } from '@engine';
import { t } from '@shell';
import type { CalendarEvent } from './model/types';
import { fetchHolidays, NotAvailable } from './server';
import type { Holiday } from './server';

export const BIRTHDAYS = 'extra:birthdays';
export const HOLIDAYS = 'extra:holidays';
export const EXTRA_CALENDAR = 'extra';

/** The setting key for an extra calendar's visibility (calendar.hidden). */
export function extraKey(account: string): string {
  return `${account}/${EXTRA_CALENDAR}`;
}

interface CardLike {
  readonly id: string;
  readonly name?: { readonly full?: string; readonly components?: readonly { readonly kind?: string; readonly value?: string }[] };
  readonly anniversaries?: Readonly<Record<string, { readonly kind?: string; readonly date?: unknown }>>;
}

function nameOf(card: CardLike): string {
  if (card.name?.full) return card.name.full;
  return (card.name?.components ?? [])
    .filter((part) => part.kind === 'given' || part.kind === 'surname')
    .map((part) => part.value ?? '')
    .join(' ')
    .trim();
}

/** Month, day and maybe year of a JSContact date (PartialDate or Timestamp). */
export function birthDate(date: unknown): { year: number | null; month: number; day: number } | null {
  if (!date || typeof date !== 'object') return null;
  const value = date as { '@type'?: string; year?: number; month?: number; day?: number; utc?: string };
  if (value['@type'] === 'Timestamp' && typeof value.utc === 'string') {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.utc);
    return match ? { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) } : null;
  }
  if (typeof value.month === 'number' && typeof value.day === 'number') return { year: typeof value.year === 'number' ? value.year : null, month: value.month, day: value.day };
  return null;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** A yearly all-day event for each contact's birthday. */
export function birthdayEvents(cards: readonly CardLike[], contactsAccount: string): CalendarEvent[] {
  const out: CalendarEvent[] = [];
  for (const card of cards) {
    for (const anniversary of Object.values(card.anniversaries ?? {})) {
      if (anniversary.kind !== 'birth') continue;
      const date = birthDate(anniversary.date);
      if (!date) continue;
      const name = nameOf(card) || t('calendar.extras.someone');
      out.push({
        id: `birthday-${card.id}`,
        uid: `birthday-${card.id}@aird`,
        calendarIds: { [EXTRA_CALENDAR]: true },
        title: t('calendar.extras.birthdayOf', { name }),
        start: `${pad(date.year ?? 2000, 4)}-${pad(date.month)}-${pad(date.day)}T00:00:00`,
        showWithoutTime: true,
        duration: 'P1D',
        freeBusyStatus: 'free',
        recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'yearly' },
        'x-aird-contact': { account: contactsAccount, id: card.id },
      });
      break;
    }
  }
  return out;
}

/** India's three national holidays (the same dates every year). */
const NATIONAL_IN: readonly { month: number; day: number; key: 'republicDay' | 'independenceDay' | 'gandhiJayanti' }[] = [
  { month: 1, day: 26, key: 'republicDay' },
  { month: 8, day: 15, key: 'independenceDay' },
  { month: 10, day: 2, key: 'gandhiJayanti' },
];

export function nationalHolidays(): CalendarEvent[] {
  return NATIONAL_IN.map((holiday) => ({
    id: `holiday-in-${holiday.key}`,
    uid: `holiday-in-${holiday.key}@aird`,
    calendarIds: { [EXTRA_CALENDAR]: true },
    title: t(`calendar.extras.${holiday.key}`),
    start: `1950-${pad(holiday.month)}-${pad(holiday.day)}T00:00:00`,
    showWithoutTime: true,
    duration: 'P1D',
    freeBusyStatus: 'free',
    recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'yearly' },
  }));
}

/** The three fixed national days of one year, as a list's entries. */
function fixedHolidays(year: number): Holiday[] {
  return NATIONAL_IN.map((holiday) => ({ date: `${pad(year, 4)}-${pad(holiday.month)}-${pad(holiday.day)}`, name: t(`calendar.extras.${holiday.key}`), kind: 'national' }));
}

export function holidayListEvents(list: readonly Holiday[], region: string): CalendarEvent[] {
  // Two holidays can share a day (15 August 2027), so both ids carry the name;
  // the uid's is encoded, as an .ics UID takes no bare comma or semicolon.
  return list.map((holiday) => ({
    id: `holiday-${region}-${holiday.date}-${holiday.name}`,
    uid: `holiday-${region}-${holiday.date}-${encodeURIComponent(holiday.name)}@aird`,
    calendarIds: { [EXTRA_CALENDAR]: true },
    title: holiday.kind === 'optional' ? t('calendar.extras.optionalHoliday', { name: holiday.name }) : holiday.name,
    start: `${holiday.date}T00:00:00`,
    showWithoutTime: true,
    duration: 'P1D',
    freeBusyStatus: 'free',
  }));
}

/**
 * The server's lists for the years shown, as events: a year it has no list for
 * keeps its three fixed national days. With no list for any year, none: the
 * built-in national days show instead.
 */
export function holidayEvents(lists: readonly (readonly Holiday[])[], years: readonly number[], region: string): CalendarEvent[] {
  if (!lists.some((list) => list.length > 0)) return [];
  return years.flatMap((year, index) => {
    const list = lists[index] ?? [];
    return holidayListEvents(list.length ? list : fixedHolidays(year), region);
  });
}

/** Every contact card of an account, when `on`. */
export function useCards(account: string | null, on: boolean): CardLike[] {
  const engine = getEngine();
  const live = useMemo(() => (account && on ? engine.query({ source: 'jmap', account, type: 'ContactCard', pageSize: 500 }) : null), [engine, account, on]);
  useLayoutEffect(() => () => live?.close(), [live]);
  const view = live?.view.value;
  useEffect(() => {
    if (!live || !view) return;
    const total = view.total ?? 0;
    if (total > view.ids.length || view.ids.includes(undefined)) live.show(0, total);
  }, [live, view?.total, view?.ids.length]);
  if (!view || !account) return [];
  const out: CardLike[] = [];
  for (const id of view.ids) {
    if (!id) continue;
    const card = engine.record<CardLike & DataRecord>({ source: 'jmap', account, type: 'ContactCard' }, id).value;
    if (card) out.push(card);
  }
  return out;
}

/** Holidays for the years shown: the server's lists for a region when it has them, else India's national days. */
export function useHolidays(region: string, years: readonly number[]): { events: CalendarEvent[]; regions: readonly { code: string; name: string }[]; serverList: boolean } {
  const [lists, setLists] = useState<{ key: string; events: CalendarEvent[]; regions: readonly { code: string; name: string }[] } | null>(null);
  const key = `${region}|${years.join(',')}`;
  useEffect(() => {
    if (!region) {
      setLists(null);
      return undefined;
    }
    let stop = false;
    Promise.all(years.map((year) => fetchHolidays('IN', region === 'IN' ? '' : region, year)))
      .then((replies) => {
        if (stop) return;
        setLists({ key, events: holidayEvents(replies.map((reply) => reply.holidays), years, region), regions: replies[0]?.regions ?? [] });
      })
      .catch((error: unknown) => {
        if (!stop && !(error instanceof NotAvailable)) setLists(null);
        if (!stop && error instanceof NotAvailable) setLists({ key, events: [], regions: [] });
      });
    return () => {
      stop = true;
    };
  }, [key]);
  if (!region) return { events: [], regions: [], serverList: false };
  const fromServer = lists?.key === key ? lists.events : [];
  return { events: fromServer.length ? fromServer : nationalHolidays(), regions: lists?.regions ?? [], serverList: fromServer.length > 0 };
}
