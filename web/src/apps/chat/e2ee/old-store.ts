// The old chat engine's store in this browser (IndexedDB 'aird-chat-e2e',
// aird/static/js/chat-e2e.js: its P-256 key and the conversation keys it
// kept), once it is no longer needed (docs/build-notes/e2ee-built-D.md "Wave 4").
//
// When every one of the person's chats is end to end, their old keys are in
// the chats' keyrings (epoch 0, sealed inside epoch 1 when each chat moved)
// and the server no longer holds copies: ./runtime marks the store gone and
// deletes it. While the mark is there the old engine isn't started (the
// always-on layer skips it, old version 1 messages open through epoch 0), so
// nothing makes the store again; a plain chat that needs the old engine
// (a new chat with someone who isn't on yet) takes the mark away.
//
// Signing out, or this device being removed, deletes it too (./lib sees the
// keys go), and marks it so the next start deletes it before anything opens
// it, in case another tab still held it open.
import { deleteOldChatStore, OLD_CHAT_DB } from '@lib/legacy/chat/old-store';
import { readStored, removeStored, writeStored } from '@lib/storage';

export const OLD_DB = OLD_CHAT_DB;
const KEY = 'aird.chat.e2ee.oldStoreGone';

/** The old store is gone for this person here (they are on, and nothing needs the old engine). */
export function oldStoreGone(user: string): boolean {
  return !!user && readStored<string>(KEY, 'local') === user;
}

/** Delete the old store; resolves when deleted, or when an open tab holds it (the browser deletes it once that closes). Never rejects. */
export function deleteOldStore(): Promise<void> {
  return deleteOldChatStore();
}

/** Mark the old store gone for `user` and delete it. */
export function dropOldStore(user: string): Promise<void> {
  if (!user) return Promise.resolve();
  writeStored(KEY, user, 'local');
  return deleteOldStore();
}

/** A plain chat needs the old engine again: it may make its store. */
export function keepOldStore(): void {
  if (readStored<string>(KEY, 'local') !== undefined) removeStored(KEY, 'local');
}
