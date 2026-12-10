// Calendar events in the app-wide search: Stalwart matches the text, the
// page picks each event's next (or latest) occurrence to show and open.
import type { SearchHit, SearchProvider } from '@contracts/search';
import { getEngine } from '@engine';
import { formatLocale, localTimeZone, zonedParts } from '@lib/time';
import { getSetting } from '@shell';
import { calendarAccounts } from './data';
import { spanText } from './format';
import { eventSpan, isRecurring, nextInstance } from './model/recur';
import { validZone } from './model/time';
import type { CalendarEvent } from './model/types';
import { placeUrl } from './range';

/** The occurrence a search hit opens: the next one for repeats, else the event itself. */
export function hitOf(account: string, event: CalendarEvent, now: number, zone: string, locale: string): SearchHit {
  const next = isRecurring(event) ? nextInstance(event, now, zone) : null;
  const span = next ? { start: next.start, end: next.end } : eventSpan(event, zone);
  const allDay = Boolean(event.showWithoutTime);
  return {
    ref: {
      kind: 'calendar.event',
      id: event.id,
      accountId: account,
      title: event.title,
      url: placeUrl({ date: zonedParts(span.start, zone).date, account, event: event.id, occurrence: next?.recurrenceId ?? null }),
    },
    title: event.title || '—',
    subtitle: spanText({ ...span, allDay }, zone, locale),
    icon: isRecurring(event) ? 'repeat' : 'calendar',
    at: span.start,
    score: Math.max(0, 1 - Math.abs(span.start - now) / (365 * 86_400_000)),
  };
}

const provider: SearchProvider = {
  id: 'calendar.events',
  section: 'calendar',
  label: 'calendar.search.label',
  async search(_query, text, { limit, signal }) {
    const words = text.trim();
    if (words.length < 2) return [];
    const engine = getEngine();
    const accounts = calendarAccounts(engine.session.value);
    const zone = validZone(getSetting<string>('calendar.zone')) ?? localTimeZone();
    const locale = formatLocale();
    const now = Date.now();
    const found = await Promise.all(
      accounts.map(async (account) => {
        const [query] = await engine.jmap([['CalendarEvent/query', { accountId: account.id, filter: { text: words }, limit }]]);
        const ids = Array.isArray(query?.ids) ? (query.ids as string[]) : [];
        if (!ids.length || signal.aborted) return [];
        const [got] = await engine.jmap([['CalendarEvent/get', { accountId: account.id, ids }]]);
        const list = Array.isArray(got?.list) ? (got.list as CalendarEvent[]) : [];
        return list.map((event) => hitOf(account.id, event, now, zone, locale));
      }),
    );
    if (signal.aborted) return [];
    return found
      .flat()
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, limit);
  },
};

export default provider;
