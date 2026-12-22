// Version 2 chat messages (docs/e2ee-format.md §6.2): canon JSON of
// {text, mentions, card?, reply?, files?} sealed under the chat space's field
// key as field `msg`, signed by the sending device over
// L('msg|' + space + '|' + e + '|' + iv + '|' + ct). Also the small parts:
// reactions (field `reaction:<messageId>`), the group's name (`title`) and the
// sealed push beside each send (format §8).
import { isSealedValue, isV2, noteOpened, noteReaction, noteTitle, opened, chatSpace, type MessagePayload, type OpenedMessage, type SealedBefore, type SealedCard, type SealedFile, type V2Meta } from './state';
import { chatSpaceOf, loadLib } from './lib';
import type { Message } from '../data/types';

export const MSG_FIELD = 'msg';
export const TITLE_FIELD = 'title';
export const reactionField = (messageId: string): string => `reaction:${messageId}`;
/** Push text is cut before sealing so the payload stays under 3 KB (format §8). */
const PUSH_TEXT = 600;

/** The parts of a sealed field string `e2e1.<e>.<iv>.<ct>`. */
function split(sealed: string): { e: number; iv: string; ct: string } {
  const [, e, iv, ct] = sealed.split('.');
  return { e: Number(e), iv: iv ?? '', ct: ct ?? '' };
}

/** A clean payload: fixed keys only, empty parts left out (so canon JSON stays small). */
function clean(payload: MessagePayload): MessagePayload {
  return {
    text: payload.text,
    mentions: [...payload.mentions],
    ...(payload.card ? { card: payload.card } : {}),
    ...(payload.reply ? { reply: payload.reply } : {}),
    ...(payload.files?.length ? { files: payload.files } : {}),
    ...(payload.before ? { before: { id: payload.before.id, from: payload.before.from, at: payload.before.at } } : {}),
  };
}

/** Seal and sign a message for a conversation (its newest epoch; makes epoch 1 when the chat is ready). */
export async function sealMessage(conversationId: string, payload: MessagePayload): Promise<V2Meta> {
  const lib = await loadLib();
  const space = await chatSpaceOf(conversationId);
  const sealed = await space.sealJSON(MSG_FIELD, clean(payload));
  const { e, iv, ct } = split(sealed);
  const { dev, sig } = lib.signMessage({ space: chatSpace(conversationId), e, iv, ct });
  return { v: 2, e, iv, ct, dev, sig };
}

/** The sealed push sent beside a write: the device opens it and shows the real words. */
export async function sealPush(conversationId: string, words: { title: string; body: string }): Promise<unknown> {
  const space = await chatSpaceOf(conversationId);
  const body = words.body.length > PUSH_TEXT ? `${words.body.slice(0, PUSH_TEXT - 1)}…` : words.body;
  return space.sealPush({ title: words.title, body, url: `/chat?c=${encodeURIComponent(conversationId)}` });
}

const stampOf = (m: Message): string => m.edited_at ?? m.created_at;

const OBJECT_ID = /^[A-Za-z0-9_-]{16,64}$/;

function isFile(value: unknown): value is SealedFile {
  const f = value as Partial<SealedFile> | null;
  return !!f && typeof f.id === 'string' && OBJECT_ID.test(f.id) && typeof f.key === 'string' && typeof f.name === 'string' && typeof f.size === 'number' && typeof f.type === 'string';
}

function beforeOf(value: unknown): SealedBefore | null {
  const b = value as Partial<SealedBefore> | null;
  return b && typeof b === 'object' && typeof b.id === 'string' && typeof b.from === 'string' && typeof b.at === 'string' ? { id: b.id, from: b.from, at: b.at } : null;
}

/** A payload as opened, with only well-formed parts kept (a sender can put anything inside). */
export function payloadOf(value: unknown): MessagePayload {
  const raw = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const mentions: unknown[] = Array.isArray(raw['mentions']) ? (raw['mentions'] as unknown[]) : [];
  const files: unknown[] = Array.isArray(raw['files']) ? (raw['files'] as unknown[]) : [];
  const card = raw['card'] as Partial<SealedCard> | undefined;
  const before = beforeOf(raw['before']);
  return {
    text: typeof raw['text'] === 'string' ? raw['text'] : '',
    mentions: mentions.filter((x): x is string => typeof x === 'string'),
    ...(card && typeof card === 'object' && typeof card.kind === 'string' && typeof card.id === 'string' ? { card: { kind: card.kind, id: card.id, title: typeof card.title === 'string' ? card.title : '' } } : {}),
    ...(typeof raw['reply'] === 'string' ? { reply: raw['reply'] } : {}),
    ...(files.length ? { files: files.filter(isFile) } : {}),
    ...(before ? { before } : {}),
  };
}

