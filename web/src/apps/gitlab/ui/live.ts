// Comments on one file or folder, kept current while they are open.
//
// The server pushes comment_created / comment_updated / comment_deleted on
// /ws/file-comments?path=…, but that socket is fragile: the edge may not pass
// it, the hub lives in one server process of several, it is closed after ten
// idle minutes, and a server at its connection cap accepts the socket and then
// closes it with 1013. So the socket is a bonus, never relied on:
//  - our own posts, edits and deletes update the list from their answers;
//  - coming back to the tab (focus, visible again) reads the list again;
//  - the socket counts as joined only when the server says comments_ready, and
//    then the list is read again (events before joining, or while away, were
//    not pushed);
//  - reconnecting is ours, not the engine's (whose count of failures starts
//    over at every open, which the 1013 close follows): 1 s, 2 s … 30 s, and
//    1 to 5 minutes after a 1013; a socket that never joined is given up after
//    GIVE_UP_AFTER tries, and backoff only starts over once a joined socket
//    stayed up for STEADY_MS.
import { useEffect, useRef } from 'preact/hooks';
import { openSocket, SOCKET_AUTH_REFUSED, type Socket } from '@engine';
import { isRaw, toComment, type Comment } from '../data/api';

export type CommentEvent =
  | { readonly type: 'created' | 'updated'; readonly comment: Comment }
  | { readonly type: 'deleted'; readonly id: string };

/** Tries without ever joining before the socket is given up (the edge doesn't pass it, or the server is full). */
export const GIVE_UP_AFTER = 3;
/** Coming back to the tab reads the comments again at most this often. */
export const RESYNC_MS = 15_000;
/** The server had no room for another socket (it closes after accepting it). */
export const TRY_AGAIN_LATER = 1013;
/** A joined socket that stayed up this long starts the backoff over when it closes. */
export const STEADY_MS = 60_000;
const FIRST_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;
const BUSY_FIRST_DELAY_MS = 60_000;
const BUSY_MAX_DELAY_MS = 5 * 60_000;

/** How long to wait before try `failures` (1, 2, …) after a close with `code`: half fixed, half random. */
export function reconnectDelay(failures: number, code: number, random: () => number = Math.random): number {
  const busy = code === TRY_AGAIN_LATER;
  const first = busy ? BUSY_FIRST_DELAY_MS : FIRST_DELAY_MS;
  const full = Math.min(busy ? BUSY_MAX_DELAY_MS : MAX_DELAY_MS, first * 2 ** Math.min(Math.max(failures - 1, 0), 8));
  return Math.round(full / 2 + (random() * full) / 2);
}

/** The server's word that the socket has joined the file's comments. */
function isReady(frame: unknown): boolean {
  return isRaw(frame) && frame['type'] === 'comments_ready';
}

/** A server frame as an event, or null for frames that change nothing (comments_ready, error). */
export function toCommentEvent(frame: unknown): CommentEvent | null {
  if (!isRaw(frame)) return null;
  if (frame['type'] === 'comment_deleted') {
    return typeof frame['id'] === 'string' && frame['id'] ? { type: 'deleted', id: frame['id'] } : null;
  }
  if (frame['type'] !== 'comment_created' && frame['type'] !== 'comment_updated') return null;
  const comment = toComment(frame['comment']);
  if (!comment) return null;
  return { type: frame['type'] === 'comment_created' ? 'created' : 'updated', comment };
}

/** The list after an event: a new comment once (our own post may have added it already). */
export function applyCommentEvent(comments: readonly Comment[], event: CommentEvent): readonly Comment[] {
  if (event.type === 'deleted') return comments.filter((comment) => comment.id !== event.id);
  const at = comments.findIndex((comment) => comment.id === event.comment.id);
  if (at < 0) return [...comments, event.comment];
  return comments.map((comment, index) => (index === at ? event.comment : comment));
}

export interface LiveHandlers {
  readonly onEvent: (event: CommentEvent) => void;
  /** Read the whole list again: events may have been missed. */
  readonly onResync: () => void;
}

export function useLiveComments(path: string | null, handlers: LiveHandlers): void {
  const latest = useRef(handlers);
  latest.current = handlers;
  useEffect(() => {
    if (path === null) return;
    const url = `/ws/file-comments?${new URLSearchParams({ path }).toString()}`;
    let socket: Socket<never> | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    /** Closes since the last steady connection. */
    let failures = 0;
    let everJoined = false;
    /** When the current socket joined (null: it hasn't). */
    let joinedAt: number | null = null;
    let lastSync = Date.now();

    const resync = () => {
      lastSync = Date.now();
      latest.current.onResync();
    };

    const closed = (code: number) => {
      socket = null;
      if (stopped || code === SOCKET_AUTH_REFUSED) return;
      if (joinedAt !== null && Date.now() - joinedAt >= STEADY_MS) failures = 0;
      joinedAt = null;
      failures += 1;
      if (!everJoined && failures >= GIVE_UP_AFTER) return;
      timer = setTimeout(connect, reconnectDelay(failures, code));
    };

    function connect() {
      timer = undefined;
      // One-shot: the engine's own retry would start over at every open (see the top).
      socket = openSocket<unknown, never>(url, {
        retry: false,
        onMessage: (frame) => {
          if (isReady(frame)) {
            joinedAt = Date.now();
            everJoined = true;
            resync();
            return;
          }
          const event = toCommentEvent(frame);
          if (event) latest.current.onEvent(event);
        },
        onClose: (info) => closed(info.code),
      });
    }

    const onBack = () => {
      if (document.visibilityState === 'hidden' || Date.now() - lastSync < RESYNC_MS) return;
      resync();
    };
    const onOnline = () => {
      if (timer === undefined || stopped) return;
      clearTimeout(timer);
      connect();
    };
    connect();
    globalThis.addEventListener('focus', onBack);
    globalThis.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onBack);
    return () => {
      stopped = true;
      clearTimeout(timer);
      socket?.close();
      globalThis.removeEventListener('focus', onBack);
      globalThis.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onBack);
    };
  }, [path]);
}
