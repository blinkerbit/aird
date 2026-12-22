// The old chat engine's database in this browser (aird/static/js/chat-e2e.js:
// its P-256 key and the conversation keys it kept). Like lib/e2ee with its own
// store, the wrapper of the engine that owns it is what deletes it; when to is
// chat's call (apps/chat/e2ee/old-store).
import { deleteDB } from 'idb';

export const OLD_CHAT_DB = 'aird-chat-e2e';

/**
 * Delete it. Resolves once deleted, or at once when an open tab (this one
 * included: the old engine never closes it) holds it: the browser deletes it
 * when that closes. Never rejects.
 */
export function deleteOldChatStore(): Promise<void> {
  return new Promise<void>((resolve) => {
    deleteDB(OLD_CHAT_DB, { blocked: () => resolve() }).then(
      () => resolve(),
      () => resolve(),
    );
  });
}
