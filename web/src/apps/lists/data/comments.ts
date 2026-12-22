// Comments on a line (docs/planner-api.md §4), Planner only. Read when the
// line's details open and again when the list's topic says they changed
// ({kind: 'comments', itemId}); written straight to the server (they aren't
// engine records). On an end-to-end list each body is sealed under its own
// id (comment:<id>, claimed from the server first) and opened here to show.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { commentField, listSpace } from '../e2ee/sealed';
import { namedIn, sealComment, sealCommentEdit } from '../e2ee/write';
import { LISTS_TOPIC, onLive } from './live';
import { isSealedList } from './store';

export interface CommentRecord {
  readonly id: string;
  readonly author: string;
  /** Plain, or sealed on an end-to-end list (open with commentText). */
  readonly body: string;
  readonly createdAt: string;
  readonly editedAt: string | null;
}

export const MAX_COMMENT = 8000;

const base = (listId: string) => `/api/next/lists/${encodeURIComponent(listId)}`;

function toComment(raw: unknown): CommentRecord | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const entry = raw as Record<string, unknown>;
  if (typeof entry['id'] !== 'string' || typeof entry['body'] !== 'string') return null;
  return {
    id: entry['id'],
    author: typeof entry['author'] === 'string' ? entry['author'] : '',
    body: entry['body'],
    createdAt: typeof entry['createdAt'] === 'string' ? entry['createdAt'] : '',
    editedAt: typeof entry['editedAt'] === 'string' && entry['editedAt'] ? entry['editedAt'] : null,
  };
}

export async function fetchComments(listId: string, itemId: string): Promise<CommentRecord[]> {
  const reply = await getEngine().http.get<{ comments?: unknown[] }>(`${base(listId)}/items/${encodeURIComponent(itemId)}/comments`);
  return (reply.comments ?? []).flatMap((raw) => toComment(raw) ?? []);
}

/** Claim an id for a sealed comment (the server notes who claimed it). */
async function claimComment(): Promise<string> {
  const reply = await getEngine().http.post<{ id: string }>('/api/next/lists/e2ee/claim', { kind: 'comment' });
  return reply.id;
}

export async function addComment(context: { readonly listId: string; readonly listTitle: string; readonly itemId: string }, body: string): Promise<CommentRecord | null> {
  const text = body.trim().slice(0, MAX_COMMENT);
  const sent = isSealedList(context.listId) ? await sealComment(context, text, claimComment) : { body: text, mentions: namedIn(text).mentions };
  const reply = await getEngine().http.post<unknown>(`${base(context.listId)}/items/${encodeURIComponent(context.itemId)}/comments`, sent);
  return toComment(reply);
}

export async function editComment(listId: string, comment: CommentRecord, body: string): Promise<CommentRecord | null> {
  const text = body.trim().slice(0, MAX_COMMENT);
  const sent = isSealedList(listId) ? await sealCommentEdit(listId, comment.id, text) : text;
  const reply = await getEngine().http.patch<unknown>(`${base(listId)}/comments/${encodeURIComponent(comment.id)}`, { body: sent });
  return toComment(reply) ?? { ...comment, body: sent, editedAt: new Date().toISOString() };
}

export async function deleteComment(listId: string, commentId: string): Promise<void> {
  await getEngine().http.del(`${base(listId)}/comments/${encodeURIComponent(commentId)}`);
}

/** Where a comment's sealed body opens: shown() takes these. */
export const commentSpace = (listId: string, commentId: string) => ({ space: listSpace(listId), field: commentField(commentId) });

export interface CommentsState {
  readonly comments: readonly CommentRecord[];
  readonly status: 'loading' | 'ready' | 'error';
  readonly reload: () => void;
  /** Show a change at once (the server's answer, or a removal). */
  readonly put: (comment: CommentRecord) => void;
  readonly drop: (id: string) => void;
}

/** A line's comments, kept current from the list's topic. */
export function useComments(listId: string, itemId: string): CommentsState {
  const [comments, setComments] = useState<readonly CommentRecord[]>([]);
  const [status, setStatus] = useState<CommentsState['status']>('loading');
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    fetchComments(listId, itemId).then(
      (found) => {
        if (!live) return;
        setComments(found);
        setStatus('ready');
      },
      () => live && setStatus('error'),
    );
    return () => {
      live = false;
    };
  }, [listId, itemId, round]);
  useEffect(
    () =>
      onLive((event) => {
        // live_state {topic: 'lists', accountId: <listId>, changed: {comments: <itemId>}} (aird/next/lists/comments.py).
        if (event === 'reconnected' || (event.topic === LISTS_TOPIC && event.accountId === listId && event.changed['comments'] === itemId)) setRound((count) => count + 1);
      }),
    [listId, itemId],
  );
  return {
    comments,
    status,
    reload: () => setRound((count) => count + 1),
    put: (comment) => setComments((current) => (current.some((entry) => entry.id === comment.id) ? current.map((entry) => (entry.id === comment.id ? comment : entry)) : [...current, comment])),
    drop: (id) => setComments((current) => current.filter((entry) => entry.id !== id)),
  };
}
