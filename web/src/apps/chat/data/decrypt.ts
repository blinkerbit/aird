// The one decrypt path, for the chat screen, the dock and list previews (the
// old dock had its own copy that fetched the key before every message and
// never retried). It decrypts first and only fetches or asks for the key when
// that fails; a bubble that showed text never goes blank again; failures are
// retried every 2.5 s for a while and whenever a member shares the key
// (chat_e2e_key_ready).
//
// End-to-end chats (docs/build-notes/e2ee-built-D.md): version 2 messages open with the
// chat space's keys (../e2ee/read, loaded only when there are some), and old
// version 1 messages this browser has no key for open through epoch 0.
import { signal } from '@preact/signals';
import { e2eeFlag, isSealedValue, isV2, isV2Message, reactions } from '../e2ee/state';
import { keepOldStore, oldStoreGone } from '../e2ee/old-store';
import {
  decryptText,
  e2eSupported,
  ensureConversationKey,
  initE2E,
  isEnvelope,
  requestKeyShare,
} from '@lib/legacy/chat/e2e';
import type { Conversation, Member, Message } from './types';

export type TextState = 'plain' | 'ok' | 'waiting' | 'failed';

export interface ShownText {
  /** The body (formatted HTML subset or plain text), '' while unknown. */
  readonly body: string;
  readonly state: TextState;
  /** edited_at or created_at of the version shown. */
  readonly stamp: string;
}

export interface ConvKeyInfo {
  readonly id: string;
  readonly members: readonly Member[];
}

/** Decrypted bodies by message id. */
export const texts = signal<ReadonlyMap<string, ShownText>>(new Map());
/** Decrypted list previews by conversation id. */
export const previews = signal<ReadonlyMap<string, { readonly stamp: string; readonly text: string }>>(new Map());

const RETRY_MS = 2500;
const RETRY_TIMES = 6;
const SHARE_EVERY_MS = 10_000;

const retries = new Map<string, { timer: ReturnType<typeof setTimeout> | null; left: number }>();
const pending = new Map<string, Message[]>();
const lastShareAsk = new Map<string, number>();
let me = '';

/** Who is signed in (the E2E identity is per person). */
export function setDecryptUser(username: string): void {
  me = username;
}

const stampOf = (m: Message): string => m.edited_at ?? m.created_at;

export function envelopeOf(m: Message): unknown {
  return m.metadata?.e2e ?? null;
}

export function isEncrypted(m: Message): boolean {
  return Boolean(m.e2e) || isEnvelope(envelopeOf(m)) || isV2(envelopeOf(m));
}

/** The conversation's name for search entries, and whether it is end to end; set by the store (avoids importing it here). */
let nameOf = (_conversationId: string): string => '';
let endToEnd = (_conversationId: string): boolean => false;

export function setConversationNamer(namer: (conversationId: string) => string, isE2E: (conversationId: string) => boolean): void {
  nameOf = namer;
  endToEnd = isE2E;
}

/** What to show for a message now. */
export function textOf(m: Message, map: ReadonlyMap<string, ShownText> = texts.value): ShownText {
  if (!isEncrypted(m)) return { body: m.body ?? '', state: 'plain', stamp: stampOf(m) };
  return map.get(m.id) ?? { body: '', state: 'waiting', stamp: '' };
}

export function acceptedMembers(members: readonly Member[]): string[] {
  return members.filter((member) => member.accepted !== 0).map((member) => member.username);
}

async function ready(): Promise<boolean> {
  if (!e2eSupported() || !me) return false;
  try {
    await initE2E(me);
    return true;
  } catch {
    return false;
  }
}

function askForKey(convId: string): void {
  const now = Date.now();
  if (now - (lastShareAsk.get(convId) ?? 0) < SHARE_EVERY_MS) return;
  lastShareAsk.set(convId, now);
  requestKeyShare(convId);
}

async function tryAll(convId: string, list: readonly Message[]): Promise<{ done: Map<string, string>; failed: Message[] }> {
  const done = new Map<string, string>();
  const failed: Message[] = [];
  for (const m of list) {
    try {
      done.set(m.id, await decryptText(convId, envelopeOf(m)));
    } catch {
      failed.push(m);
    }
  }
  return { done, failed };
}

