// Old readable messages of end-to-end chats, sealed in the background
// (docs/build-notes/e2ee-built-D.md "Wave 4"; the server half is
// aird/plugins/chat/e2ee_seal.py).
//
// Messages sent before a chat became end to end are still readable on the
// server: their words, files and file names, card titles and reactions. Once
// the chat is end to end, a member's device (this one, run by ./runtime after
// the tidy step) pages through them (GET …/plain: the server says what is
// readable), and for each one
//   - seals its words as a version 2 message for the chat's newest epoch, the
//     payload saying `before: {id, from, at}` (the server keeps the sender and
//     time, and records who sealed it and when);
//   - downloads each readable file, encrypts it in 64 KiB segments, checks
//     the result opens back to the same bytes, and uploads it in ranges;
//   - seals its reactions;
//   - opens its own sealed message back and checks it matches;
// then swaps a small batch (POST …/seal); the server deletes the readable
// copies. Gently: a few messages a request, a pause between requests, at most
// MAX_RUN_BYTES of files per page load, nothing while the tab is hidden. How
// far it got is kept per device, so the next page load goes on from there.
//
// Only the person's own messages, and then those of senders who are no longer
// in the chat (left, removed, account gone): a current member's words are
// sealed by their own device, never by someone else's (the server refuses
// with not_sender and lists only these). A message's plain reactions ride
// with it, so the device sealing the message seals them too.
//
// Edit history isn't sealed: v2 has no place for it, and the server never
// kept one (an edit overwrote the message); the old words left in free pages
// go with the VACUUM after (docs/build-notes/e2ee-built-D.md).
import { readStored, writeStored } from '@lib/storage';
import type { Attachment, Message } from '../data/types';
import type { SealedObject, SealedUpload } from './files';
import { isSealedValue, isV2, type MessagePayload, type SealedCard, type SealedFile, type V2Meta } from './state';

const KEY = 'aird.chat.e2ee.sealed';
/** Messages per swap request, and their sealed bytes at most (the route takes 512 KB). */
export const BATCH = 10;
const BATCH_CHARS = 200_000;
/** Between swap requests, and between pages. */
export const STEP_MS = 3000;
/** Pages of one chat per page load at most. */
const PAGES_PER_RUN = 20;
/** Files downloaded, encrypted and uploaded per page load at most (the next load goes on). */
export const MAX_RUN_BYTES = 200 * 1024 * 1024;
/** A bigger file is left as it is (named in the notes as left). */
export const MAX_FILE_BYTES = 1024 * 1024 * 1024;
/** A chat done with some messages left out is tried again after this long. */
export const RETRY_MS = 24 * 60 * 60 * 1000;
/** Bytes compared at a time when checking an encrypted file opens back to its source. */
const CHECK_PART = 4 * 1024 * 1024;

/** A stored message as GET …/plain lists it: with what the server can still read. */
export interface PlainMessage extends Message {
  readonly readable: readonly string[];
}

export interface PlainPage {
  readonly messages: readonly PlainMessage[];
  readonly next: string | null;
}

/** One message's sealed form, as POST …/seal takes it. */
export interface SealItem {
  readonly id: string;
  readonly e2e?: V2Meta;
  readonly reactions?: Readonly<Record<string, string>>;
  readonly objects?: readonly { readonly path: string; readonly of: number }[];
  readonly missing?: readonly number[];
}

export interface SealAnswer {
  readonly sealed: readonly string[];
  readonly refused: Readonly<Record<string, string>>;
}