/**
 * Who signed this message, and when, for the signature check: the sender at
 * sending time; for an old message sealed later (metadata `sealedBy`,
 * `sealedAt`, set by the server), the member who sealed it, then. Null when
 * a sealed-later message doesn't say it is the stored one (its payload's
 * `before` must name this message, its sender and time).
 */
function signerOf(m: Message, payload: MessagePayload): { user: string; at: number; sealedBy?: string } | null {
  const by = m.metadata?.['sealedBy'];
  if (typeof by !== 'string' || !by) {
    const at = Date.parse(m.created_at);
    return { user: m.sender_username, at: Number.isFinite(at) ? at : Date.now() };
  }
  const before = payload.before;
  if (!before || before.id !== m.id || before.from !== m.sender_username || before.at !== m.created_at) return null;
  const sealedAt = m.metadata?.['sealedAt'];
  const at = typeof sealedAt === 'string' ? Date.parse(sealedAt) : Number.NaN;
  return { user: by, at: Number.isFinite(at) ? at : Date.now(), sealedBy: by };
}

/** Open one version 2 message and check who sent it. Throws when it can't be opened here. */
export async function openMessage(m: Message): Promise<OpenedMessage> {
  const meta = m.metadata?.e2e;
  if (!isV2(meta)) throw new Error('not a version 2 message');
  const lib = await loadLib();
  const space = await chatSpaceOf(m.conversation_id);
  const payload = payloadOf(await space.openJSON(MSG_FIELD, `e2e1.${meta.e}.${meta.iv}.${meta.ct}`));
  const signer = signerOf(m, payload);
  let verified = false;
  try {
    if (signer) {
      const verdict = await lib.checkMessageSig({ space: chatSpace(m.conversation_id), e: meta.e, iv: meta.iv, ct: meta.ct, user: signer.user, dev: meta.dev, sig: meta.sig, at: signer.at });
      verified = verdict === 'ok';
    }
  } catch {
    verified = false;
  }
  const result: OpenedMessage = { payload, verified, stamp: stampOf(m), ...(signer?.sealedBy ? { sealedBy: signer.sealedBy } : {}) };
  noteOpened(m.id, result);
  return result;
}

/** What is already open for this version of a message, or null. */
export function openedFor(m: Message): OpenedMessage | null {
  const have = opened.value.get(m.id);
  return have && have.stamp === stampOf(m) ? have : null;
}

/** Seal a group name (field `title`). */
export async function sealTitle(conversationId: string, title: string): Promise<string> {
  const space = await chatSpaceOf(conversationId);
  const sealed = await space.seal(TITLE_FIELD, title);
  noteTitle(sealed, title);
  return sealed;
}

/** Open a sealed group name (kept in ./state titles). Returns '' when it can't be opened yet. */
export async function openTitle(conversationId: string, sealed: string): Promise<string> {
  if (!isSealedValue(sealed)) return sealed;
  try {
    const space = await chatSpaceOf(conversationId);
    const text = await space.open(TITLE_FIELD, sealed);
    noteTitle(sealed, text);
    return text;
  } catch {
    return '';
  }
}

/** Seal a reaction (field `reaction:<messageId>`). */
export async function sealReaction(conversationId: string, messageId: string, emoji: string): Promise<string> {
  const space = await chatSpaceOf(conversationId);
  const sealed = await space.seal(reactionField(messageId), emoji);
  noteReaction(sealed, emoji);
  return sealed;
}

/** Open the sealed reactions of a message (kept in ./state reactions). */
export async function openReactions(m: Message): Promise<void> {
  const sealed = (m.reactions ?? []).map((r) => r.emoji).filter(isSealedValue);
  if (!sealed.length) return;
  const space = await chatSpaceOf(m.conversation_id);
  for (const value of sealed) {
    try {
      noteReaction(value, await space.open(reactionField(m.id), value));
    } catch {
      // Stays a lock until the key is here.
    }
  }
}
