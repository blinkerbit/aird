// End-to-end chat on every page, for people whose 'e2ee' flag is on (started
// by ../always/runtime). It registers the old chat key as epoch 0's source,
// opens sealed group names and photos as the list loads, tries messages
// again once this device's keys open, tidies chats that became end to end
// (./tidy), seals their old readable messages (./seal-history), walks older
// history into search (./search), and lets Secure Chat sign with this
// device's key (./secure).
import { effect } from '@preact/signals';
import { chatApi } from '../data/api';
import { retryAllFailures } from '../data/decrypt';
import { conversation, conversations, listStatus, patchConversation, upsertConversation } from '../data/store';
import type { Conversation, Message } from '../data/types';
import { openPhoto } from './files';
import { chatSpaceOf, loadLib } from './lib';
import { registerLegacySource } from './legacy';
import { openTitle } from './messages';
import { realDeps, sealHistory } from './seal-history';
import { hookSecureChat } from './secure';
import { walkHistory } from './search';
import { isE2EChat, isSealedValue, isV2Message, keysState, photos, titles } from './state';
import { noteTidied, tidied } from './tidied';
import { dropOldStore, keepOldStore, oldStoreGone } from './old-store';
import { tidyConversation } from './tidy';

/** Wait after start before tidying and walking history (the page settles first). */
const SETTLE_MS = 15_000;

async function openNames(list: readonly Conversation[]): Promise<void> {
  for (const c of list) {
    if (isSealedValue(c.title) && !titles.value.has(c.title)) await openTitle(c.id, c.title);
    if (c.avatar_url.includes('e2e=1') && !photos.value.has(c.avatar_url)) {
      try {
        const url = await openPhoto(c.id, c.avatar_url);
        photos.value = new Map(photos.value).set(c.avatar_url, url);
      } catch {
        // Shown as initials until the key is here.
      }
    }
  }
}

/**
 * Every chat of the person is end to end and tidied (their old keys are in
 * the chats' keyrings, the server's copies gone): the old engine's store in
 * this browser goes. A plain chat again (someone new who isn't on) keeps it.
 */
export async function settleOldStore(user: string): Promise<void> {
  if (keysState.peek() !== 'on' || listStatus.peek() !== 'ready') return;
  const done = tidied();
  const moved = conversations.peek().every((c) => isE2EChat(c) && done.has(c.id));
  if (moved) {
    if (!oldStoreGone(user)) await dropOldStore(user);
  } else if (oldStoreGone(user)) {
    keepOldStore();
  }
}

async function tidyAll(signal: AbortSignal): Promise<void> {
  const done = tidied();
  for (const c of conversations.value) {
    if (signal.aborted) return;
    if (!isE2EChat(c) || done.has(c.id)) continue;
    const result = await tidyConversation(c).catch(() => null);
    if (result?.conversation) upsertConversation(result.conversation);
    if (result?.cleaned) noteTidied(c.id);
  }
}

/** One page of history for the search walk (oldest first). */
async function page(conversationId: string, before: string | null): Promise<readonly Message[]> {
  const answer = await chatApi.messages(conversationId, before ? { before_id: before, limit: 50 } : { limit: 50 });
  return answer.messages;
}

/** Open a page for search only (not kept in the screen's memory). */
async function openPage(conversationId: string, list: readonly Message[]): Promise<void> {
  const read = await import('./read');
  const name = conversation(conversationId)?.title ?? '';
  const title = isSealedValue(name) ? (titles.value.get(name) ?? '') : name;
  await read.indexOnly(list.filter(isV2Message), list.filter((m) => !isV2Message(m)), title);
}

/** Start; returns the stop. */
export function startE2EEChat(user: string): () => void {
  const control = new AbortController();
  const stops: (() => void)[] = [hookSecureChat(), () => control.abort()];
  /** Keep a stop for later, or stop now when already stopped. */
  const keep = (stop: () => void): void => {
    if (control.signal.aborted) stop();
    else stops.push(stop);
  };
  void (async () => {
    await loadLib();
    await registerLegacySource(user);
    keep(
      effect(() => {
        const state = keysState.value;
        const list = conversations.value;
        if (state !== 'on' || listStatus.value !== 'ready') return;
        void openNames(list);
      }),
    );
    let wasOn = keysState.peek() === 'on';
    keep(
      keysState.subscribe((state) => {
        const on = state === 'on';
        if (on && !wasOn) retryAllFailures((id) => conversation(id)?.members ?? []);
        wasOn = on;
      }),
    );
    // A plain write the server took back over the socket: the chat is end to end now.
    const { chatSocket } = await import('@lib/legacy/chat/socket');
    keep(
      chatSocket().subscribe((frame) => {
        const id = frame['conversation_id'];
        if (frame.type !== 'error' || frame['message'] !== 'plain_rejected' || typeof id !== 'string') return;
        patchConversation(id, { e2ee: 'e2e' });
        void chatSpaceOf(id)
          .then((space) => space.refresh())
          .catch(() => undefined);
      }),
    );
    const timer = setTimeout(() => {
      if (control.signal.aborted || keysState.peek() !== 'on') return;
      void tidyAll(control.signal)
        .then(async () => {
          await settleOldStore(user);
          const ids = conversations.peek().filter(isE2EChat).map((c) => c.id);
          // What the server could still read of their plain days goes first; search comes after.
          await sealHistory(ids, await realDeps(user), control.signal).catch(() => undefined);
          return walkHistory(ids, { page, open: openPage }, control.signal);
        })
        .catch(() => undefined);
    }, SETTLE_MS);
    keep(() => clearTimeout(timer));
  })().catch(() => undefined);
  return () => {
    for (const stop of stops.splice(0)) stop();
  };
}
