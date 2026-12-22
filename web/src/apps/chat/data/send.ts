// The one send path, for the chat screen, the dock and the in-call chat (the
// old dock had its own copy without replies, files, the key wait or retries).
// Every text is encrypted, as before. It goes over the socket when it is open
// (chat_send has no reply: the server's chat_message echo settles it) and over
// HTTP otherwise. A send the echo never settles is checked against the server
// and then offered for retry.
//
// End-to-end chats (docs/build-notes/e2ee-built-D.md) send version 2 instead: the
// message, its mentions and its files sealed by ../e2ee, plus a sealed push.
// Only with the 'e2ee' flag on; otherwise nothing here changes.
import { chatSocket } from '@lib/legacy/chat/socket';
import {
  e2eSupported,
  encryptText,
  ensureConversationKey,
  hasConversationKey,
  initE2E,
  requestKeyShare,
  type Envelope,
} from '@lib/legacy/chat/e2e';
import { getEngine } from '@engine';
import { loadTransfers, tracker, transfers, type TransferEngine } from '@lib/legacy/transfers';
import { chatApi, uploadAttachments, type SealedBody } from './api';
import { acceptedMembers, rememberSent } from './decrypt';
import { bodyText } from './format';
import { e2eeFlag, type SealedFile } from '../e2ee/state';
import type { SealedObject } from '../e2ee/files';
import { keepOldStore } from '../e2ee/old-store';
import {
  addLocal,
  catchUp,
  conversation,
  conversationName,
  dropLocal,
  noteRead,
  patchConversation,
  me,
  mergeMessages,
  thread,
  updateLocal,
  type LocalSend,
} from './store';
import type { Conversation, KlipyItem, Message } from './types';
import { mentionList, reportUses } from './uses';

const KEY_WAIT_MS = 12_000;
const ECHO_CHECK_MS = 8000;
const ECHO_FAIL_MS = 15_000;
const TYPING_EVERY_MS = 2500;
/**
 * The server passes on one "typing" per conversation every 0.8 s and drops
 * the rest (aird/plugins/chat/ws.py). One due sooner waits this long after the
 * last instead (a margin for the network), so it isn't lost.
 */
const TYPING_GAP_MS = 1000;

let typingAt = 0;
let typingConv = '';
/** When the last "typing" went out, and in which conversation. */
let frameAt = 0;
let frameConv = '';
/** A "typing" waiting out the server's gap. */
let waiting: { readonly conv: string; readonly timer: ReturnType<typeof setTimeout> } | null = null;

/**
 * Start a send. The others drop my "typing…" when this message reaches them,
 * so the next keystroke says it again instead of waiting out the 2.5 s; one
 * still waiting is dropped, or it would show after the message.
 */
function startLocal(item: Parameters<typeof addLocal>[0]): LocalSend {
  if (item.conversationId === typingConv) typingConv = '';
  if (waiting?.conv === item.conversationId) {
    clearTimeout(waiting.timer);
    waiting = null;
  }
  return addLocal(item);
}

