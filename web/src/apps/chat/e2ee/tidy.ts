// What's left of a chat's plain days once it is end to end (docs/build-notes/e2ee-built-D.md):
// its group name and photo sealed again by a member, and the old key copies
// the server held (e2e-conv.json, key wraps) deleted through the signed
// cleanup route. Safe to run again: sealed parts are skipped, and the
// cleanup deletes what is there. Used by the migration and, for chats that
// become end to end later, by ./runtime.
import { getEngine } from '@engine';
import { chatApi } from '../data/api';
import type { Conversation } from '../data/types';
import { sealPhoto } from './files';
import { chatSpaceOf, loadLib } from './lib';
import { sealTitle } from './messages';
import { isSealedValue } from './state';

export interface TidyResult {
  /** The chat is end to end (else nothing was done). */
  readonly e2e: boolean;
  /** The server's old key copies are gone. */
  readonly cleaned: boolean;
  /** The conversation as the server has it now, when a rename or photo changed it. */
  readonly conversation?: Conversation;
}

export const cleanupPath = (conversationId: string) => `/api/chat/e2ee/conversations/${encodeURIComponent(conversationId)}/cleanup`;

async function sealName(c: Conversation): Promise<Conversation | null> {
  if (c.kind !== 'group' || !c.title || isSealedValue(c.title)) return null;
  const sealed = await sealTitle(c.id, c.title);
  return (await chatApi.rename(c.id, sealed)).conversation;
}

async function sealGroupPhoto(c: Conversation): Promise<Conversation | null> {
  if (c.kind !== 'group' || !c.avatar_url || c.avatar_url.includes('e2e=1')) return null;
  const plain = await getEngine().http.get<Blob>(c.avatar_url, { expect: 'blob' });
  const { object, epoch } = await sealPhoto(c.id, plain);
  return (await chatApi.setAvatar(c.id, object, epoch)).conversation;
}

/** Seal what is still plain and drop the old key copies. `identity`: also the private part of the server-held identity backup. */
export async function tidyConversation(c: Conversation, options: { readonly identity?: boolean } = {}): Promise<TidyResult> {
  const space = await chatSpaceOf(c.id);
  await space.refresh().catch(() => undefined);
  if (!space.status.value.e2e) return { e2e: false, cleaned: false };
  let latest: Conversation | null = null;
  // Only some members may rename a group or change its photo: a refusal leaves it for them.
  latest = (await sealName(c).catch(() => null)) ?? latest;
  latest = (await sealGroupPhoto(latest ?? c).catch(() => null)) ?? latest;
  const lib = await loadLib();
  let cleaned = false;
  try {
    await lib.keysRequest('POST', cleanupPath(c.id), { identity: options.identity === true });
    cleaned = true;
  } catch {
    cleaned = false;
  }
  return { e2e: true, cleaned, ...(latest ? { conversation: latest } : {}) };
}
