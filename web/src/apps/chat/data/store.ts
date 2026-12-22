// Chat's data on this page: conversations, open threads, presence and typing.
// Memory only (no copy of messages in browser storage), at most 500 messages
// per conversation. The chat screen, the dock and the always-on layer share
// it; the socket and polling keep it fresh (sync.ts).
import { batch, signal, type Signal } from '@preact/signals';
import { conversationsOnScreen } from '@shell';
import { chatApi } from './api';
import { clearPreview, decryptMessages, decryptPreview, keyArrived, openSealedReactions, setConversationNamer, texts, textOf } from './decrypt';
import { isE2EChat, titleText } from '../e2ee/state';
import { chatPins, loadRefs } from './refs';
import type { Conversation, Message, Pin, Receipt, Reaction } from './types';

export const MAX_MESSAGES = 500;
const PAGE = 50;
const CATCH_UP_PAGE = 100;
const TYPING_MS = 4000;

export type LoadStatus = 'idle' | 'loading' | 'ready' | 'error';

/** A message I'm sending that the server hasn't confirmed yet. */
export interface LocalSend {
  readonly id: string;
  readonly conversationId: string;
  readonly kind: 'text' | 'gif' | 'files' | 'voice';
  /** The body as typed (wire format), or a GIF's title. */
  readonly body: string;
  readonly replyTo: string | null;
  readonly createdAt: string;
  readonly sentAt: number;
  readonly state: 'sending' | 'failed';
  /** Waiting for the conversation key before it can go. */
  readonly waitingForKey?: boolean;
  readonly via?: 'ws' | 'http';
  readonly error?: string;
  /** 0..1 for uploads. */
  readonly progress?: number;
  readonly files?: readonly { readonly name: string; readonly size: number; readonly type: string }[];
  readonly gifUrl?: string;
}

export interface Thread {
  readonly id: string;
  readonly messages: Signal<readonly Message[]>;
  readonly local: Signal<readonly LocalSend[]>;
  readonly pins: Signal<readonly Pin[]>;
  readonly receipts: Signal<readonly Receipt[]>;
  readonly status: Signal<LoadStatus>;
  readonly error: Signal<string>;
  readonly hasOlder: Signal<boolean>;
  readonly loadingOlder: Signal<boolean>;
  /** Username → typing until (ms). */
  readonly typing: Signal<ReadonlyMap<string, number>>;
}

export const me = signal('');
export const conversations = signal<readonly Conversation[]>([]);
export const listStatus = signal<LoadStatus>('idle');
export const listError = signal('');
export const presence = signal<ReadonlyMap<string, boolean>>(new Map());
/** The conversation open on the chat screen ('' when none). */
export const activeId = signal('');
/** Conversations open in the dock panel on other screens. */
export const dockId = signal('');
/** Bumped when a list, poll or meeting linked to a chat changes (cards and the shelf reload). */
export const collabTick = signal(0);

const threads = new Map<string, Thread>();

export function setMe(username: string): void {
  me.value = username;
}

export function thread(id: string): Thread {
  let found = threads.get(id);
  if (!found) {
    found = {
      id,
      messages: signal<readonly Message[]>([]),
      local: signal<readonly LocalSend[]>([]),
      pins: signal<readonly Pin[]>([]),
      receipts: signal<readonly Receipt[]>([]),
      status: signal<LoadStatus>('idle'),
      error: signal(''),
      hasOlder: signal(false),
      loadingOlder: signal(false),
      typing: signal<ReadonlyMap<string, number>>(new Map()),
    };
    threads.set(id, found);
  }
  return found;
}

export function loadedThreads(): Thread[] {
  return [...threads.values()].filter((t) => t.status.value !== 'idle');
}

function windowLive(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus();
}

/**
 * Threads someone is looking at: the chat screen, the dock, and on a wide
 * screen every chat tile on screen while the window is visible and focused
 * (receipts go out from there once a message is marked seen, and they catch up). Calls and
 * shortcuts use only the focused chat (activeId).
 */
