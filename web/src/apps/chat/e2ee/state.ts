// End-to-end chat on this page: what has been opened, and which chats are
// end to end (docs/build-notes/e2ee-built-D.md). Nothing here loads crypto: the chat
// screen reads these signals, and ./lib loads lib/e2ee on demand, only for
// people whose 'e2ee' flag is on. With the flag off every check here is false,
// so chat behaves as before.
//
//   isE2EChat(c)        the conversation's space chat:<id> is end to end
//   opened.value        message id → its opened version 2 payload
//   titleText(title)    a group's name, opened ('' while sealed)
//   reactionText(v)     a reaction, opened ('' while sealed)
import { signal } from '@preact/signals';
import { useMe } from '@shell';
import type { SealedPush, SpaceStatus, E2EEState } from '@lib/e2ee';
import type { Conversation, Message } from '../data/types';

/** A sealed field (docs/e2ee-format.md §6.1), as the server checks it. */
export const SEALED_RE = /^e2e1\.\d{1,9}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/;

/** One file of a version 2 message (format §6.2 `files`): its object, name and key. */
export interface SealedFile {
  /** The object's random name on the server, without '.e2e'. */
  readonly id: string;
  readonly name: string;
  readonly type: string;
  /** Plaintext size (bytes). */
  readonly size: number;
  /** The file key (b64u, 32 bytes): the object opens with it alone, so a forward needs no other key. */
  readonly key: string;
  /** The thumbnail's object id (a small object in the same format), and its key. */
  readonly thumb?: string;
  readonly thumbKey?: string;
  /** A voice note. */
  readonly voice?: boolean;
}

/** A card's words in a version 2 message (the server keeps only kind, id and counts). */
export interface SealedCard {
  readonly kind: string;
  readonly id: string;
  readonly title: string;
}

/**
 * An old message sealed later (./seal-history): who sent it and when, as the
 * server kept them. The reader checks they match the stored message.
 */
export interface SealedBefore {
  readonly id: string;
  readonly from: string;
  readonly at: string;
}

/** What a version 2 message holds (canon JSON under field `msg`). */
export interface MessagePayload {
  readonly text: string;
  readonly mentions: readonly string[];
  readonly card?: SealedCard;
  readonly reply?: string;
  readonly files?: readonly SealedFile[];
  /** Sent before the chat was end to end; sealed later by a member's device. */
  readonly before?: SealedBefore;
}

/** A version 2 meta (format §6.2). */
export interface V2Meta {
  readonly v: 2;
  readonly e: number;
  readonly iv: string;
  readonly ct: string;
  readonly dev: string;
  readonly sig: string;
}

export interface OpenedMessage {
  readonly payload: MessagePayload;
  /** The sending device's signature checked out ("Couldn't confirm who sent this" when not). */
  readonly verified: boolean;
  /** edited_at or created_at of the version opened. */
  readonly stamp: string;
  /** Sent before the chat was end to end: who sealed it later (their device signed it). */
  readonly sealedBy?: string;
}

/** Version 2 messages opened on this device, by message id. */
export const opened = signal<ReadonlyMap<string, OpenedMessage>>(new Map());
/** Sealed group names → their words. */
export const titles = signal<ReadonlyMap<string, string>>(new Map());
/** Sealed reactions → the emoji. */
export const reactions = signal<ReadonlyMap<string, string>>(new Map());
/** Sealed group photos: their URL → a blob: URL here. */
export const photos = signal<ReadonlyMap<string, string>>(new Map());
/** Each chat space's status (lib/e2ee SpaceHandle.status), by conversation id. */
export const statuses = signal<ReadonlyMap<string, SpaceStatus>>(new Map());
/** This device's end-to-end state, once lib/e2ee is loaded ('disabled' until then). */
export const keysState = signal<E2EEState>('disabled');

/** Whether the 'e2ee' flag is on for the signed-in person. */
export function e2eeFlag(): boolean {
  try {
    return useMe()?.flags['e2ee'] === true;
  } catch {
    return false;
  }
}

/**
 * End-to-end encryption is on for the person here (or this device waits for
 * its keys): the old chat key's "Back up or restore" is gone everywhere, as
 * the recovery kit replaces the old key file. False with the flag off.
 */
