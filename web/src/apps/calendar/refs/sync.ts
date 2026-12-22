// Keeping references to your events current. After you save or move an event,
// the copies you shared of it (and the titles chips show) follow: the calendar
// server is asked which names you minted for it ('<id>', '<id>/<recurrenceId>')
// and, when there are some, gets the event as it is now. It keeps the first
// start of each copy, so chips can say "Moved to Fri".
//
//   noteEventChanged(handles, account, eventId);   // fire and forget, after the change is sent
//   const usernames = await airdUsernames(['ravi@example.com']);   // guests who are Aird people
import type { ChangeHandle } from '@engine';
import { getEngine, isEngineError } from '@engine';
import { formatLocale } from '@lib/time';
import { t } from '@shell';
import { eventTarget, instanceAt, occurrenceTitle } from '../model/refs';
import type { EventSnapshot } from '../model/refs';
import type { CalendarEvent } from '../model/types';
import { displayZone, snapshotOf } from '../refs';

export const CHANGED_URL = '/api/next/calendar/refs/changed';
export const PEOPLE_URL = '/api/next/calendar/refs/people';
/** The calendar server's limit on addresses per ask. */
const PEOPLE_MAX = 100;

/** The server answered 404: it has no such part yet (asked once per page). */
let missing = false;

/** Whether the server said "not there" (an older Aird): stop asking. */
function notThere(error: unknown): boolean {
  return isEngineError(error) && (error.status === 404 || error.code === 'not_found');
}

/** What the server is sent for each name: the copy and the title as they are now. */
export function changesFor(event: CalendarEvent, targets: readonly string[], zone: string, locale: string): { snapshots: Record<string, EventSnapshot>; titles: Record<string, string> } {
  const snapshots: Record<string, EventSnapshot> = {};
  const titles: Record<string, string> = {};
  const title = event.title || t('calendar.untitled');
  for (const target of targets) {
    const { eventId, recurrenceId } = eventTarget(target);
    if (eventId !== event.id) continue;
    const snapshot = snapshotOf(event, recurrenceId, zone);
    if (!snapshot) continue;
    snapshots[target] = snapshot;
    if (!recurrenceId) titles[target] = title;
    else {
      const instance = instanceAt(event, recurrenceId, zone);
      if (instance) titles[target] = occurrenceTitle(instance.event.title ?? '', instance.start, zone, locale);
    }
  }
  return { snapshots, titles };
}

/** Tell the server how an event of yours is now, if anything references it. */
export async function syncEventRefs(account: string, eventId: string): Promise<void> {
  if (missing) return;
  const engine = getEngine();
  let targets: string[];
  try {
    const first = await engine.http.post<{ targets?: unknown }>(CHANGED_URL, { id: eventId, accountId: account });
    targets = Array.isArray(first.targets) ? first.targets.filter((item): item is string => typeof item === 'string') : [];
  } catch (error) {
    if (notThere(error)) {
      missing = true;
      return;
    }
    throw error;
  }
  if (!targets.length) return;
  const [got] = await engine.jmap([['CalendarEvent/get', { accountId: account, ids: [eventId] }]]);
  const event = Array.isArray(got?.list) ? (got.list as CalendarEvent[])[0] : undefined;
  // Deleted: the copies keep what they had.
  if (!event) return;
  const { snapshots, titles } = changesFor(event, targets, displayZone(), formatLocale());
  if (!Object.keys(snapshots).length && !Object.keys(titles).length) return;
  await engine.http.post(CHANGED_URL, { id: eventId, accountId: account, snapshots, titles });
}

/** Once the change reached the server: keep its references current. Never throws. */
export function noteEventChanged(handles: readonly ChangeHandle[], account: string, eventId: string): void {
  if (!handles.length || missing) return;
  void Promise.all(handles.map((handle) => handle.done))
    .then(() => syncEventRefs(account, eventId))
    .catch((error: unknown) => {
      // Undone before it was sent: nothing changed.
      if (isEngineError(error, 'aborted')) return;
      console.warn('Calendar: updating references to the event failed', error);
    });
}

/** Address → username, for guests already asked about (null: not an Aird person). */
const usernames = new Map<string, string | null>();

/** Ask the calendar server about addresses not asked about yet. */
async function learn(unknown: readonly string[]): Promise<void> {
  if (!unknown.length || missing) return;
  try {
    const reply = await getEngine().http.post<{ people?: Record<string, unknown> }>(PEOPLE_URL, { addresses: unknown });
    const people = reply.people ?? {};
    for (const address of unknown) {
      const name = people[address];
      usernames.set(address, typeof name === 'string' && name ? name : null);
    }
  } catch (error) {
    // Unknown for now: asked again next time (unless the server has no such part).
    if (notThere(error)) missing = true;
  }
}

/** The usernames of the guests who are Aird people (others are left out). */
export async function airdUsernames(addresses: readonly string[]): Promise<Map<string, string>> {
  const wanted = [...new Set(addresses.map((address) => address.trim().toLowerCase()).filter((address) => address.includes('@')))];
  await learn(wanted.filter((address) => !usernames.has(address)).slice(0, PEOPLE_MAX));
  const out = new Map<string, string>();
  for (const address of wanted) {
    const name = usernames.get(address);
    if (name) out.set(address, name);
  }
  return out;
}

/** Tests: forget what was learnt. */
export function resetRefSync(): void {
  missing = false;
  usernames.clear();
}
