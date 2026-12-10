// Extra calendars made in the page: birthdays from contacts. They show like
// calendars but can't be changed.
import { useEffect, useLayoutEffect, useMemo } from 'preact/hooks';
import { getEngine } from '@engine';
import type { DataRecord } from '@engine';
import { t } from '@shell';
import type { CalendarEvent } from './model/types';

export const BIRTHDAYS = 'extra:birthdays';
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
