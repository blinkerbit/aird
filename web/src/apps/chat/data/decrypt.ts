// The one decrypt path, for the chat screen, the dock and list previews (the
// old dock had its own copy that fetched the key before every message and
// never retried). It decrypts first and only fetches or asks for the key when
// that fails; a bubble that showed text never goes blank again; failures are
// retried every 2.5 s for a while and whenever a member shares the key
// (chat_e2e_key_ready).
import { signal } from '@preact/signals';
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
  return Boolean(m.e2e) || isEnvelope(envelopeOf(m));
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
  if (!(await ready())) {
    apply(new Map(), todo, byId);
    return;
  }
  const first = await tryAll(conv.id, todo);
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
  apply(done, failed, byId);
  if (failed.length) {
    pending.set(conv.id, failed);
    askForKey(conv.id);
    scheduleRetry(conv);
  } else {
    pending.delete(conv.id);
    retries.delete(conv.id);
  }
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
