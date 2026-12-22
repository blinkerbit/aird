// Live frames as the page sees them. The engine follows the topics (the lists
// source asks for 'lists' and, for the reader's index, 'notifications') and
// syncs its records; screens that fetch plain JSON (activity, unseen counts)
// listen to the same frames on the page's one socket here.
import { chatSocket } from '@lib/legacy/chat/socket';

export const LISTS_TOPIC = 'lists';
export const NOTIFICATIONS_TOPIC = 'notifications';

export interface StateFrame {
  readonly topic: string;
  readonly accountId: string | null;
  readonly changed: Readonly<Record<string, unknown>>;
  /** Who made the change, when the server says (a username, a list of them, or item id to username). */
  readonly by: readonly string[] | null;
}

/** A live_state frame, or 'reconnected' once the socket is back after being lost (anything may have changed). */
export type LiveEvent = StateFrame | 'reconnected';

function whoOf(value: unknown): readonly string[] | null {
  if (typeof value === 'string') return value ? [value] : null;
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string');
  if (typeof value === 'object' && value !== null) return Object.values(value).filter((entry): entry is string => typeof entry === 'string');
  return null;
}

/** Every live_state frame on the page's socket (and reconnects). Returns the unsubscribe. */
export function onLive(listener: (event: LiveEvent) => void): () => void {
  let lost = false;
  return chatSocket().subscribe((frame) => {
    if (frame.type === 'chat_ws_close') {
      lost = true;
      return;
    }
    if (frame.type === 'chat_ws_open') {
      if (lost) listener('reconnected');
      lost = false;
      return;
    }
    if (frame.type !== 'live_state' || typeof frame['topic'] !== 'string') return;
    const changed = frame['changed'];
    const accountId = frame['accountId'];
    listener({
      topic: frame['topic'],
      accountId: typeof accountId === 'string' ? accountId : null,
      changed: typeof changed === 'object' && changed !== null ? (changed as Record<string, unknown>) : {},
      by: whoOf(frame['by']),
    });
  });
}

/** Whether a frame says this list's items changed. */
export function isListChange(event: StateFrame, listId: string): boolean {
  return event.topic === LISTS_TOPIC && event.accountId === listId && 'ListItem' in event.changed;
}

/** Whether a frame says your unseen list counts changed. */
export function isUnreadChange(event: StateFrame): boolean {
  return event.topic === NOTIFICATIONS_TOPIC && 'ListUnread' in event.changed;
}