export function viewedIds(): string[] {
  const tiles = conversationsOnScreen();
  return [...new Set([activeId.value, dockId.value, ...(tiles.length && windowLive() ? tiles : [])].filter(Boolean))];
}

export function conversation(id: string): Conversation | undefined {
  return conversations.value.find((c) => c.id === id);
}

/** The name to show for a conversation. */
export function conversationName(c: Conversation | undefined, viewer = me.value): string {
  if (!c) return '';
  // A sealed name (end-to-end chats) shows once opened here, the members' names until then.
  const title = titleText(c.title);
  if (c.kind === 'group') {
    if (title) return title;
    return c.members
      .filter((m) => m.username !== viewer)
      .map((m) => m.display_name || m.username)
      .join(', ');
  }
  return c.peer_display_name || c.peer_username || title;
}

// Search entries name the conversation; end-to-end chats are indexed on this device.
setConversationNamer(
  (id) => conversationName(conversation(id)),
  (id) => isE2EChat(conversation(id) ?? { id }),
);

export function memberName(c: Conversation | undefined, username: string): string {
  const found = c?.members.find((m) => m.username === username);
  return found?.display_name || username;
}

function byTime(a: Message, b: Message): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/** Merge pages by id (newer copies win), oldest first, capped at the newest `cap` (500). */
export function mergeMessages(existing: readonly Message[], incoming: readonly Message[], cap = MAX_MESSAGES): { list: Message[]; trimmed: boolean } {
  if (!incoming.length) return { list: [...existing], trimmed: false };
  const byId = new Map(existing.map((m) => [m.id, m]));
  for (const m of incoming) byId.set(m.id, m);
  const list = [...byId.values()].sort(byTime);
  const trimmed = list.length > cap;
  return { list: trimmed ? list.slice(list.length - cap) : list, trimmed };
}

function decryptFor(id: string, list: readonly Message[]): void {
  const c = conversation(id);
  void decryptMessages({ id, members: c?.members ?? [] }, list);
}

function setMessages(t: Thread, list: readonly Message[], incoming: readonly Message[]): void {
  // The newest 500 stay in memory, unless the person scrolled back past them.
  const { list: merged, trimmed } = mergeMessages(list, incoming, list.length > MAX_MESSAGES ? Infinity : MAX_MESSAGES);
  t.messages.value = merged;
  if (trimmed) t.hasOlder.value = true;
  decryptFor(t.id, incoming);
}

// ---- conversations ----

let listLoad: Promise<void> | null = null;
let listTimer: ReturnType<typeof setTimeout> | null = null;

export function loadList(): Promise<void> {
  listLoad ??= (async () => {
    if (listStatus.value !== 'ready') listStatus.value = 'loading';
    try {
      const data = await chatApi.conversations();
      batch(() => {
        conversations.value = data.conversations.map((c) => (c.unread && justRead(c.id) ? { ...c, unread: 0 } : c));
        listStatus.value = 'ready';
        listError.value = '';
        const online = new Map(presence.value);
        for (const c of data.conversations) {
          for (const m of c.members) if (typeof m.online === 'boolean') online.set(m.username, m.online);
        }
        presence.value = online;
      });
      for (const c of data.conversations) void decryptPreview(c);
    } catch (error) {
      if (listStatus.value !== 'ready') listStatus.value = 'error';
      listError.value = error instanceof Error ? error.message : String(error);
    } finally {
      listLoad = null;
    }
  })();
  return listLoad;
}

/** Reload the list soon (several frames in a row cost one request). */
export function reloadListSoon(delay = 400): void {
  if (listTimer) return;
  listTimer = setTimeout(() => {
    listTimer = null;
    void loadList();
  }, delay);
}

/**
 * The server's unseen counts, one per chat. A reload keeps them: the badge
 * drops only when those messages are marked seen. Returns the total.
 */
