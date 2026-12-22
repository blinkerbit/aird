// What every open list and the bell share: the unread count (the nav badge)
// and a tick that moves each time the server says your notifications changed.
//
// The server sends `live_state` frames on topic 'notifications' with
// `changed.Notification` (docs/blinks-notifications-api.md, "Live updates").
// They carry no data, so a client fetches again, debounced. The engine
// subscribes the page's socket to a source's topics once the page has used
// that source: followTopic() opens an empty watch on ours (./../source.ts)
// for exactly that.
import { signal } from '@preact/signals';
import { getEngine } from '@engine';
import { setBadge } from '@shell';
import { chatSocket, type ChatFrame } from '@lib/legacy/chat/socket';
import { fetchUnread } from './api';

/** The nav badge's live topic (manifest nav.badge). */
export const BADGE = 'notifications';
export const TOPIC = 'notifications';
export const LIVE_DEBOUNCE_MS = 500;

/** Unread items, as the server last said. */
export const unread = signal(0);
/** Bumped (debounced) when the server says notifications changed: open lists fetch their first page again. */
export const changes = signal(0);

export function setUnread(count: number): void {
  const next = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  unread.value = next;
  setBadge(BADGE, next);
}

export async function refreshUnread(): Promise<void> {
  try {
    setUnread(await fetchUnread());
  } catch {
    // Signed out or offline: keep the last count.
  }
}

/** A frame saying your notifications (or their unread count) changed. */
export function isNotificationFrame(frame: ChatFrame): boolean {
  if (frame.type !== 'live_state' || frame['topic'] !== TOPIC) return false;
  const changed = frame['changed'];
  return typeof changed === 'object' && changed !== null && Object.hasOwn(changed, 'Notification');
}

/**
 * Calls `onChange` once things settle after each notifications frame, and
 * after the socket comes back from a drop (frames may have been missed).
 */
export function followLive(onChange: () => void, delayMs = LIVE_DEBOUNCE_MS): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lost = false;
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      onChange();
    }, delayMs);
  };
  const stop = chatSocket().subscribe((frame) => {
    if (frame.type === 'chat_ws_close') {
      lost = true;
      return;
    }
    if (frame.type === 'chat_ws_open') {
      if (lost) soon();
      lost = false;
      return;
    }
    if (isNotificationFrame(frame)) soon();
  });
  return () => {
    stop();
    clearTimeout(timer);
  };
}

/** Asks the engine to follow topic 'notifications' on this page's socket (see the top of this file). */
export function followTopic(): void {
  try {
    getEngine().watch({ source: 'notifications', account: 'me', type: 'Notification' }, []).close();
  } catch {
    // No engine on this page (yet): nothing to subscribe through.
  }
}