export interface SealDeps {
  /** The signed-in person (their messages go first). */
  readonly me: string;
  /** The chat's members now, or null when not known here (then only the person's own messages are sealed). */
  readonly members: (conversationId: string) => ReadonlySet<string> | null;
  readonly list: (conversationId: string, query: { readonly before: string | null; readonly mine: boolean }) => Promise<PlainPage>;
  readonly send: (conversationId: string, items: readonly SealItem[]) => Promise<SealAnswer>;
  readonly seal: (conversationId: string, payload: MessagePayload) => Promise<V2Meta>;
  /** Open the sealed message back here: true when it holds exactly `payload` and this device's signature checks. */
  readonly verify: (conversationId: string, meta: V2Meta, payload: MessagePayload) => Promise<boolean>;
  readonly sealReaction: (conversationId: string, messageId: string, emoji: string) => Promise<string>;
  /** The words of an old version 1 message (epoch 0). */
  readonly openV1: (conversationId: string, envelope: { readonly iv: string; readonly ct: string }) => Promise<string>;
  /** A readable file as the server serves it (a folder as its zip). Rejects with status 404 when it is gone. */
  readonly download: (conversationId: string, messageId: string, index: number) => Promise<Blob>;
  readonly sealFile: (conversationId: string, file: Blob, meta: { name: string; type: string; voice?: boolean }) => Promise<SealedUpload>;
  /** The encrypted file opens back to `source`, byte for byte. */
  readonly checkFile: (upload: SealedUpload, source: Blob) => Promise<boolean>;
  /** Upload in ranges into the chat's folder; the paths the server took them at. */
  readonly upload: (conversationId: string, objects: readonly SealedObject[]) => Promise<readonly string[]>;
  readonly hidden?: () => boolean;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/** How far this device got in one chat. */
interface Progress {
  readonly pass: 'mine' | 'all';
  readonly before: string;
  readonly done: boolean;
  /** Messages left out (a file that couldn't be had, a check that failed); tried again after RETRY_MS. */
  readonly left: number;
  readonly at: number;
}

type Store = Record<string, Progress>;

function progress(): Store {
  return readStored<Store>(KEY, 'local') ?? {};
}

function note(conversationId: string, value: Progress): void {
  writeStored(KEY, { ...progress(), [conversationId]: value }, 'local');
}

/** Tests. */
export function forgetSealed(): void {
  writeStored(KEY, {}, 'local');
}

/** Where this device got to in a chat (tests, and the notes). */
export function sealedProgress(conversationId: string): Progress | undefined {
  return progress()[conversationId];
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function whileHidden(deps: SealDeps, signal: AbortSignal): Promise<void> {
  const hidden = deps.hidden ?? (() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
  while (hidden() && !signal.aborted) await (deps.sleep ?? pause)(STEP_MS);
}

/** The message's files with the indexes the server uses (its attachment_entries). */
function entries(m: Message): { readonly att: Attachment & { readonly e2e?: unknown }; readonly index: number }[] {
  const meta = m.metadata ?? {};
  const list = (meta.attachments ?? []).filter((a) => !!a.owner_rel);
  if (list.length) return list.map((att, index) => ({ att, index }));
  if (typeof meta.owner_rel === 'string' && meta.owner_rel) return [{ att: meta, index: 0 }];
  return [];
}

/** Stops this chat for this page load (the cursor stays where the page began). */
class Later extends Error {}

interface Budget {
  used: number;
}

function cardOf(m: Message): SealedCard | undefined {
  const card = m.metadata?.card;
  if (!card || typeof card.kind !== 'string' || typeof card.id !== 'string' || !card.kind || !card.id) return undefined;
  const title = typeof card.title === 'string' && !isSealedValue(card.title) ? card.title : '';
  return { kind: card.kind, id: card.id, title };
}

async function wordsOf(m: Message, deps: SealDeps): Promise<string> {
  const e2e = m.metadata?.e2e as { v?: unknown; iv?: unknown; ct?: unknown } | undefined;
  if (e2e && e2e.v === 1 && typeof e2e.iv === 'string' && typeof e2e.ct === 'string') return deps.openV1(m.conversation_id, { iv: e2e.iv, ct: e2e.ct });
  if (m.body) return m.body;
  const caption = m.metadata?.['caption'];
  return typeof caption === 'string' ? caption : '';
}

/** A readable file sealed and uploaded: its entry and objects, 'gone' (not on the server any more), or null (left out). */
async function sealOneFile(m: Message, att: Attachment, index: number, deps: SealDeps, budget: Budget): Promise<{ entry: SealedFile; paths: readonly string[] } | 'gone' | null> {
  const size = Number(att.size_bytes ?? 0) || 0;
  if (size > MAX_FILE_BYTES) return null;
  // Over this load's share: the next page load goes on from this message.
  if (budget.used > 0 && budget.used + size > MAX_RUN_BYTES) throw new Later();
  let blob: Blob;
  try {
    blob = await deps.download(m.conversation_id, m.id, index);
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status === 404) return 'gone';
    return null;
  }
  budget.used += blob.size;
  const folder = att.media_kind === 'folder';
  const name = (att.original_name || 'file') + (folder ? '.zip' : '');
  const type = folder ? 'application/zip' : blob.type || 'application/octet-stream';
  const upload = await deps.sealFile(m.conversation_id, blob, { name, type, ...(att.media_kind === 'voice' ? { voice: true } : {}) });
  if (!(await deps.checkFile(upload, blob))) return null;
  const paths = await deps.upload(m.conversation_id, upload.objects);
  if (paths.length !== upload.objects.length) return null;
  return { entry: upload.entry, paths };
}

/** The message's plain reactions, each sealed (by who reacted). */
async function sealedReactions(m: PlainMessage, deps: SealDeps): Promise<Record<string, string>> {
  const reactions: Record<string, string> = {};
  for (const r of m.reactions ?? []) {
    if (!isSealedValue(r.emoji)) reactions[r.username] = await deps.sealReaction(m.conversation_id, m.id, r.emoji);
  }
  return reactions;
}

interface SealedFiles {
  readonly files: SealedFile[];
  readonly objects: { path: string; of: number }[];
  readonly missing: number[];
}

/** The message's plain files, sealed and uploaded (null: one can't be, so the message is left out). */
async function sealedFiles(m: PlainMessage, deps: SealDeps, budget: Budget): Promise<SealedFiles | null> {
  const out: SealedFiles = { files: [], objects: [], missing: [] };
  for (const { att, index } of entries(m)) {
    if (att.e2e) continue;
    const sealed = await sealOneFile(m, att, index, deps, budget);
    if (sealed === null) return null;
    if (sealed === 'gone') {
      out.missing.push(index);
      continue;
    }
    out.files.push(sealed.entry);
    for (const path of sealed.paths) out.objects.push({ path, of: index });
  }
  return out;
}

/** One message's sealed form, or null when it has to be left out. */
async function prepare(m: PlainMessage, deps: SealDeps, budget: Budget): Promise<SealItem | null> {
  const cid = m.conversation_id;
  const reactions = await sealedReactions(m, deps);
  const words = m.readable.some((part) => part !== 'reactions');
  if (!words) return { id: m.id, reactions };
  if (isV2(m.metadata?.e2e)) return null;
  let text: string;
  try {
    text = await wordsOf(m, deps);
  } catch {
    return null;
  }
  const sealed = await sealedFiles(m, deps, budget);
  if (!sealed) return null;
  const { files, objects, missing } = sealed;
  const card = cardOf(m);
  const payload: MessagePayload = {
    text,
    mentions: [...(m.mentions ?? [])],
    ...(card ? { card } : {}),
    ...(files.length ? { files } : {}),
    before: { id: m.id, from: m.sender_username, at: m.created_at },
  };
  const e2e = await deps.seal(cid, payload);
  if (!(await deps.verify(cid, e2e, payload))) return null;
  return { id: m.id, e2e, reactions, ...(objects.length ? { objects } : {}), ...(missing.length ? { missing } : {}) };
}

const sizeOf = (item: SealItem): number => JSON.stringify(item).length;

/** Swap a batch; the ones refused count as left out. Throws when the request fails (the page is tried again next load). */
async function flush(conversationId: string, items: SealItem[], deps: SealDeps): Promise<number> {
  if (!items.length) return 0;
  const answer = await deps.send(conversationId, items.splice(0));
  return Object.values(answer.refused).filter((code) => !NOT_LEFT.has(code)).length;
}

/** The person's own message, or a message of someone no longer in the chat: this device may seal it. */
export function sealableHere(m: Pick<Message, 'conversation_id' | 'sender_username'>, deps: Pick<SealDeps, 'me' | 'members'>): boolean {
  if (m.sender_username === deps.me) return true;
  const members = deps.members(m.conversation_id);
  return members !== null && !members.has(m.sender_username);
}

/** Refusals that aren't this device's to retry: sealed by someone first, or not theirs to seal. */
const NOT_LEFT = new Set(['not_readable', 'not_sender']);

/** prepare(), with a failure as "left out" (Later still stops the page). */
async function tryPrepare(m: PlainMessage, deps: SealDeps, budget: Budget): Promise<SealItem | null> {
  try {
    return await prepare(m, deps, budget);
  } catch (error) {
    if (error instanceof Later) throw error;
    return null;
  }
}

interface Batch {
  readonly items: SealItem[];
  chars: number;
  left: number;
}

/** Add an item, swapping the batch first when it is full (count or size), and at once when the item has uploads. */
async function add(conversationId: string, batch: Batch, item: SealItem, deps: SealDeps): Promise<void> {
  const size = sizeOf(item);
  if (batch.items.length >= BATCH || batch.chars + size > BATCH_CHARS) {
    batch.left += await flush(conversationId, batch.items, deps);
    batch.chars = 0;
    await (deps.sleep ?? pause)(STEP_MS);
  }
  batch.items.push(item);
  batch.chars += size;
  // A message with files goes on its own, so its uploads are swapped in at once.
  if (item.objects?.length) {
    batch.left += await flush(conversationId, batch.items, deps);
    batch.chars = 0;
  }
}

/** One page of one chat; how many of its messages were left out. */
async function sealPage(conversationId: string, page: PlainPage, deps: SealDeps, budget: Budget, signal: AbortSignal): Promise<number> {
  const batch: Batch = { items: [], chars: 0, left: 0 };
  try {
    for (const m of page.messages) {
      if (signal.aborted) throw new Later();
      // A current member's message is theirs to seal (the server lists none, but it may be out of date).
      if (!sealableHere(m, deps)) continue;
      const item = await tryPrepare(m, deps, budget);
      if (item) await add(conversationId, batch, item, deps);
      else batch.left += 1;
    }
  } catch (error) {
    // Over this load's share, or stopped: what is ready still goes.
    if (error instanceof Later) await flush(conversationId, batch.items, deps);
    throw error;
  }
  batch.left += await flush(conversationId, batch.items, deps);
  return batch.left;
}

/** Where the next page starts once this one is through: the next cursor, then the others' pass, then done. */
function advance(state: Progress, next: string | null | undefined, left: number, at: number): Progress {
  const counted = { ...state, left: state.left + left, at };
  if (next) return { ...counted, before: next };
  if (state.pass === 'mine') return { ...counted, pass: 'all', before: '' };
  return { ...counted, before: '', done: true };
}

async function sealChat(conversationId: string, deps: SealDeps, budget: Budget, signal: AbortSignal): Promise<void> {
  const now = deps.now ?? Date.now;
  const known = progress()[conversationId];
  if (known?.done && (known.left === 0 || now() - known.at < RETRY_MS)) return;
  // Done with some left out, a day later: once more from the top (the server lists only what is still readable).
  let state: Progress = known && !known.done ? known : { pass: 'mine', before: '', done: false, left: 0, at: now() };
  for (let pages = 0; pages < PAGES_PER_RUN && !signal.aborted; pages++) {
    await whileHidden(deps, signal);
    if (signal.aborted) return;
    let page: PlainPage;
    try {
      page = await deps.list(conversationId, { before: state.before || null, mine: state.pass === 'mine' });
    } catch {
      return;
    }
    let left: number;
    try {
      left = await sealPage(conversationId, page, deps, budget, signal);
    } catch {
      // Over this load's share, stopped, or a swap failed: this page again next time.
      return;
    }
    state = advance(state, page.next, left, now());
    note(conversationId, state);
    if (state.done) return;
    await (deps.sleep ?? pause)(STEP_MS);
  }
}

/**
 * Seal the old readable messages of these end-to-end chats (see the top of
 * this file); goes on where it stopped last time. Never throws.
 */
export async function sealHistory(conversationIds: readonly string[], deps: SealDeps, signal: AbortSignal): Promise<void> {
  const budget: Budget = { used: 0 };
  for (const conversationId of conversationIds) {
    if (signal.aborted) return;
    await sealChat(conversationId, deps, budget, signal).catch(() => undefined);
  }
}

// ---- the real steps --------------------------------------------------------

const plainPath = (conversationId: string) => `/api/chat/e2ee/conversations/${encodeURIComponent(conversationId)}/plain`;
const sealPath = (conversationId: string) => `/api/chat/e2ee/conversations/${encodeURIComponent(conversationId)}/seal`;

/** Whether `blob` and the encrypted object open to the same bytes (each segment's tag checked on the way). */
export async function sameBytes(upload: SealedUpload, source: Blob, open: (start: number, end: number, fetch: (a: number, b: number) => Promise<Uint8Array>) => Promise<Uint8Array>): Promise<boolean> {
  const object = upload.objects[0];
  if (!object || upload.entry.size !== source.size) return false;
  const fetch = (a: number, b: number) => object.slice(a, b + 1);
  for (let at = 0; at < source.size; at += CHECK_PART) {
    const end = Math.min(source.size, at + CHECK_PART);
    const [got, want] = await Promise.all([open(at, end - 1, fetch), source.slice(at, end).arrayBuffer().then((b) => new Uint8Array(b))]);
    if (got.length !== want.length) return false;
    for (let i = 0; i < got.length; i++) if (got[i] !== want[i]) return false;
  }
  return true;
}

function byCodePoint(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value === null || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort(byCodePoint)
      .map((key) => [key, sortedKeys(record[key])]),
  );
}

/** Whether two payloads say the same, key order aside: sealed JSON opens back with its keys sorted, a file entry is made in another order. */
export function sameJSON(a: unknown, b: unknown): boolean {
  return JSON.stringify(sortedKeys(a)) === JSON.stringify(sortedKeys(b));
}

/** The steps as this page does them (lib/e2ee, the chat API, the transfer engine). */
export async function realDeps(me: string): Promise<SealDeps> {
  const [{ loadLib, chatSpaceOf }, messages, files, legacy, { getEngine }, { fileUrl }, send] = await Promise.all([
    import('./lib'),
    import('./messages'),
    import('./files'),
    import('./legacy'),
    import('@engine'),
    import('../data/api'),
    import('../data/send'),
  ]);
  const { conversation } = await import('../data/store');
  const lib = await loadLib();
  return {
    me,
    members: (cid) => {
      const c = conversation(cid);
      return c ? new Set(c.members.map((member) => member.username)) : null;
    },
    list: (cid, { before, mine }) => {
      const query = new URLSearchParams({ mine: mine ? '1' : '0', ...(before ? { before } : {}) });
      return lib.keysRequest<PlainPage>('GET', `${plainPath(cid)}?${query.toString()}`);
    },
    send: (cid, items) => lib.keysRequest<SealAnswer>('POST', sealPath(cid), { messages: items }),
    seal: (cid, payload) => messages.sealMessage(cid, payload),
    verify: async (cid, meta, payload) => {
      const space = await chatSpaceOf(cid);
      const back = messages.payloadOf(await space.openJSON(messages.MSG_FIELD, `e2e1.${meta.e}.${meta.iv}.${meta.ct}`));
      if (!sameJSON(back, messages.payloadOf(payload))) return false;
      const verdict = await lib.checkMessageSig({ space: `chat:${cid}`, e: meta.e, iv: meta.iv, ct: meta.ct, user: me, dev: meta.dev, sig: meta.sig, at: Date.now() });
      return verdict === 'ok';
    },
    sealReaction: (cid, mid, emoji) => messages.sealReaction(cid, mid, emoji),
    openV1: (cid, envelope) => legacy.openLegacy(cid, envelope),
    download: (cid, mid, index) => getEngine().http.get<Blob>(fileUrl(cid, mid, index, true), { expect: 'blob', timeoutMs: 0 }),
    sealFile: (cid, file, meta) => files.sealFile(cid, file, meta),
    checkFile: (upload, source) => sameBytes(upload, source, files.decipher(upload.entry.key, upload.entry.size)),
    upload: (cid, objects) => send.uploadObjects(cid, objects),
  };
}
