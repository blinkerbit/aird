// The old chat key as epoch 0 (docs/e2ee-format.md §6.4). When a chat's space
// becomes end to end, the device that makes epoch 1 seals the old 32-byte
// conversation key inside it (lib/e2ee asks the source registered here), so
// every member, on any device, still opens the old {v:1, iv, ct} messages.
//
// The key comes from this browser's old engine (IndexedDB 'aird-chat-e2e'),
// or from the server while the chat is still plain (it served it before).
import { ensureConversationKey, initE2E, rawConversationKey } from '@lib/legacy/chat/e2e';
import { acceptedMembers } from '../data/decrypt';
import { conversation } from '../data/store';
import { chatSpaceOf, loadLib } from './lib';
import { keepOldStore } from './old-store';

let registered = false;
let user = '';

/**
 * The old key of `chat:<id>` (a chat that never had one gets one made now, as
 * the old engine does). Throws when it can't be had, so epoch 1 waits rather
 * than leave the old messages without their key.
 */
export async function legacyKeyOf(spaceId: string): Promise<Uint8Array> {
  const conversationId = spaceId.replace(/^chat:/, '');
  if (!conversationId || !user) throw new Error('chat: the old key is not reachable yet');
  // A chat moving to end to end now still needs the old engine.
  keepOldStore();
  await initE2E(user);
  const have = await rawConversationKey(conversationId);
  if (have) return have;
  await ensureConversationKey(conversationId, acceptedMembers(conversation(conversationId)?.members ?? []));
  const made = await rawConversationKey(conversationId);
  if (!made) throw new Error('chat: the old key is not on this device');
  return made;
}

/** Register chat's legacy key source with lib/e2ee (once per page; lib/e2ee waits for it before epoch 1). */
export async function registerLegacySource(username: string): Promise<void> {
  if (username) user = username;
  if (registered || !user) return;
  const lib = await loadLib();
  lib.setLegacyKeySource('chat', legacyKeyOf);
  registered = true;
}

/** Open an old message through the space's epoch 0 (any device of a member, once the chat is end to end). */
export async function openLegacy(conversationId: string, envelope: { readonly iv: string; readonly ct: string }): Promise<string> {
  const space = await chatSpaceOf(conversationId);
  return space.openLegacy(envelope);
}

/** Tests. */
export function forgetLegacy(): void {
  registered = false;
  user = '';
}