function apply(results: Map<string, string>, failed: readonly Message[], byId: ReadonlyMap<string, Message>): void {
  if (!results.size && !failed.length) return;
  const next = new Map(texts.value);
  for (const [id, body] of results) {
    const m = byId.get(id);
    if (m) next.set(id, { body, state: 'ok', stamp: stampOf(m) });
  }
  for (const m of failed) {
    const had = next.get(m.id);
    // Keep text that already showed (an older version); only mark it.
    next.set(m.id, had?.body ? { ...had, state: had.state === 'ok' ? 'ok' : 'failed' } : { body: '', state: 'failed', stamp: '' });
  }
  texts.value = next;
}

function scheduleRetry(conv: ConvKeyInfo): void {
  const entry = retries.get(conv.id) ?? { timer: null, left: RETRY_TIMES };
  retries.set(conv.id, entry);
  if (entry.timer || entry.left <= 0) return;
  entry.left -= 1;
  entry.timer = setTimeout(() => {
    entry.timer = null;
    const list = pending.get(conv.id) ?? [];
    if (list.length) void decryptMessages(conv, list, { retrying: true });
  }, RETRY_MS);
}

/** Decrypt what isn't shown yet (or changed since). Safe to call often. */
export async function decryptMessages(
  conv: ConvKeyInfo,
  messages: readonly Message[],
  options: { readonly retrying?: boolean } = {},
): Promise<void> {
  openSealedReactions(messages);
  const map = texts.value;
  const todo = messages.filter((m) => {
    if (!isEncrypted(m)) return false;
    const have = map.get(m.id);
    if (!have) return true;
    if (have.stamp !== stampOf(m)) return true;
    return have.state === 'failed' && options.retrying === true;
  });
  if (!todo.length) return;
  const byId = new Map(todo.map((m) => [m.id, m]));
  const sealed = todo.filter(isV2Message);
  const old = sealed.length ? todo.filter((m) => !isV2Message(m)) : todo;
  const v2 = sealed.length ? await openSealed(sealed) : { done: new Map<string, string>(), failed: [] as Message[] };
  if (!old.length) {
    finish(conv, v2.done, v2.failed, byId);
    return;
  }
  const v1 = await openVersion1(conv, old);
  if (!v1) {
    apply(v2.done, [...v2.failed, ...old], byId);
    return;
  }
  finish(conv, new Map([...v2.done, ...v1.done]), [...v2.failed, ...v1.failed], byId);
}

/** Version 1 messages; null when the old engine can't start here. */
async function openVersion1(conv: ConvKeyInfo, old: readonly Message[]): Promise<{ done: Map<string, string>; failed: Message[] } | null> {
  if (e2eeFlag() && oldStoreGone(me)) {
    // The old store is gone (../e2ee/old-store): an end-to-end chat's old messages open through its epoch 0 only.
    if (endToEnd(conv.id)) return openViaEpoch0(conv, old);
    // A plain chat: the old engine is needed again.
    keepOldStore();
  }
  if (!(await ready())) return null;
  return openOld(conv, old);
}

async function openViaEpoch0(conv: ConvKeyInfo, old: readonly Message[]): Promise<{ done: Map<string, string>; failed: Message[] }> {
  const read = await import('../e2ee/read');
  const v1 = await read.openV1(old, nameOf).catch(() => ({ done: new Map<string, string>(), failed: [...old] }));
  for (const m of old) {
    const body = v1.done.get(m.id);
    if (body !== undefined) read.noteOpenedV1(m, body, nameOf(conv.id));
  }
  return v1;
}

/** Version 2 messages (end-to-end chats), opened with the chat space's keys. */
async function openSealed(sealed: readonly Message[]): Promise<{ done: Map<string, string>; failed: Message[] }> {
  const read = await import('../e2ee/read');
  return read.openV2(sealed, nameOf);
}

/**
 * Sealed reactions (end-to-end chats) on any message: version 2 ones and old
 * plain or version 1 ones alike, and those that arrive live (chat_reaction).
 * Each sealed value is opened once; until then it shows as a lock.
 */
export function openSealedReactions(messages: readonly Message[]): void {
  const known = reactions.value;
  const list = messages.filter((m) => (m.reactions ?? []).some((r) => isSealedValue(r.emoji) && !known.has(r.emoji)));
  if (!list.length) return;
  void import('../e2ee/read').then((read) => read.openAllReactions(list)).catch(() => undefined);
}

