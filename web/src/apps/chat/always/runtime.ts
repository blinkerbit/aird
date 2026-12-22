// Chat on every page, for people allowed chat. It does what the old pages
// did: the unread badge (nav and app icon), toasts, telling the service
// worker what's on screen, the call ring (GET /api/chat/call-ring,
// service-worker call messages) and the Android native call hook.
import { signal } from '@preact/signals';
import { getEngine } from '@engine';
import { pictureChanged } from '@kit/avatar';
import { toast } from '@kit/toast';
import { conversationsOnScreen, openLink, setBadge, t } from '@shell';
import { readRaw, writeRaw } from '@lib/storage';
import { callsEnabled, callsLoaded, initCallsEngine, type CallsContext } from '@lib/legacy/chat/calls';
import { callE2EEHooksFor } from '@lib/calls/hooks';
import { firstKeyMayStart, hasStoredIdentity, initE2E } from '@lib/legacy/chat/e2e';
import { loadOneDriveKeyBackup } from '@lib/legacy/chat/key-backup';
import { chatSocket, type ChatFrame } from '@lib/legacy/chat/socket';
import { avatarUrl, chatApi } from '../data/api';
import { setDecryptUser } from '../data/decrypt';
import { activeId, applyServerUnread, conversation, conversationName, conversations, dockId, listStatus, setMe } from '../data/store';
import { bootSecureIfRooms } from '../ui/secure-state';
import { e2eeFlag, isSealedValue, sealedPushOf } from '../e2ee/state';
import { deleteOldStore, oldStoreGone } from '../e2ee/old-store';
import { mountCallChat, releaseCallChat } from './call-chat';

/** Total unread messages (the nav badge shows it too). */
export const unreadTotal = signal(0);
/** Whether the chat side panel (the dock) is showing. */
export const dockShown = signal(false);
/** Opens a conversation in the dock; set by the dock when it can (wide screens, off /chat). */
export const dockOpener = signal<((convId: string) => boolean) | null>(null);

// call_limit and call_closed come from the server's call check and Meet (docs/meetings-api.md).
const CALL_FRAMES = new Set(['call_invite', 'call_accept', 'call_end', 'call_decline', 'call_missed', 'call_answered', 'call_limit', 'call_closed']);
const SILENCED_KEY = 'aird-silenced-calls';
const ENHANCED_SEEN_KEY = 'aird-enhanced-notified';
const VIEW_REPORT_MS = 800;

type Payload = Readonly<Record<string, unknown>>;

interface CallGlobals {
  __AIRD_SHOW_CALL__?: (payload: Payload) => void;
  __AIRD_PENDING_CALL__?: Payload | null;
  __AIRD_SHOW_CALL_POPUP__?: (payload: Payload) => void;
  __AIRD_HIDE_CALL_POPUP__?: () => void;
  __AIRD_SILENCE_CALL__?: string;
  __AIRD_NATIVE_CALL_HOOKED__?: boolean;
  __AIRD_OPEN_CHAT__?: string;
  AndroidHost?: {
    onIncomingCall?: (from: string, mode: string, conversationId: string, callId: string) => void;
    onCallEnded?: (conversationId: string) => void;
  };
}

const g = globalThis as CallGlobals;
let username = '';