export function applyServerUnread(items: readonly { readonly id: string; readonly count: number }[]): number {
  const counts = new Map(items.map((item) => [item.id, item.count]));
  const before = conversations.peek();
  const next = before.map((c) => {
    const count = justRead(c.id) ? 0 : (counts.get(c.id) ?? 0);
    return c.unread === count ? c : { ...c, unread: count };
  });
  if (next.some((c, index) => c !== before[index])) conversations.value = next;
  // Added up from the rows as they are now: an open thread may have marked its messages seen on this change.
  return conversations.peek().reduce((sum, c) => sum + c.unread, 0);
}

/** How long a count from the server may still be from before it heard of a read. */
const READ_SETTLES_MS = 5000;
const readMarks = new Map<string, { readonly messageId: string; readonly at: number }>();

/** sendRead marked this message seen. */
export function noteRead(convId: string, messageId: string): void {
  readMarks.set(convId, { messageId, at: Date.now() });
}

/** Everything here was marked seen a moment ago, so a server count above zero is out of date. */
function justRead(convId: string): boolean {
  const mark = readMarks.get(convId);
  if (!mark || Date.now() - mark.at > READ_SETTLES_MS) return false;
  const newest = threads.get(convId)?.messages.peek().findLast((m) => m.sender_username !== me.peek());
  return newest?.id === mark.messageId;
}

/** What the list shows of a message: its text, or the title of the poll, list or meeting it shares. */
function previewText(m: Message): string {
  return m.body || m.metadata?.card?.title || '';
}

/** Remove one message and, when it was the newest, show the one before it in the list. */
export function dropMessage(convId: string, messageId: string): void {
  const t = threads.get(convId);
  const list = t?.messages.value ?? [];
  const removed = list.find((m) => m.id === messageId);
  if (!removed) return;
  const remaining = list.filter((m) => m.id !== messageId);
  if (t) t.messages.value = remaining;
  const newest = remaining.reduce<Message | undefined>((best, m) => (best === undefined || byTime(m, best) > 0 ? m : best), undefined);
  if (newest && byTime(removed, newest) < 0) return;
  clearPreview(convId);
  patchConversation(convId, newest
    ? { last_type: newest.msg_type, last_e2e: newest.metadata?.e2e ?? null, last_preview: newest.e2e ? '' : previewText(newest) }
    : { last_type: null, last_e2e: null, last_preview: '' });
  const updated = conversation(convId);
  if (updated) void decryptPreview(updated);
}

export function patchConversation(id: string, patch: Partial<Conversation>): void {
  conversations.value = conversations.value.map((c) => (c.id === id ? { ...c, ...patch } : c));
}

export function removeConversation(id: string): void {
  conversations.value = conversations.value.filter((c) => c.id !== id);
}

export function upsertConversation(c: Conversation): void {
  const others = conversations.value.filter((x) => x.id !== c.id);
  conversations.value = [c, ...others];
  void decryptPreview(c);
}

// ---- threads ----

const loads = new Map<string, Promise<void>>();

/** Load the newest page of a conversation (or catch up if it's already here). */
export function openThread(id: string): Promise<void> {
  const t = thread(id);
  if (t.status.value === 'ready') return catchUp(id);
  const running = loads.get(id);
  if (running) return running;
  const job = (async () => {
    t.status.value = 'loading';
    try {
      const page = await chatApi.messages(id, { limit: PAGE });
      batch(() => {
        setMessages(t, t.messages.value, page.messages);
        t.pins.value = page.pins ?? [];
        t.receipts.value = page.receipts ?? [];
        t.hasOlder.value = page.messages.length >= PAGE;
        t.status.value = 'ready';
        t.error.value = '';
      });
    } catch (error) {
      t.status.value = 'error';
      t.error.value = error instanceof Error ? error.message : String(error);
    } finally {
      loads.delete(id);
    }
  })();
  loads.set(id, job);
  return job;
}

