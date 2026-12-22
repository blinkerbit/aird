// How chat's one send path (data/send.ts) seals for an end-to-end chat:
// whether this conversation takes version 2 now, and the sealed message and
// push for a text, an edit or files (docs/build-notes/e2ee-built-D.md).
import type { Conversation, Message } from '../data/types';
import { chatSpaceOf, loadLib } from './lib';
import { registerLegacySource } from './legacy';
import { openedFor, openMessage, sealMessage, sealPush } from './messages';
import { e2eeFlag, isE2EChat, isV2Message, keysState, type MessagePayload, type SealedFile, type V2Meta } from './state';

/** Why an end-to-end send can't go from this device (the bubble says so). */
export class LockedChat extends Error {
  constructor(readonly reason: 'locked' | 'off' | 'no_key') {
    super(reason === 'off' ? 'Turn on end-to-end encryption to write here.' : 'This chat needs your keys on this device.');
    this.name = 'LockedChat';
  }
}

/** A lib/e2ee "no keys here" error as LockedChat; anything else as it is. */
function lockedFrom(error: unknown): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'locked' || code === 'no_key' || code === 'not_member') return new LockedChat(code === 'no_key' ? 'no_key' : 'locked');
  return error;
}

/**
 * Whether messages to `c` go as version 2: the chat is end to end, or it is
 * ready (everyone has turned encryption on) and this device makes epoch 1
 * now. False with the flag off, so plain chats send as before.
 */
export async function usesV2(c: Conversation | undefined, convId: string, user: string): Promise<boolean> {
  if (!e2eeFlag()) return false;
  const known = isE2EChat(c ?? { id: convId });
  const state = await keysUsable(user);
  if (state !== 'on') {
    // A chat known to be end to end can't take a plain message: say why instead.
    if (known) throw new LockedChat(state === 'off' ? 'off' : 'locked');
    return false;
  }
  return spaceTakesV2(convId, known);
}

/** This device's key state once lib/e2ee is loaded (with chat's old keys registered for epoch 0). */
async function keysUsable(user: string): Promise<string> {
  const lib = await loadLib().catch(() => null);
  if (!lib) return 'locked';
  await registerLegacySource(user).catch(() => undefined);
  return lib.e2ee.state.value;
}

async function spaceTakesV2(convId: string, known: boolean): Promise<boolean> {
  const space = await chatSpaceOf(convId);
  let status = space.status.value;
  if (!known && !status.e2e && !status.ready && status.epoch === 0) {
    await space.refresh().catch(() => undefined);
    status = space.status.value;
  }
  if (status.e2e || known) return true;
  if (status.ready) {
    try {
      return await space.ensure();
    } catch {
      return false;
    }
  }
  return false;
}

export interface SealedSend {
  readonly e2e: V2Meta;
  readonly push: unknown;
}

/** The sealed version 2 message and its push (`title`: who wrote, and where in a group; `preview`: the words). */
export async function sealSend(
  convId: string,
  input: { readonly text: string; readonly mentions: readonly string[]; readonly files?: readonly SealedFile[]; readonly preview: string; readonly title: string },
): Promise<SealedSend> {
  const payload: MessagePayload = { text: input.text, mentions: input.mentions, ...(input.files?.length ? { files: input.files } : {}) };
  try {
    const e2e = await sealMessage(convId, payload);
    const push = await sealPush(convId, { title: input.title, body: input.preview }).catch(() => null);
    return { e2e, push };
  } catch (error) {
    throw lockedFrom(error);
  }
}

/** The state shown when a chat can't be written from here. */
export function lockedReason(): 'locked' | 'off' | null {
  const state = keysState.value;
  if (state === 'on' || state === 'disabled') return null;
  return state === 'off' ? 'off' : 'locked';
}

/** Whether an edit of this message must be version 2 (it is one). */
export function isV2Edit(m: Message): boolean {
  return isV2Message(m);
}

/**
 * A sealed edit: the new words in the message's payload, its files, card and
 * reply kept (they are in the old sealed payload, opened here before).
 */
export async function sealEdit(
  convId: string,
  before: Message,
  input: { readonly text: string; readonly mentions: readonly string[]; readonly preview: string; readonly title: string },
): Promise<SealedSend> {
  const old = isV2Message(before) ? (openedFor(before) ?? (await openMessage(before))).payload : null;
  // Not `before`: an old message sealed later by someone is the sender's own words once edited (the server drops sealedBy).
  const payload: MessagePayload = {
    text: input.text,
    mentions: input.mentions,
    ...(old?.card ? { card: old.card } : {}),
    ...(old?.reply ? { reply: old.reply } : {}),
    ...(old?.files ? { files: old.files } : {}),
  };
  try {
    const e2e = await sealMessage(convId, payload);
    const push = await sealPush(convId, { title: input.title, body: input.preview }).catch(() => null);
    return { e2e, push };
  } catch (error) {
    throw lockedFrom(error);
  }
}

/**
 * A forward into an end-to-end chat: the text shown here, and for a version 2
 * message its files and card too (each file opens with its own key, so the
 * copy needs nothing else).
 */
export async function sealForward(convId: string, m: Message, text: string): Promise<SealedSend> {
  const old = isV2Message(m) ? (openedFor(m) ?? (await openMessage(m))).payload : null;
  const payload: MessagePayload = { text, mentions: [], ...(old?.files?.length ? { files: old.files } : {}), ...(old?.card ? { card: old.card } : {}) };
  try {
    return { e2e: await sealMessage(convId, payload), push: null };
  } catch (error) {
    throw lockedFrom(error);
  }
}

/** Whether a version 2 message carries files (they can't go to a chat that isn't end to end). */
export function hasSealedFiles(m: Message): boolean {
  return isV2Message(m) && (openedFor(m)?.payload.files?.length ?? 0) > 0;
}
