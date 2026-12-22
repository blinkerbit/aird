// Aird Meet from Calendar (docs/meetings-api.md): a meeting room for the event
// being edited ("Add Aird Meet"), and, once an event that holds an Aird Meet
// link is saved or deleted, telling the server so the meeting follows the
// event (its times, or that it is gone). Meet is another section, so this
// talks to the server on its own.
import { signal } from '@preact/signals';
import type { ChangeHandle } from '@engine';
import { getEngine, isEngineError } from '@engine';

/** Meet answered 403 or 404: it isn't there for this person, so Calendar stops offering it. */
export const meetMissing = signal(false);

/**
 * The address meeting links use: the hosting's own domains (*.provider.test)
 * hand out the public one, as Meet does.
 */
export function meetOrigin(place: Pick<Location, 'hostname' | 'origin'> = globalThis.location): string {
  return place.hostname.toLowerCase().endsWith('.provider.test') ? 'https://example.net' : place.origin;
}

const MEET_PATH = /^\/meet\/([^/]+)\/?$/;

/** The short name in an Aird Meet link (https://<this site>/meet/<name>), or null for any other link. */
export function airdMeetSlug(link: string | null | undefined): string | null {
  const text = link?.trim();
  if (!text) return null;
  try {
    const url = new URL(text);
    if (url.origin !== globalThis.location.origin && url.origin !== meetOrigin()) return null;
    const name = MEET_PATH.exec(url.pathname)?.[1];
    return name ? decodeURIComponent(name) : null;
  } catch {
    return null;
  }
}

const utc = (ms: number): string => new Date(ms).toISOString();

/**
 * A new meeting room for an event not saved yet; resolves with its join link.
 * Until the event is saved and synced, the room lasts until 6 hours after `end`.
 */
export async function addMeet(title: string, start: number, end: number): Promise<string> {
  try {
    const reply = await getEngine().http.post<unknown>('/api/meet', { title, visibility: 'public', starts_at: utc(start), ends_at: utc(end), for_calendar: true });
    const raw = typeof reply === 'object' && reply !== null ? (reply as Record<string, unknown>) : {};
    const path = typeof raw['join_path'] === 'string' ? raw['join_path'] : '';
    const slug = typeof raw['slug'] === 'string' ? raw['slug'] : '';
    const where = path || (slug ? `/meet/${encodeURIComponent(slug)}` : '');
    if (!where) throw new Error('no join link');
    return meetOrigin() + where;
  } catch (error) {
    if (isEngineError(error, 'forbidden') || isEngineError(error, 'not_found')) meetMissing.value = true;
    throw error;
  }
}

/**
 * Once the changes reached the server, line the meeting in `link` up with its
 * event (`uid`): the server reads the event and takes its times, or deletes
 * the meeting when the event is gone. Nothing is shown: a failure is logged,
 * and the server checks every such meeting every 10 minutes anyway.
 */
export function syncMeetAfter(handles: readonly ChangeHandle[], link: string | null | undefined, uid: string | null | undefined): void {
  const slug = airdMeetSlug(link);
  if (!slug || !handles.length) return;
  void Promise.all(handles.map((handle) => handle.done))
    .then(() => getEngine().http.post('/api/meet/sync', uid ? { slug, uid } : { slug }))
    .catch((error: unknown) => {
      // Undone before it was sent: nothing changed.
      if (isEngineError(error, 'aborted')) return;
      console.warn('Calendar: lining up the Aird Meet meeting with its event failed', error);
    });
}