export async function loadOlder(id: string): Promise<void> {
  const t = thread(id);
  const oldest = t.messages.value[0];
  if (!oldest || t.loadingOlder.value || !t.hasOlder.value) return;
  t.loadingOlder.value = true;
  try {
    const page = await chatApi.messages(id, { before_id: oldest.id, limit: PAGE });
    batch(() => {
      // No cap here: trimming the page just fetched would fetch it again, forever.
      const { list } = mergeMessages(page.messages, t.messages.value, Infinity);
      t.messages.value = list;
      t.hasOlder.value = page.messages.length >= PAGE;
    });
    decryptFor(id, page.messages);
  } finally {
    t.loadingOlder.value = false;
  }
}

const catching = new Map<string, Promise<void>>();

function newestServerId(t: Thread): string {
  const list = t.messages.value;
  return list.length ? (list[list.length - 1]?.id ?? '') : '';
}

/** Fetch what arrived after the newest message here. */
export function catchUp(id: string): Promise<void> {
  const t = thread(id);
  if (t.status.value !== 'ready') return openThread(id);
  const running = catching.get(id);
  if (running) return running;
  const job = (async () => {
    try {
      for (let round = 0; round < 5; round += 1) {
        const after = newestServerId(t);
        const page = after ? await chatApi.messages(id, { after_id: after, limit: CATCH_UP_PAGE }) : await chatApi.messages(id, { limit: PAGE });
        if (page.pins) t.pins.value = page.pins;
        if (page.receipts) t.receipts.value = page.receipts;
        if (!page.messages.length) break;
        setMessages(t, t.messages.value, page.messages);
        settleLocalFromServer(id, page.messages);
        if (!after || page.messages.length < CATCH_UP_PAGE) break;
      }
    } catch {
      /* the next poll tries again */
    } finally {
      catching.delete(id);
    }
  })();
  catching.set(id, job);
  return job;
}

/**
 * Re-read the newest page and reconcile it: edits and deletions made while
 * this page was asleep or offline show up, and shown text never blanks.
 */
export async function refreshLatest(id: string): Promise<void> {
  const t = thread(id);
  if (t.status.value !== 'ready') return openThread(id);
  try {
    const page = await chatApi.messages(id, { limit: PAGE });
    const fresh = page.messages;
    const oldestFresh = fresh[0];
    batch(() => {
      const kept = oldestFresh
        ? t.messages.value.filter((m) => byTime(m, oldestFresh) < 0 || fresh.some((f) => f.id === m.id))
        : [];
      setMessages(t, kept, fresh);
      if (page.pins) t.pins.value = page.pins;
      if (page.receipts) t.receipts.value = page.receipts;
    });
    settleLocalFromServer(id, fresh);
  } catch {
    /* keep what's shown */
  }
}

// ---- local sends (see send.ts) ----

let localSeq = 0;

export function addLocal(item: Omit<LocalSend, 'id' | 'createdAt' | 'sentAt' | 'state'>): LocalSend {
  localSeq += 1;
  const local: LocalSend = { ...item, id: `local-${Date.now().toString(36)}-${localSeq}`, createdAt: new Date().toISOString(), sentAt: Date.now(), state: 'sending' };
  const t = thread(item.conversationId);
  t.local.value = [...t.local.value, local];
  return local;
}

export function updateLocal(convId: string, id: string, patch: Partial<LocalSend>): void {
  const t = thread(convId);
  t.local.value = t.local.value.map((l) => (l.id === id ? { ...l, ...patch } : l));
}

export function dropLocal(convId: string, id: string): void {
  const t = thread(convId);
  t.local.value = t.local.value.filter((l) => l.id !== id);
}

function kindOf(m: Message): LocalSend['kind'] {
  if (m.msg_type === 'gif') return 'gif';
  const atts = m.metadata?.attachments ?? [];
  if (atts.some((a) => a.media_kind === 'voice')) return 'voice';
  return atts.length ? 'files' : 'text';
}

type Settled = (local: LocalSend, message: Message) => void;
const settledListeners = new Set<Settled>();

/** Hear when a pending send is settled by the server's copy (the socket echo): its message id is known then. */
export function onLocalSettled(listener: Settled): () => void {
  settledListeners.add(listener);
  return () => settledListeners.delete(listener);
}

