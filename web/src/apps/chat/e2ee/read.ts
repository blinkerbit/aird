// How chat's one decrypt path (data/decrypt.ts) opens end-to-end messages:
// version 2 messages with the chat space's keys, and old version 1 messages
// through epoch 0 when this browser never had the old key. Opened messages
// also go to this device's search index (./search) and their sealed
// reactions are opened (docs/build-notes/e2ee-built-D.md).
import type { Message } from '../data/types';
import { chatSpaceOf } from './lib';
import { openLegacy } from './legacy';
import { MSG_FIELD, openMessage, openReactions, payloadOf } from './messages';
import { feedSearch } from './search';
import { isSealedValue, type V2Meta } from './state';

export interface OpenResult {
  readonly done: Map<string, string>;
  readonly failed: Message[];
}

/** Open version 2 messages; their text goes in `done`, by message id. */
export async function openV2(list: readonly Message[], conversationName: (id: string) => string): Promise<OpenResult> {
  const done = new Map<string, string>();
  const failed: Message[] = [];
  for (const m of list) {
    try {
      const { payload } = await openMessage(m);
      done.set(m.id, payload.text);
      feedSearch(m, payload.text, conversationName(m.conversation_id));
    } catch {
      failed.push(m);
    }
  }
  return { done, failed };
}

/** Old messages this browser couldn't open with its own old key: try the space's epoch 0. */
export async function openV1(list: readonly Message[], conversationName: (id: string) => string): Promise<OpenResult> {
  const done = new Map<string, string>();
  const failed: Message[] = [];
  for (const m of list) {
    const envelope = m.metadata?.e2e as { iv?: unknown; ct?: unknown } | undefined;
    if (typeof envelope?.iv !== 'string' || typeof envelope.ct !== 'string') {
      failed.push(m);
      continue;
    }
    try {
      const text = await openLegacy(m.conversation_id, { iv: envelope.iv, ct: envelope.ct });
      done.set(m.id, text);
      feedSearch(m, text, conversationName(m.conversation_id));
    } catch {
      failed.push(m);
    }
  }
  return { done, failed };
}

/** Open sealed reactions of these messages (shown as a lock until then). */
export async function openAllReactions(list: readonly Message[]): Promise<void> {
  for (const m of list) {
    if ((m.reactions ?? []).some((r) => isSealedValue(r.emoji))) await openReactions(m).catch(() => undefined);
  }
}

/** Text of a version 1 message this browser opened itself, for search in end-to-end chats. */
export function noteOpenedV1(m: Message, text: string, conversationName: string): void {
  feedSearch(m, text, conversationName);
}

/** The text of a conversation's last message for its list preview (no signature check: the thread checks). */
export async function openPreview(conversationId: string, meta: V2Meta): Promise<string> {
  const space = await chatSpaceOf(conversationId);
  const payload = payloadOf(await space.openJSON<unknown>(MSG_FIELD, `e2e1.${meta.e}.${meta.iv}.${meta.ct}`));
  return payload.text || (payload.files ?? []).map((f) => f.name).join(', ');
}

/** Open messages for this device's search only (the background walk): nothing kept in memory, no signature checks. */
export async function indexOnly(v2: readonly Message[], v1: readonly Message[], title: string): Promise<void> {
  for (const m of v2) {
    const meta = m.metadata?.e2e as V2Meta;
    try {
      const space = await chatSpaceOf(m.conversation_id);
      const payload = payloadOf(await space.openJSON<unknown>(MSG_FIELD, `e2e1.${meta.e}.${meta.iv}.${meta.ct}`));
      const files = (payload.files ?? []).map((f) => f.name).join(' ');
      feedSearch(m, [payload.text, files].filter(Boolean).join('\n'), title);
    } catch {
      // Not openable here (yet): the next walk or a visit indexes it.
    }
  }
  for (const m of v1) {
    const envelope = m.metadata?.e2e as { iv?: unknown; ct?: unknown } | undefined;
    if (typeof envelope?.iv !== 'string' || typeof envelope.ct !== 'string') continue;
    try {
      feedSearch(m, await openLegacy(m.conversation_id, { iv: envelope.iv, ct: envelope.ct }), title);
    } catch {
      // As above.
    }
  }
}
