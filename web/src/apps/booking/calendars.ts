// The person's calendars, for "add bookings to" (loaded once, when asked).
import { signal } from '@preact/signals';
import { CAPABILITIES, getEngine } from '@engine';

export interface CalendarChoice {
  readonly id: string;
  readonly name: string;
}

/** null until loaded; [] when there are none or they couldn't be read. */
export const calendars = signal<readonly CalendarChoice[] | null>(null);
let loading: Promise<void> | null = null;

export function loadCalendars(): Promise<void> {
  if (loading) return loading;
  loading = (async () => {
    const engine = getEngine();
    const session = await engine.jmapSession();
    const accountId = session.primaryAccounts[CAPABILITIES.calendars];
    if (!accountId) {
      calendars.value = [];
      return;
    }
    const [reply] = await engine.jmap([['Calendar/get', { accountId, ids: null }]]);
    const list = (Array.isArray(reply?.list) ? reply.list : []) as readonly { id: string; name?: string }[];
    calendars.value = list.map((calendar) => ({ id: calendar.id, name: calendar.name || calendar.id })).sort((a, b) => a.name.localeCompare(b.name));
  })().catch(() => {
    calendars.value = [];
    loading = null;
  });
  return loading;
}

/** Forget them (tests). */
export function resetCalendars(): void {
  calendars.value = null;
  loading = null;
}