/** Old messages, with this browser's key; then through epoch 0 when the chat is end to end now. */
async function openOld(conv: ConvKeyInfo, old: readonly Message[]): Promise<{ done: Map<string, string>; failed: Message[] }> {
  const first = await tryAll(conv.id, old);
  const done = first.done;
  let failed = first.failed;
  if (failed.length) {
    // The key may be missing here or have changed: fetch it (and share it), then try again.
    try {
      await ensureConversationKey(conv.id, acceptedMembers(conv.members));
    } catch {
      /* no key yet */
    }
    const second = await tryAll(conv.id, failed);
    for (const [id, body] of second.done) done.set(id, body);
    failed = second.failed;
  }
  if (!e2eeFlag()) return { done, failed };
  const read = await import('../e2ee/read');
  if (failed.length) {
    // Not here, but the chat may be end to end now: its epoch 0 holds the old key.
    const viaSpace = await read.openV1(failed, nameOf).catch(() => ({ done: new Map<string, string>(), failed }));
    for (const [id, body] of viaSpace.done) done.set(id, body);
    failed = viaSpace.failed;
  }
  if (endToEnd(conv.id)) {
    // Old messages of an end-to-end chat go to this device's search too.
    for (const m of old) {
      const body = done.get(m.id);
      if (body !== undefined) read.noteOpenedV1(m, body, nameOf(conv.id));
    }
  }
  return { done, failed };
}

function finish(conv: ConvKeyInfo, done: Map<string, string>, failed: Message[], byId: ReadonlyMap<string, Message>): void {
  apply(done, failed, byId);
  if (failed.length) {
    pending.set(conv.id, failed);
    // Members' browsers share only the old key; version 2 keys come from the keys service.
    if (failed.some((m) => !isV2Message(m))) askForKey(conv.id);
    scheduleRetry(conv);
  } else {
    pending.delete(conv.id);
    retries.delete(conv.id);
  }
}

/** Keys arrived on this device (lib/e2ee unlocked, a grant): try every conversation's failures again. */
export function retryAllFailures(members: (convId: string) => readonly Member[]): void {
  for (const convId of [...pending.keys()]) keyArrived({ id: convId, members: members(convId) });
}

/** A member shared the key: try this conversation's failures again (fresh retry budget). */
export function keyArrived(conv: ConvKeyInfo): void {
  const entry = retries.get(conv.id);
  if (entry?.timer) clearTimeout(entry.timer);
  retries.delete(conv.id);
  const list = pending.get(conv.id) ?? [];
  if (list.length) void decryptMessages(conv, list, { retrying: true });
}

/** Whether this conversation has messages that could not be decrypted yet. */
export function hasFailures(convId: string): boolean {
  return (pending.get(convId)?.length ?? 0) > 0;
}

/** Drop a cached list preview so the next one is read again. */
export function clearPreview(convId: string): void {
  if (!previews.value.has(convId)) return;
  const next = new Map(previews.value);
  next.delete(convId);
  previews.value = next;
}

/** Decrypt the list preview of an encrypted last message. */
export async function decryptPreview(conv: Conversation): Promise<void> {
  if (isV2(conv.last_e2e)) {
    const have = previews.value.get(conv.id);
    if (have?.stamp === conv.updated_at) return;
    const read = await import('../e2ee/read');
    const text = await read.openPreview(conv.id, conv.last_e2e).catch(() => null);
    if (text !== null) previews.value = new Map(previews.value).set(conv.id, { stamp: conv.updated_at, text });
    return;
  }
  if (!isEnvelope(conv.last_e2e)) return;
  const have = previews.value.get(conv.id);
  if (have?.stamp === conv.updated_at) return;
  if (!(await ready())) return;
  let text: string | null = null;
  try {
    text = await decryptText(conv.id, conv.last_e2e);
  } catch {
    try {
      await ensureConversationKey(conv.id, acceptedMembers(conv.members));
      text = await decryptText(conv.id, conv.last_e2e);
    } catch {
      text = null;
    }
  }
  if (text === null) return;
  previews.value = new Map(previews.value).set(conv.id, { stamp: conv.updated_at, text });
}

/** Remember a body I just sent, so my own echo shows at once. */
export function rememberSent(m: Message, body: string): void {
  if (!isEncrypted(m)) return;
  texts.value = new Map(texts.value).set(m.id, { body, state: 'ok', stamp: stampOf(m) });
}