export class SendError extends Error {
  constructor(
    message: string,
    readonly reason: 'no-key' | 'no-crypto' | 'server' | 'offline',
  ) {
    super(message);
    this.name = 'SendError';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Make sure this conversation's key is here, asking members' devices if needed. */
export async function ensureKey(convId: string, onWait?: () => void): Promise<void> {
  if (!e2eSupported()) throw new SendError('This browser cannot encrypt chat messages.', 'no-crypto');
  // A plain chat (version 1) needs the old engine, and so its store in this browser.
  keepOldStore();
  await initE2E(me.value);
  if (hasConversationKey(convId)) return;
  const members = acceptedMembers(conversation(convId)?.members ?? []);
  try {
    if (await ensureConversationKey(convId, members)) return;
  } catch {
    /* ask below */
  }
  onWait?.();
  requestKeyShare(convId);
  const until = Date.now() + KEY_WAIT_MS;
  while (Date.now() < until) {
    await sleep(1000);
    if (hasConversationKey(convId)) return;
    try {
      if (await ensureConversationKey(convId, members)) return;
    } catch {
      /* keep waiting */
    }
  }
  throw new SendError('Could not encrypt this message.', 'no-key');
}

interface Sealed {
  readonly e2e: SealedBody;
  readonly mentions: string[];
  /** The sealed push of an end-to-end chat. */
  readonly push?: unknown;
}

/** Who wrote, and where in a group: the sealed push's title. */
function pushTitle(c: Conversation | undefined): string {
  const mine = c?.members.find((m) => m.username === me.value);
  const who = mine?.display_name || me.value;
  return c?.kind === 'group' ? `${who} · ${conversationName(c)}` : who;
}

/** Whether this send goes as version 2 (an end-to-end chat, or one that becomes one now); false with the flag off. */
async function endToEnd(convId: string): Promise<boolean> {
  if (!e2eeFlag()) return false;
  const e2ee = await import('../e2ee/send');
  return e2ee.usesV2(conversation(convId), convId, me.value);
}

async function seal(convId: string, body: string, onWait?: () => void, files?: readonly SealedFile[], v2?: boolean): Promise<Sealed> {
  const c = conversation(convId);
  const members = acceptedMembers(c?.members ?? []);
  // Usernames as before, plus @@groups and @everyone for the server to work out.
  const mentions = mentionList(body, members, c?.kind === 'group');
  if (v2 ?? (await endToEnd(convId))) {
    const e2ee = await import('../e2ee/send');
    const preview = bodyText(body) || (files ?? []).map((f) => f.name).join(', ');
    const sealed = await e2ee.sealSend(convId, { text: body, mentions, preview, title: pushTitle(c), ...(files?.length ? { files } : {}) });
    return { e2e: sealed.e2e, mentions, ...(sealed.push ? { push: sealed.push } : {}) };
  }
  await ensureKey(convId, onWait);
  const e2e: Envelope = await encryptText(convId, body);
  return { e2e, mentions };
}

/** The server says this chat is end to end now (it took a plain write back): note it, so the next try seals. */
function refusedPlain(convId: string, error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  const code = error instanceof Error ? error.message : '';
  if (status !== 422 && code !== 'plain_rejected') return false;
  if (!e2eeFlag()) return false;
  patchConversation(convId, { e2ee: 'e2e' });
  return true;
}

/** The server's copy is here: show it, and say what it refers to ("Linked from"). */
function landed(convId: string, message: Message | null | undefined, body?: string, edited = false): void {
  if (!message) return;
  const t = thread(convId);
  if (body !== undefined) rememberSent(message, body);
  if (t.status.value === 'ready') t.messages.value = mergeMessages(t.messages.value, [message]).list;
  if (body !== undefined) void reportUses(convId, message.id, body, edited);
}

function watchEcho(convId: string, local: LocalSend): void {
  setTimeout(() => {
    if (!thread(convId).local.value.some((l) => l.id === local.id)) return;
    void catchUp(convId);
  }, ECHO_CHECK_MS);
  setTimeout(() => {
    const still = thread(convId).local.value.find((l) => l.id === local.id);
    if (still?.state === 'sending') updateLocal(convId, local.id, { state: 'failed', error: 'Not sent' });
  }, ECHO_FAIL_MS);
}

export interface TextInput {
  /** Wire body (see format.ts toWireBody). */
  readonly body: string;
  readonly replyTo?: string | null;
}

async function deliverText(convId: string, local: LocalSend, again = true): Promise<void> {
  const { e2e, mentions, push } = await seal(convId, local.body, () => updateLocal(convId, local.id, { waitingForKey: true }));
  updateLocal(convId, local.id, { waitingForKey: false });
  const socket = chatSocket();
  const frame = {
    type: 'chat_send',
    conversation_id: convId,
    e2e,
    mentions,
    ...(push ? { push } : {}),
    ...(local.replyTo ? { reply_to_id: local.replyTo } : {}),
  };
  if (socket.isOpen() && socket.send(frame)) {
    updateLocal(convId, local.id, { via: 'ws' });
    watchEcho(convId, local);
    return;
  }
  let data: { message: Message };
  try {
    data = await chatApi.sendText(convId, { e2e, mentions, ...(push ? { push } : {}), ...(local.replyTo ? { reply_to_id: local.replyTo } : {}) });
  } catch (error) {
    if (again && refusedPlain(convId, error)) return deliverText(convId, local, false);
    throw error;
  }
  landed(convId, data.message, local.body);
  dropLocal(convId, local.id);
}

function failLocal(convId: string, id: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  updateLocal(convId, id, { state: 'failed', error: message, waitingForKey: false });
}

/** Send a text. Resolves once it has left (or failed: the bubble offers Retry). */
export async function sendText(convId: string, input: TextInput): Promise<void> {
  const body = input.body.trim() ? input.body : '';
  if (!body) return;
  const local = startLocal({ conversationId: convId, kind: 'text', body, replyTo: input.replyTo ?? null });
  try {
    await deliverText(convId, local);
  } catch (error) {
    failLocal(convId, local.id, error);
    throw error;
  }
}

export async function sendGif(convId: string, item: KlipyItem, replyTo: string | null = null): Promise<void> {
  const local = startLocal({ conversationId: convId, kind: 'gif', body: item.title ?? 'GIF', replyTo, gifUrl: item.preview || item.url });
  try {
    const data = await chatApi.sendGif(convId, item.id, replyTo);
    landed(convId, data.message);
    dropLocal(convId, local.id);
  } catch (error) {
    failLocal(convId, local.id, error);
    throw error;
  }
}

export interface FilesInput {
  readonly files?: readonly File[];
  readonly sourcePaths?: readonly string[];
  readonly caption?: string;
  readonly replyTo?: string | null;
  readonly voice?: boolean;
  readonly signal?: AbortSignal;
}

// -- Big files ------------------------------------------------------------------
//
// The server takes one request of at most directUploadMaxBytes (100 MB by
// default) and drops bigger ones at once; the browser reports that as being
// offline. Bigger files go up the way Files uploads them, in parts that pick up
// after a dropped connection, into the folder a direct attachment lands in
// (.aird-chats/c/<conversation>/, one folder per send so names don't clash),
// and the message attaches them from there.

const DIRECT_MAX_DEFAULT = 100 * 1024 * 1024;
const SETTINGS_MS = 10 * 60_000;
let settings: { readonly at: number; readonly directMax: number } | null = null;

async function bigFileSetup(): Promise<{ engine: TransferEngine; directMax: number }> {
  const engine = await loadTransfers();
  if (!settings || Date.now() - settings.at > SETTINGS_MS) {
    let directMax = settings?.directMax ?? DIRECT_MAX_DEFAULT;
    try {
      const config = await getEngine().http.get<Record<string, unknown>>('/api/runtime-config');
      engine.applyStrategy(config);
      const value = Number(config['directUploadMaxBytes']);
      if (Number.isFinite(value) && value > 0) directMax = value;
      settings = { at: Date.now(), directMax };
    } catch {
      // The last known limit (or the default) still works.
    }
    return { engine, directMax };
  }
  return { engine, directMax: settings.directMax };
}

/** Under the limit with room for the form around it. */
const fitsOneRequest = (file: File, directMax: number) => file.size <= directMax - 1024 * 1024;

/** Upload big files in parts; resolves with where each one landed (paths from the person's top folder). */
async function uploadBig(convId: string, files: readonly File[], engine: TransferEngine, onProgress: (loaded: number) => void, signal?: AbortSignal): Promise<string[]> {
  const folder = `.aird-chats/c/${convId}/${Date.now().toString(36)}`;
  const names = new Set(files.map((file) => file.name));
  const mine = () => transfers.value.filter((item) => item.direction === 'upload' && item.where === folder && names.has(item.name));
  const stopWatching = transfers.subscribe(() => onProgress(mine().reduce((sum, item) => sum + item.loaded, 0)));
  const cancel = () => mine().forEach((item) => tracker.cancelTransfer(item.id));
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const outcomes = await Promise.all(files.map((file) => engine.upload({ file, folder, name: file.name })));
    if (signal?.aborted || outcomes.includes('cancelled')) throw new DOMException('Upload stopped', 'AbortError');
    if (outcomes.includes('failed')) {
      const failed = mine().find((item) => item.status === 'failed');
      throw new Error(failed?.error || 'The upload failed');
    }
    return files.map((file) => `${folder}/${file.name}`);
  } finally {
    stopWatching();
    signal?.removeEventListener('abort', cancel);
  }
}

/** Send files and/or server paths as one message, with an encrypted caption. */
export async function sendFiles(convId: string, input: FilesInput): Promise<void> {
  const files = input.files ?? [];
  const paths = input.sourcePaths ?? [];
  if (!files.length && !paths.length) return;
  const caption = input.caption?.trim() ? input.caption : '';
  const local = startLocal({
    conversationId: convId,
    kind: input.voice ? 'voice' : 'files',
    body: caption,
    replyTo: input.replyTo ?? null,
    files: [
      ...files.map((f) => ({ name: f.name, size: f.size, type: f.type })),
      ...paths.map((p) => ({ name: p.split('/').filter(Boolean).pop() ?? p, size: 0, type: '' })),
    ],
    progress: 0,
  });
  try {
    if (await endToEnd(convId)) {
      await sendSealedFiles(convId, local, { ...input, caption });
      return;
    }
    // Every message is encrypted, an empty caption too, as on the old page.
    const { e2e, mentions } = await seal(convId, caption, () => updateLocal(convId, local.id, { waitingForKey: true }), undefined, false);
    updateLocal(convId, local.id, { waitingForKey: false });
    const { engine, directMax } = files.some((file) => file.size > DIRECT_MAX_DEFAULT / 4) ? await bigFileSetup() : { engine: null, directMax: Infinity };
    const big = engine ? files.filter((file) => !fitsOneRequest(file, directMax)) : [];
    const small = files.filter((file) => !big.includes(file));
    const total = files.reduce((sum, file) => sum + file.size, 0) || 1;
    const bigBytes = big.reduce((sum, file) => sum + file.size, 0);
    const landedPaths = big.length && engine ? await uploadBig(convId, big, engine, (loaded) => updateLocal(convId, local.id, { progress: Math.min(loaded, bigBytes) / total }), input.signal) : [];
    const message = await uploadAttachments(convId, {
      files: small,
      sourcePaths: [...paths, ...landedPaths],
      e2e,
      mentions,
      replyTo: input.replyTo ?? null,
      voice: input.voice === true,
      onProgress: (fraction) => updateLocal(convId, local.id, { progress: (bigBytes + fraction * (total - bigBytes)) / total }),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    landed(convId, message, caption);
    dropLocal(convId, local.id);
    void catchUp(convId);
  } catch (error) {
    // The composer gets the files back (they can't be retried from the bubble).
    dropLocal(convId, local.id);
    if (error instanceof DOMException && error.name === 'AbortError') return;
    throw error;
  }
}

/** A file picked from the person's storage, fetched here so it can be encrypted (it is plain on the server). */
async function fetchOwnFile(path: string, signal?: AbortSignal): Promise<File> {
  const clean = path.replace(/^\/+/, '');
  const name = clean.split('/').filter(Boolean).pop() ?? 'file';
  const blob = await getEngine().http.get<Blob>(`/files/${clean.split('/').map(encodeURIComponent).join('/')}`, {
    query: { mode: 'raw' },
    headers: { Accept: 'application/json' },
    expect: 'blob',
    timeoutMs: 0,
    ...(signal ? { signal } : {}),
  });
  return new File([blob], name, { type: blob.type || 'application/octet-stream' });
}

/** Upload big encrypted objects in parts (made slice by slice as they go); resolves with where each landed. */
async function uploadSealedBig(convId: string, objects: readonly SealedObject[], engine: TransferEngine, onProgress: (loaded: number) => void, signal?: AbortSignal): Promise<string[]> {
  const folder = `.aird-chats/c/${convId}/${Date.now().toString(36)}`;
  const labels = new Set(objects.map((o) => o.label));
  const mine = () => transfers.value.filter((item) => item.direction === 'upload' && item.where === folder && labels.has(item.name));
  const stopWatching = transfers.subscribe(() => onProgress(mine().reduce((sum, item) => sum + item.loaded, 0)));
  const cancel = () => mine().forEach((item) => tracker.cancelTransfer(item.id));
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const outcomes = await Promise.all(objects.map((cipher) => engine.uploadEncrypted({ cipher, folder, name: cipher.name, label: cipher.label, where: folder })));
    if (signal?.aborted || outcomes.includes('cancelled')) throw new DOMException('Upload stopped', 'AbortError');
    if (outcomes.includes('failed')) {
      const failed = mine().find((item) => item.status === 'failed');
      throw new Error(failed?.error || 'The upload failed');
    }
    return objects.map((o) => `${folder}/${o.name}`);
  } finally {
    stopWatching();
    signal?.removeEventListener('abort', cancel);
  }
}

/** Encrypted objects uploaded in parts into this chat's folder (old messages sealed later, ../e2ee/seal-history); their paths. */
export async function uploadObjects(convId: string, objects: readonly SealedObject[], signal?: AbortSignal): Promise<string[]> {
  const { engine } = await bigFileSetup();
  return uploadSealedBig(convId, objects, engine, () => undefined, signal);
}

/**
 * Files for an end-to-end chat: each one encrypted here (a thumbnail too for
 * bigger pictures), uploaded as '<id>.e2e' objects, and listed with their keys
 * inside the sealed message. Big ones go up in parts, encrypted as they go.
 */
async function sendSealedFiles(convId: string, local: LocalSend, input: FilesInput & { readonly caption: string }): Promise<void> {
  const e2ee = await import('../e2ee/files');
  const picked = [...(input.files ?? [])];
  for (const path of input.sourcePaths ?? []) picked.push(await fetchOwnFile(path, input.signal));
  const sealed: { entry: SealedFile; objects: readonly SealedObject[] }[] = [];
  for (const file of picked) {
    if (input.signal?.aborted) throw new DOMException('Upload stopped', 'AbortError');
    sealed.push(await e2ee.sealFile(convId, file, { name: file.name, type: file.type, ...(input.voice ? { voice: true } : {}) }));
  }
  const objects = sealed.flatMap((s) => s.objects);
  const { e2e, mentions, push } = await seal(convId, input.caption, undefined, sealed.map((s) => s.entry), true);
  const { engine, directMax } = objects.some((o) => o.size > DIRECT_MAX_DEFAULT / 4) ? await bigFileSetup() : { engine: null, directMax: Infinity };
  const big = engine ? objects.filter((o) => o.size > directMax - 1024 * 1024) : [];
  const small = await Promise.all(objects.filter((o) => !big.includes(o)).map((o) => e2ee.objectFile(o)));
  const total = objects.reduce((sum, o) => sum + o.size, 0) || 1;
  const bigBytes = big.reduce((sum, o) => sum + o.size, 0);
  const landedPaths = big.length && engine ? await uploadSealedBig(convId, big, engine, (loaded) => updateLocal(convId, local.id, { progress: Math.min(loaded, bigBytes) / total }), input.signal) : [];
  const message = await uploadAttachments(convId, {
    files: small,
    sourcePaths: landedPaths,
    e2e,
    mentions,
    ...(push ? { push } : {}),
    replyTo: input.replyTo ?? null,
    voice: input.voice === true,
    onProgress: (fraction) => updateLocal(convId, local.id, { progress: (bigBytes + fraction * (total - bigBytes)) / total }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  landed(convId, message, input.caption);
  dropLocal(convId, local.id);
  void catchUp(convId);
}

/** Try a failed text again (files need to be picked again, as they're not kept). */
export async function retryLocal(convId: string, localId: string): Promise<void> {
  const local = thread(convId).local.value.find((l) => l.id === localId);
  if (!local || local.kind !== 'text') return;
  updateLocal(convId, localId, { state: 'sending', error: '', sentAt: Date.now() });
  try {
    await deliverText(convId, { ...local, state: 'sending' });
  } catch (error) {
    failLocal(convId, localId, error);
    throw error;
  }
}

/** Edit my text: encrypted like a send (a version 2 message keeps its files, card and reply). */
export async function editText(convId: string, messageId: string, body: string): Promise<void> {
  const before = thread(convId).messages.value.find((m) => m.id === messageId);
  if (e2eeFlag() && before) {
    const e2ee = await import('../e2ee/send');
    if (e2ee.isV2Edit(before) || (await endToEnd(convId))) {
      const c = conversation(convId);
      const mentions = mentionList(body, acceptedMembers(c?.members ?? []), c?.kind === 'group');
      const sealed = await e2ee.sealEdit(convId, before, { text: body, mentions, preview: bodyText(body), title: pushTitle(c) });
      const data = await chatApi.edit(convId, messageId, { e2e: sealed.e2e, mentions, ...(sealed.push ? { push: sealed.push } : {}) });
      landed(convId, data.message, body, true);
      return;
    }
  }
  const { e2e, mentions } = await seal(convId, body, undefined, undefined, false);
  const data = await chatApi.edit(convId, messageId, { e2e, mentions });
  landed(convId, data.message, body, true);
}

/**
 * "Typing…" for the others, at most every 2.5 s, and again after a send: right
 * away, or once the server takes it when the last one went out under 1 s ago
 * (a reply typed straight after a message went unannounced).
 */
export function sendTyping(convId: string): void {
  const now = Date.now();
  if (convId === typingConv && now - typingAt < TYPING_EVERY_MS) return;
  typingAt = now;
  typingConv = convId;
  if (waiting) clearTimeout(waiting.timer);
  waiting = null;
  const wait = convId === frameConv ? TYPING_GAP_MS - (now - frameAt) : 0;
  if (wait <= 0) {
    typingFrame(convId);
    return;
  }
  waiting = {
    conv: convId,
    timer: setTimeout(() => {
      waiting = null;
      typingFrame(convId);
    }, wait),
  };
}

function typingFrame(convId: string): void {
  if (!chatSocket().send({ type: 'chat_typing', conversation_id: convId })) {
    // Not sent (no socket right now): the next keystroke tries again.
    if (typingConv === convId) typingConv = '';
    return;
  }
  frameAt = Date.now();
  frameConv = convId;
}

const readSent = new Map<string, string>();

/** Tell the others I've read up to this message (only once it showed decrypted). */
export function sendRead(convId: string, messageId: string, decrypted: boolean): void {
  // Unseen count drops only here, when this message is marked seen.
  const current = conversation(convId);
  if (current?.unread) patchConversation(convId, { unread: 0 });
  if (!messageId || readSent.get(convId) === messageId) return;
  readSent.set(convId, messageId);
  noteRead(convId, messageId);
  const socket = chatSocket();
  if (socket.isOpen() && socket.send({ type: 'chat_read', conversation_id: convId, message_id: messageId, decrypted })) return;
  void chatApi.read(convId, messageId, decrypted).catch(() => readSent.delete(convId));
}