function str(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function pageLive(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus();
}

export function onChatPage(): boolean {
  const path = globalThis.location.pathname;
  return path === '/chat' || path.startsWith('/chat/');
}

/** Whether the person is looking at this conversation right now (no toast or push for it). */
export function viewing(convId: string): boolean {
  if (!convId || !pageLive()) return false;
  if (conversationsOnScreen().includes(convId)) return true;
  if (dockShown.value && dockId.value === convId) return true;
  return onChatPage() && activeId.value === convId;
}

function openChat(convId: string): void {
  if (!onChatPage() && dockOpener.value?.(convId)) return;
  // On a wide screen: the tile already showing it, else a chat tile, else a new one.
  openLink(`/chat?c=${encodeURIComponent(convId)}`);
}

// ---- Service worker ----------------------------------------------------------

function worker(): ServiceWorker | null {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? navigator.serviceWorker.controller : null;
}

function markShown(payload: Payload): void {
  const id = str(payload['notify_id']);
  if (id && pageLive()) worker()?.postMessage({ type: 'aird-notify-shown', notify_id: id });
}

let viewTimer: ReturnType<typeof setInterval> | null = null;

function viewedNow(): string {
  const open = dockShown.value && dockId.value ? dockId.value : activeId.value;
  return open && viewing(open) ? open : '';
}

function reportViewing(): void {
  // Hidden or in the background: nothing is being read, so the worker keeps every notification.
  const live = pageLive();
  const tiled = live ? conversationsOnScreen() : [];
  const open = viewedNow();
  if (!live) worker()?.postMessage({ type: 'aird-viewing-chat', conversation_id: '', visible: false });
  else if (tiled.length) worker()?.postMessage({ type: 'aird-viewing-chat', conversation_id: open || tiled[0] || '', conversation_ids: tiled, visible: true });
  else worker()?.postMessage({ type: 'aird-viewing-chat', conversation_id: open });
  if (!open && !tiled.length && viewTimer) {
    clearInterval(viewTimer);
    viewTimer = null;
  }
}

/** Tell the worker every 800 ms which conversation is on screen (it skips pushes for it). */
export function keepViewingFresh(): void {
  reportViewing();
  viewTimer ??= setInterval(reportViewing, VIEW_REPORT_MS);
}

// ---- Badge -------------------------------------------------------------------

function setAppBadge(count: number): void {
  const nav = navigator as Navigator & { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
  const done = count > 0 ? nav.setAppBadge?.(count) : nav.clearAppBadge?.();
  done?.catch(() => undefined);
  navigator.serviceWorker?.ready
    .then((registration) => registration.active?.postMessage({ type: 'aird-badge', count }))
    .catch(() => undefined);
}

function applyUnread(total: number): void {
  const count = Math.max(0, Math.floor(total));
  unreadTotal.value = count;
  setBadge('chat', count);
  setAppBadge(count);
}

export async function refreshUnread(): Promise<void> {
  try {
    const data = await chatApi.unread();
    // Once the list is on screen, each row's own count is the badge. The
    // notify total includes a chat the person is reading, so it is not used.
    if (listStatus.peek() === 'ready') applyUnread(applyServerUnread(data.conversations));
    else applyUnread(data.total || 0);
  } catch {
    // Signed out or offline: keep the last count.
  }
}

let unreadTimer: ReturnType<typeof setTimeout> | null = null;

function refreshUnreadSoon(delay = 250): void {
  if (unreadTimer) clearTimeout(unreadTimer);
  unreadTimer = setTimeout(() => void refreshUnread(), delay);
}

// ---- Toasts ------------------------------------------------------------------

function showToast(sender: string, preview: string, open: () => void): void {
  toast({
    message: `${sender || t('chat.notify.someone')}: ${preview || t('chat.notify.newMessage')}`,
    tone: 'info',
    timeoutMs: 5000,
    action: { label: t('chat.notify.open'), run: open },
  });
}

/** A site path (`/…`, not `//…` or `/\…`). */
const sitePath = (url: string): boolean => url.startsWith('/') && !url.startsWith('//') && !url.startsWith('/\\');

/**
 * The toast of an end-to-end frame (flag on): the sealed push opened here
 * (../e2ee/notify), or a collab item's sealed title, falling back to the
 * frame's general words. False when the frame has nothing sealed.
 */
function sealedToast(frame: ChatFrame, open: (url?: string) => void): boolean {
  const sealed = sealedPushOf(frame);
  const collab = frame['kind'] === 'collab' && isSealedValue(frame['title']);
  if (!sealed && !collab) return false;
  const plain = (): void => showToast(str(frame['sender']), str(frame['preview']), () => open());
  void import('../e2ee/notify')
    .then(async (notify) => {
      if (sealed) {
        const words = await notify.openToast(sealed);
        if (words) showToast(words.title, words.body, () => open(words.url));
        else plain();
        return;
      }
      const words = await notify.openCollabToast(frame, t(`chat.e2ee.card.${str(frame['collab_kind'])}`));
      if (words) showToast(words.sender, words.preview, () => open());
      else plain();
    })
    .catch(plain);
  return true;
}

function onNotify(frame: ChatFrame): void {
  const total = frame['unread_total'];
  if (listStatus.peek() === 'ready') refreshUnreadSoon(0);
  else if (typeof total === 'number') applyUnread(total);
  else refreshUnreadSoon(0);
  if (!pageLive()) return;
  markShown(frame);
  const convId = str(frame['conversation_id']);
  if (frame['kind'] !== 'collab' && viewing(convId)) return;
  const url = str(frame['url']);
  const open = (opened?: string): void => {
    if (convId && frame['kind'] !== 'collab') openChat(convId);
    else if (opened && sitePath(opened)) openLink(opened);
    else if (url) openLink(url);
  };
  if (e2eeFlag() && sealedToast(frame, open)) return;
  showToast(str(frame['sender']), str(frame['preview']), () => open());
}

function listIn(key: string): string[] {
  try {
    const value: unknown = JSON.parse(readRaw(key, 'session') ?? '[]');
    return Array.isArray(value) ? value.map(str).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function remember(key: string, id: string, keep = 30): void {
  const list = listIn(key);
  if (!list.includes(id)) list.push(id);
  writeRaw(key, JSON.stringify(list.slice(-keep)), 'session');
}

function onEnhancedRequest(frame: ChatFrame): void {
  const roomId = str(frame['room_id']);
  if (!roomId) return;
  const engine = (globalThis as { AirdEnhancedSecure?: { sessionId?: () => string; viewing?: () => string | null } }).AirdEnhancedSecure;
  const target = str(frame['to_session']);
  const mine = engine?.sessionId?.() ?? '';
  if (target && mine && target !== mine) return;
  const from = str(frame['from']);
  if (from && from === username) return;
  if (pageLive()) markShown(frame);
  if (listIn(ENHANCED_SEEN_KEY).includes(roomId)) return;
  if (engine?.viewing?.() === roomId) {
    remember(ENHANCED_SEEN_KEY, roomId);
    return;
  }
  if (!pageLive()) return;
  remember(ENHANCED_SEEN_KEY, roomId);
  showToast(from, str(frame['preview']) || t('chat.notify.secureRequest'), () => openLink(`/chat?secure=${encodeURIComponent(roomId)}`));
}

function onChatRequest(frame: ChatFrame): void {
  const from = str(frame['from']);
  const convId = str(frame['conversation_id']);
  const preview = str(frame['preview']);
  if ((from && from === username) || !preview || !convId || viewing(convId)) return;
  showToast(from, preview, () => openLink(`/chat?c=${encodeURIComponent(convId)}`));
}

/** Someone in your chats (or you, on another device) has a new photo or new initials. */
function onAvatar(frame: ChatFrame): void {
  const who = str(frame['username']);
  const version = str(frame['v']);
  if (!who || !version) return;
  pictureChanged(avatarUrl(who), version);
  // The browser's own copy as well: that is the one the page asks for after a reload.
  chatApi.renewAvatar(who).catch(() => undefined);
}

// ---- Calls -------------------------------------------------------------------

export function silencedCalls(): string[] {
  return listIn(SILENCED_KEY);
}

export function silenceCall(id: string): void {
  if (id) remember(SILENCED_KEY, id);
}

/** Show a ringing call (from the ring endpoint, the worker or a refocus) through the engine. */
function showRing(payload: Payload): void {
  if (!str(payload['conversation_id'])) return;
  if (payload['type'] && payload['type'] !== 'call_invite') return;
  const id = str(payload['call_id']);
  if (id && silencedCalls().includes(id)) return;
  if (!pageLive()) return;
  const from = str(payload['from']) || str(payload['caller']) || str(payload['sender']);
  if (from && from === username) return;
  g.__AIRD_SHOW_CALL__?.({ ...payload, type: 'call_invite', from });
}

async function pullRing(): Promise<void> {
  if (document.visibilityState === 'hidden' || !callsEnabled()) return;
  try {
    const data = await chatApi.callRing();
    const ring = data.ring;
    if (ring && (ring['type'] === 'call_invite' || ring['conversation_id'])) showRing(ring);
  } catch {
    // The ring endpoint is quiet when nothing rings.
  }
}

function onRefocus(): void {
  const pending = g.__AIRD_PENDING_CALL__;
  if (pending?.['type'] === 'call_invite') showRing(pending);
  void pullRing();
}

/**
 * A ringing call while the call engine isn't loaded (it failed to load): the
 * popup still shows it, as the old pages did. Accept reloads into /chat with
 * call_action=accept, which the engine acts on at start-up.
 */
export const fallbackRing = signal<Payload | null>(null);

const SETTLED = new Set(['call_end', 'call_decline', 'call_answered', 'call_missed', 'aird-call-end', 'aird-call-settled']);

function trackFallback(frame: Payload): void {
  const type = str(frame['type']);
  if (type === 'call_invite') {
    const id = str(frame['call_id']);
    const from = str(frame['from']) || str(frame['caller']);
    if (!callsLoaded() && !(id && silencedCalls().includes(id)) && from !== username) fallbackRing.value = { ...frame, from };
    return;
  }
  const ringing = fallbackRing.peek();
  if (!ringing || !SETTLED.has(type)) return;
  const id = str(frame['call_id']);
  if (!id || id === str(ringing['call_id'])) fallbackRing.value = null;
}

/** Accept a fallback ring: load /chat, where the engine answers it. */
export function acceptUrl(invite: Payload): string {
  const query = new URLSearchParams({
    c: str(invite['conversation_id']),
    call_action: 'accept',
    call_id: str(invite['call_id']),
    call_mode: str(invite['mode']) || 'audio',
    call_from: str(invite['from']),
  });
  return `/chat?${query.toString()}`;
}

/** Decline a fallback ring over the socket, as the engine would. */
export function declineFallback(invite: Payload): void {
  const id = str(invite['call_id']);
  silenceCall(id);
  chatSocket().send({ type: 'call_decline', conversation_id: str(invite['conversation_id']), call_id: id });
  fallbackRing.value = null;
}

function relayCall(detail: Payload): void {
  globalThis.dispatchEvent(new CustomEvent('aird-call-invite', { detail }));
}

function onWorkerMessage(event: MessageEvent<unknown>): void {
  const data = (event.data ?? {}) as { type?: string; payload?: Payload };
  const payload = data.payload ?? {};
  if (data.type === 'aird-call-invite' && payload['conversation_id']) {
    const invite = payload['type'] ? payload : { ...payload, type: 'call_invite' };
    g.__AIRD_PENDING_CALL__ = invite;
    showRing(invite);
    trackFallback(invite);
    relayCall(payload);
  } else if (data.type === 'aird-call-end' || data.type === 'aird-call-answered') {
    // Answered on another device is not an end: the page that answered is in the call and ignores it.
    const ended = payload['type'] ? payload : { ...payload, type: data.type === 'aird-call-end' ? 'call_end' : 'call_answered' };
    trackFallback(ended);
    const pending = g.__AIRD_PENDING_CALL__;
    const id = str(ended['call_id']);
    if (!id || !pending?.['call_id'] || id === str(pending['call_id'])) {
      g.__AIRD_PENDING_CALL__ = null;
      worker()?.postMessage({ type: 'aird-call-clear' });
      relayCall(ended);
    }
  } else if (data.type === 'aird-call-action') {
    globalThis.dispatchEvent(new CustomEvent('aird-call-action', { detail: data }));
  } else if (data.type === 'aird-call-settled') {
    trackFallback({ ...payload, type: 'aird-call-settled' });
    globalThis.dispatchEvent(new CustomEvent('aird-call-settled', { detail: data }));
  }
}

/** The Android app rings natively: tell it about invites and ends (window events, as the engine sends them). */
function hookAndroid(): void {
  if (!/AirdAndroid/.test(navigator.userAgent)) return;
  const params = new URLSearchParams(globalThis.location.search);
  const accepted = params.get('call_id');
  if (params.get('call_action') === 'accept' && accepted) g.__AIRD_SILENCE_CALL__ = accepted;
  if (g.__AIRD_NATIVE_CALL_HOOKED__) return;
  g.__AIRD_NATIVE_CALL_HOOKED__ = true;
  globalThis.addEventListener('aird-call-invite', (event) => {
    const data = (event as CustomEvent<Payload | null>).detail;
    const host = g.AndroidHost;
    if (!data || typeof host?.onIncomingCall !== 'function') return;
    const convId = str(data['conversation_id']);
    if (data['type'] === 'call_invite') {
      const callId = str(data['call_id']);
      const silenced = str(g.__AIRD_SILENCE_CALL__);
      if (silenced && callId === silenced) return;
      const page = new URLSearchParams(globalThis.location.search);
      if (page.get('call_action') === 'accept' && page.get('c') === convId && (!callId || callId === page.get('call_id'))) return;
      host.onIncomingCall(str(data['from']) || 'Incoming call', str(data['mode']) || 'audio', convId, callId);
    } else if ((data['type'] === 'call_end' || data['type'] === 'call_decline') && typeof host.onCallEnded === 'function') {
      host.onCallEnded(convId);
    }
  });
}

function parseBody(body: unknown): unknown {
  if (typeof body !== 'string') return body;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

/** What the call engine needs from the page. */
export function callsContext(): CallsContext {
  return {
    me: username,
    api: async (path, init) => {
      const json = parseBody(init?.body);
      return getEngine().http.request<Record<string, unknown>>(path, {
        method: (init?.method ?? 'GET').toUpperCase(),
        ...(json === undefined ? {} : { json }),
      });
    },
    getActiveConvId: () => (dockShown.value && dockId.value) || activeId.value || '',
    getActiveConv: () => {
      const c = conversation((dockShown.value && dockId.value) || activeId.value);
      return c ? { id: c.id, members: c.members.map((m) => ({ username: m.username })) } : null;
    },
    getConvPeerName: (id) => conversationName(conversation(id)) || '',
    sendWs: (frame) => chatSocket().send(frame as ChatFrame),
    openConversation: (id) => {
      openChat(id);
      return Promise.resolve();
    },
    mountCallChat,
    releaseCallChat,
    // End-to-end calls (builder H): the flag from /api/me, so a call answered right after load isn't downgraded.
    callE2EE: callE2EEHooksFor(e2eeFlag),
  };
}

// ---- Start -------------------------------------------------------------------

const FRAME_HANDLERS: Readonly<Record<string, (frame: ChatFrame) => void>> = {
  chat_notify: onNotify,
  enhanced_request: onEnhancedRequest,
  chat_request: onChatRequest,
  chat_avatar: onAvatar,
  chat_message: () => refreshUnreadSoon(),
  chat_message_deleted: () => refreshUnreadSoon(),
  chat_read: () => refreshUnreadSoon(),
  chat_wake: () => {
    refreshUnreadSoon();
    void pullRing();
  },
  chat_ws_open: () => {
    refreshUnreadSoon();
    void pullRing();
  },
};

function onFrame(frame: ChatFrame): void {
  FRAME_HANDLERS[frame.type]?.(frame);
  if (CALL_FRAMES.has(frame.type)) {
    if (frame.type === 'call_invite') g.__AIRD_PENDING_CALL__ = frame;
    trackFallback(frame);
    relayCall(frame);
  }
}

let stopAll: (() => void) | null = null;

export interface AlwaysOptions {
  /** The OneDrive browser is on for this person: a browser without a chat key first restores it from OneDrive. */
  readonly oneDriveRestore?: boolean;
}

/**
 * Lets this page's first key start (lib/legacy/chat/e2e.ts holds it). In a
 * browser without a key, for people with OneDrive, the OneDrive restore loads
 * first: chat-e2e.js tries it before it makes a new key.
 */
async function readyFirstKey(user: string, oneDriveRestore: boolean): Promise<void> {
  try {
    if (oneDriveRestore && !(await hasStoredIdentity(user))) await loadOneDriveKeyBackup();
  } finally {
    firstKeyMayStart();
  }
}

/** Start the always-on work for this signed-in person (once per page). */
export function startAlways(user: string, options: AlwaysOptions = {}): () => void {
  username = user;
  setMe(user);
  setDecryptUser(user);
  if (stopAll) return stopAll;
  if (e2eeFlag() && oldStoreGone(user)) {
    // Every chat is end to end and the old keys are in their keyrings: the old engine
    // isn't started (it would make its store again), and its store goes before anything opens it.
    void deleteOldStore();
    firstKeyMayStart();
  } else {
    void readyFirstKey(user, options.oneDriveRestore === true).catch(() => undefined);
    void initE2E(user).catch(() => undefined);
  }
  g.__AIRD_SHOW_CALL_POPUP__ = () => undefined;
  g.__AIRD_HIDE_CALL_POPUP__ = () => worker()?.postMessage({ type: 'aird-call-clear' });
  hookAndroid();
  const stops: (() => void)[] = [
    chatSocket().subscribe(onFrame),
    // The nav badge follows the rows, so a server total cannot leave a different number up.
    conversations.subscribe(() => {
      if (listStatus.peek() !== 'ready') return;
      applyUnread(conversations.peek().reduce((sum, c) => sum + c.unread, 0));
    }),
  ];
  const onFocus = (): void => {
    keepViewingFresh();
    onRefocus();
  };
  const onVisible = (): void => {
    keepViewingFresh();
    if (pageLive()) onRefocus();
  };
  globalThis.addEventListener('focus', onFocus);
  globalThis.addEventListener('blur', reportViewing);
  globalThis.addEventListener('pagehide', reportViewing);
  document.addEventListener('visibilitychange', onVisible);
  document.addEventListener('freeze', reportViewing);
  const sw = 'serviceWorker' in navigator ? navigator.serviceWorker : null;
  sw?.addEventListener('message', onWorkerMessage);
  sw?.addEventListener('controllerchange', keepViewingFresh);
  stops.push(() => {
    globalThis.removeEventListener('focus', onFocus);
    globalThis.removeEventListener('blur', reportViewing);
    globalThis.removeEventListener('pagehide', reportViewing);
    document.removeEventListener('visibilitychange', onVisible);
    document.removeEventListener('freeze', reportViewing);
    sw?.removeEventListener('message', onWorkerMessage);
    sw?.removeEventListener('controllerchange', keepViewingFresh);
  });
  void refreshUnread();
  keepViewingFresh();
  bootSecureIfRooms();
  // End-to-end chat (only with the 'e2ee' flag on; it loads lib/e2ee on demand).
  if (e2eeFlag()) {
    let stopE2EE: (() => void) | null = null;
    let stopped = false;
    void import('../e2ee/runtime')
      .then((m) => {
        if (!stopped) stopE2EE = m.startE2EEChat(user);
      })
      .catch(() => undefined);
    stops.push(() => {
      stopped = true;
      stopE2EE?.();
    });
  }
  if (callsEnabled()) {
    void initCallsEngine(callsContext()).then(() => {
      void pullRing();
      const peek = (): void => worker()?.postMessage({ type: 'aird-call-peek' });
      peek();
      sw?.ready.then(peek).catch(() => undefined);
    });
  }
  stopAll = () => {
    for (const stop of stops) stop();
    if (viewTimer) clearInterval(viewTimer);
    viewTimer = null;
    stopAll = null;
  };
  return stopAll;
}