function settled(local: LocalSend, message: Message): void {
  for (const listener of settledListeners) {
    try {
      listener(local, message);
    } catch {
      // One listener failing doesn't stop the others.
    }
  }
}

/**
 * My own messages arriving from the server settle my pending sends: a text
 * settles once it decrypts to the same body, files and GIFs by kind and order.
 */
function settleLocalFromServer(convId: string, incoming: readonly Message[]): void {
  const t = thread(convId);
  if (!t.local.value.length) return;
  const mine = incoming.filter((m) => m.sender_username === me.value);
  if (!mine.length) return;
  const settle = (): void => {
    let local = t.local.value;
    const shown = texts.value;
    for (const m of mine) {
      const kind = kindOf(m);
      const body = kind === 'text' ? textOf(m, shown) : null;
      if (body && body.state === 'waiting') continue;
      const match = local.find((l) => l.state === 'sending' && l.kind === kind && (kind !== 'text' || l.body === body?.body));
      if (match) {
        local = local.filter((l) => l !== match);
        settled(match, m);
      }
    }
    if (local !== t.local.value) t.local.value = local;
  };
  settle();
  // Texts settle after they decrypt; check again when they have.
  const stop = texts.subscribe(() => {
    settle();
  });
  setTimeout(stop, 4000);
}

// ---- live frames ----

function str(value: unknown): string {
  if (typeof value === 'string') return value;
  return typeof value === 'number' ? String(value) : '';
}

function isMessage(value: unknown): value is Message {
  return typeof value === 'object' && value !== null && typeof (value as Message).id === 'string' && typeof (value as Message).conversation_id === 'string';
}

const recentMessageIds: string[] = [];

/** A message frame already applied (a replay must not add another unread). */
function alreadyCounted(id: string): boolean {
  if (recentMessageIds.includes(id)) return true;
  recentMessageIds.push(id);
  if (recentMessageIds.length > 400) recentMessageIds.splice(0, recentMessageIds.length - 400);
  return false;
}

function onMessage(m: Message): void {
  const t = threads.get(m.conversation_id);
  const already = alreadyCounted(m.id) || (t?.status.value === 'ready' && t.messages.value.some((item) => item.id === m.id));
  if (t && t.status.value === 'ready') {
    setMessages(t, t.messages.value, [m]);
    settleLocalFromServer(m.conversation_id, [m]);
    const typing = new Map(t.typing.value);
    if (typing.delete(m.sender_username)) t.typing.value = typing;
  }
  const c = conversation(m.conversation_id);
  if (!c) {
    reloadListSoon();
    return;
  }
  const others = conversations.value.filter((x) => x.id !== c.id);
  const fromMe = m.sender_username === me.value;
  // Unseen until sendRead marks it seen. Opening the chat, or reloading, does not clear it.
  const unread = fromMe || already ? c.unread : c.unread + 1;
  const updated: Conversation = {
    ...c,
    updated_at: m.created_at,
    last_type: m.msg_type,
    last_e2e: m.metadata?.e2e ?? null,
    last_preview: m.e2e ? c.last_preview : previewText(m),
    unread,
  };
  conversations.value = [updated, ...others];
  void decryptPreview(updated);
}

function patchMessage(convId: string, messageId: string, patch: (m: Message) => Message): void {
  const t = threads.get(convId);
  if (!t) return;
  t.messages.value = t.messages.value.map((m) => (m.id === messageId ? patch(m) : m));
}

type Frame = Readonly<Record<string, unknown>> & { readonly type: string };

function onReceipt(frame: Frame, convId: string): void {
  const t = threads.get(convId);
  const username = str(frame['username']);
  if (!t || !username) return;
  const old = t.receipts.value.find((r) => r.username === username) ?? { username, last_read_id: '' };
  const next: Receipt =
    frame.type === 'chat_receipt'
      ? {
          ...old,
          last_read_id: str(frame['last_read_id']) || str(frame['message_id']) || old.last_read_id,
          last_read_at: str(frame['last_read_at']) || old.last_read_at || null,
          decrypted: (frame['decrypted'] as Receipt['decrypted']) ?? old.decrypted ?? null,
        }
      : { ...old, last_delivered_id: str(frame['message_id']) || old.last_delivered_id || '' };
  t.receipts.value = [...t.receipts.value.filter((r) => r.username !== username), next];
}

