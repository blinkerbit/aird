// Comments on one file or folder, kept current while they are open.
//
// The server pushes comment_created / comment_updated / comment_deleted on
// /ws/file-comments?path=…, but that socket is fragile: the edge may not pass
// it, the hub lives in one server process of several, and it is closed after
// ten idle minutes. So the socket is a bonus, never relied on:
//  - our own posts, edits and deletes update the list from their answers;
//  - coming back to the tab (focus, visible again) reads the list again;
//  - after the socket reconnects, the list is read again (events may be lost);
//  - a socket that fails GIVE_UP_AFTER times without ever opening (the edge
//    doesn't pass it) is given up; one that opened once keeps reconnecting.
import { useEffect, useRef } from 'preact/hooks';
import { openSocket } from '@engine';
import { isRaw, toComment, type Comment } from '../data/api';

export type CommentEvent =
  | { readonly type: 'created' | 'updated'; readonly comment: Comment }
  | { readonly type: 'deleted'; readonly id: string };

/** Closes in a row without an open in between before the socket is given up. */
export const GIVE_UP_AFTER = 3;
/** Coming back to the tab reads the comments again at most this often. */
export const RESYNC_MS = 15_000;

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
    let opened = false;
    let closes = 0;
    let lastSync = Date.now();
    const resync = () => {
      lastSync = Date.now();
      latest.current.onResync();
    };
    const socket = openSocket<unknown, never>(`/ws/file-comments?${new URLSearchParams({ path }).toString()}`, {
      onOpen: () => {
        // Back after a drop: what happened meanwhile wasn't pushed.
        if (opened) resync();
        opened = true;
      },
      onMessage: (frame) => {
        const event = toCommentEvent(frame);
        if (event) latest.current.onEvent(event);
      },
      onClose: (info) => {
        if (!info.retrying || opened) return;
        closes += 1;
        // After onClose returns the engine schedules the retry; closing then cancels it.
        if (closes >= GIVE_UP_AFTER) queueMicrotask(() => socket.close());
      },
    });
    const onBack = () => {
      if (document.visibilityState === 'hidden' || Date.now() - lastSync < RESYNC_MS) return;
      resync();
    };
    globalThis.addEventListener('focus', onBack);
    document.addEventListener('visibilitychange', onBack);
    return () => {
      socket.close();
      globalThis.removeEventListener('focus', onBack);
      document.removeEventListener('visibilitychange', onBack);
    };
  }, [path]);
}