export function oldChatKeyReplaced(): boolean {
  const state = keysState.value;
  return e2eeFlag() && (state === 'on' || state === 'locked' || state === 'pending');
}

/** The signed-in person's username ('' before the shell knows). */
export function myName(): string {
  try {
    return useMe()?.user.username ?? '';
  } catch {
    return '';
  }
}

export const chatSpace = (conversationId: string): string => `chat:${conversationId}`;

export function isSealedValue(value: unknown): value is string {
  return typeof value === 'string' && SEALED_RE.test(value);
}

export function isV2(value: unknown): value is V2Meta {
  if (typeof value !== 'object' || value === null) return false;
  const meta = value as Partial<V2Meta>;
  return meta.v === 2 && typeof meta.e === 'number' && typeof meta.iv === 'string' && typeof meta.ct === 'string' && typeof meta.dev === 'string' && typeof meta.sig === 'string';
}

export function isV2Message(m: Message): boolean {
  return isV2(m.metadata?.e2e);
}

/** Whether a conversation is end to end now (the server says so in its list, or its space does). */
export function isE2EChat(c: Pick<Conversation, 'id'> & { readonly e2ee?: string } | undefined): boolean {
  if (!c) return false;
  return c.e2ee === 'e2e' || statuses.value.get(c.id)?.e2e === true;
}

export function isE2EChatId(conversationId: string, list: readonly Conversation[]): boolean {
  return isE2EChat(list.find((c) => c.id === conversationId) ?? { id: conversationId });
}

/** A group's name to show: opened when sealed ('' until it is). */
export function titleText(title: string): string {
  if (!isSealedValue(title)) return title;
  return titles.value.get(title) ?? '';
}

/** A reaction to show: opened when sealed ('' until it is). */
export function reactionText(value: string): string {
  if (!isSealedValue(value)) return value;
  return reactions.value.get(value) ?? '';
}

/** A group photo to show: a sealed one only once it is opened here. */
export function photoUrl(url: string): string {
  if (!url.includes('e2e=1')) return url;
  return photos.value.get(url) ?? '';
}

export function noteOpened(id: string, value: OpenedMessage): void {
  opened.value = new Map(opened.value).set(id, value);
}

export function noteTitle(sealed: string, text: string): void {
  if (titles.value.get(sealed) === text) return;
  titles.value = new Map(titles.value).set(sealed, text);
}

export function noteReaction(sealed: string, emoji: string): void {
  if (reactions.value.get(sealed) === emoji) return;
  reactions.value = new Map(reactions.value).set(sealed, emoji);
}

export function noteStatus(conversationId: string, status: SpaceStatus): void {
  const had = statuses.value.get(conversationId);
  if (had && had.e2e === status.e2e && had.ready === status.ready && had.epoch === status.epoch && had.error === status.error && had.waiting.join() === status.waiting.join()) return;
  statuses.value = new Map(statuses.value).set(conversationId, status);
}

/** Tests and sign-out: forget everything opened. */
export function forgetOpened(): void {
  opened.value = new Map();
  titles.value = new Map();
  reactions.value = new Map();
  for (const url of photos.value.values()) URL.revokeObjectURL?.(url);
  photos.value = new Map();
  statuses.value = new Map();
  keysState.value = 'disabled';
}

const SPACE_ID = /^[a-z]+:[^\s|]{1,200}$/;

/** A sealed push (format §8, `{v:1, space, e, iv, ct}`), checked for shape only; lib/e2ee checks it fully. */
export function isSealedPush(value: unknown): value is SealedPush {
  const p = value as Partial<SealedPush> | null;
  return !!p && typeof p === 'object' && p.v === 1 && typeof p.space === 'string' && SPACE_ID.test(p.space) && Number.isInteger(p.e) && typeof p.iv === 'string' && typeof p.ct === 'string';
}

/**
 * The sealed push a socket toast frame carries beside its general words:
 * `push` for a chat message (`e2e` there is the message itself), `e2e` for a
 * note from Notifications (docs/build-notes/e2ee-built-G.md). Null when there is none.
 */
export function sealedPushOf(frame: Readonly<Record<string, unknown>>): SealedPush | null {
  if (isSealedPush(frame['push'])) return frame['push'];
  if (isSealedPush(frame['e2e'])) return frame['e2e'];
  return null;
}