function onEdited(frame: Frame): void {
  const m = frame['message'];
  if (!isMessage(m)) return;
  patchMessage(m.conversation_id, m.id, (old) => ({ ...old, ...m, sender_display_name: m.sender_display_name ?? old.sender_display_name }));
  decryptFor(m.conversation_id, [m]);
}

function onTyping(frame: Frame, convId: string): void {
  const username = str(frame['username']);
  const t = threads.get(convId);
  if (!t || !username || username === me.value) return;
  t.typing.value = new Map(t.typing.value).set(username, Date.now() + TYPING_MS);
}

function onKeyReady(convId: string): void {
  const c = conversation(convId);
  keyArrived({ id: convId, members: c?.members ?? [] });
  if (c) void decryptPreview({ ...c, updated_at: `${c.updated_at}#key` });
}

const HANDLERS: Readonly<Record<string, (frame: Frame, convId: string) => void>> = {
  chat_message: (frame) => {
    const m = frame['message'];
    if (isMessage(m)) onMessage(m);
  },
  chat_message_edited: onEdited,
  chat_message_deleted: (frame, convId) => {
    const id = str(frame['message_id']) || str(frame['id']);
    dropMessage(convId, id);
    reloadListSoon();
  },
  chat_reaction: (frame, convId) => {
    const reactions = Array.isArray(frame['reactions']) ? (frame['reactions'] as Reaction[]) : [];
    patchMessage(convId, str(frame['message_id']), (m) => {
      const next = { ...m, reactions };
      // Someone else's reaction in an end-to-end chat arrives sealed: open it now, not at the next load.
      openSealedReactions([next]);
      return next;
    });
  },
  chat_receipt: onReceipt,
  chat_delivered: onReceipt,
  chat_pin: (frame, convId) => {
    const t = threads.get(convId);
    if (t && Array.isArray(frame['pins'])) t.pins.value = frame['pins'] as Pin[];
  },
  chat_presence: (frame) => {
    const username = str(frame['username']);
    if (username) presence.value = new Map(presence.value).set(username, frame['online'] === true);
  },
  chat_typing: onTyping,
  chat_e2e_key_ready: (_frame, convId) => onKeyReady(convId),
  chat_group: (frame, convId) => {
    patchConversation(convId, {
      ...(typeof frame['title'] === 'string' ? { title: frame['title'] } : {}),
      ...(typeof frame['avatar_url'] === 'string' ? { avatar_url: frame['avatar_url'] } : {}),
    });
    reloadListSoon();
  },
  chat_request: () => reloadListSoon(),
  chat_notify: () => reloadListSoon(),
  // The shelf changed (an email, event or file pinned or taken off): load it again where it's showing.
  chat_refs_changed: (_frame, convId) => {
    if (convId && chatPins.peek().has(convId)) void loadRefs(convId).catch(() => undefined);
  },
  collab_update: (frame) => {
    const ids = Array.isArray(frame['conversation_ids']) ? (frame['conversation_ids'] as unknown[]).map(str) : [];
    for (const id of ids) if (threads.get(id)?.status.value === 'ready') void refreshLatest(id);
    collabTick.value += 1;
  },
};
/** Apply one socket frame (or one relayed from another tab). */
export function applyFrame(frame: Frame): void {
  const handler = frame.type === 'chat_unpin' ? HANDLERS['chat_pin'] : HANDLERS[frame.type];
  handler?.(frame, str(frame['conversation_id']));
}

/** Who is typing in a conversation right now (names), newest first. */
export function typingNames(t: Thread, now = Date.now()): string[] {
  return [...t.typing.value.entries()].filter(([, until]) => until > now).map(([name]) => name);
}
