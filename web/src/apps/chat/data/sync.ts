// Keeps the chat store fresh: socket frames, frames relayed by other chat tabs
// (BroadcastChannel 'aird-chat-tabs', {from, data}, as the old page sends
// them), catch-up when the socket opens or the page wakes, and polling of the
// open thread while the page is visible (fast while the socket is down).
import { chatSocket, type ChatFrame } from '@lib/legacy/chat/socket';
import { applyFrame, catchUp, loadList, refreshLatest, viewedIds } from './store';

const TAB_CHANNEL = 'aird-chat-tabs';
const POLL_OPEN_MS = 4000;
const POLL_CLOSED_MS = 1500;
const LIST_CLOSED_MS = 15_000;

function randomId(): string {
  const bytes = new Uint8Array(4);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const tabId = `t-${Date.now().toString(36)}-${randomId()}`;
let started = false;
let bus: BroadcastChannel | null = null;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let lastList = 0;

function relay(frame: ChatFrame): void {
  if (!bus || !frame.type.startsWith('chat_')) return;
  if (frame.type === 'chat_wake' || frame.type === 'chat_ws_open' || frame.type === 'chat_ws_close') return;
  try {
    bus.postMessage({ from: tabId, data: frame });
  } catch {
    /* private mode */
  }
}

function refreshViewed(): void {
  for (const id of viewedIds()) void refreshLatest(id);
}

function onFrame(frame: ChatFrame, fromTab: boolean): void {
  if (frame.type === 'chat_ws_open' || frame.type === 'chat_wake') {
    refreshViewed();
    void loadList();
    schedulePoll(true);
    return;
  }
  if (frame.type === 'chat_ws_close') {
    schedulePoll(true);
    return;
  }
  applyFrame(frame);
  if (!fromTab) relay(frame);
}

function pollOnce(): void {
  if (document.visibilityState !== 'visible') return;
  for (const id of viewedIds()) void catchUp(id);
  const now = Date.now();
  if (!chatSocket().isOpen() && now - lastList > LIST_CLOSED_MS) {
    lastList = now;
    void loadList();
  }
}

function schedulePoll(now = false): void {
  if (pollTimer) clearTimeout(pollTimer);
  let delay = chatSocket().isOpen() ? POLL_OPEN_MS : POLL_CLOSED_MS;
  if (now) delay = 50;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    pollOnce();
    schedulePoll();
  }, delay);
}

/** Start keeping the store fresh (once per page; it runs until the page goes). */
export function startSync(): void {
  if (started) return;
  started = true;
  const socket = chatSocket();
  socket.subscribe((frame) => onFrame(frame, false));
  try {
    bus = new BroadcastChannel(TAB_CHANNEL);
    bus.addEventListener('message', (event: MessageEvent<unknown>) => {
      const payload = event.data as { from?: unknown; data?: unknown } | null;
      const data = payload?.data as ChatFrame | undefined;
      if (!payload || payload.from === tabId || typeof data?.type !== 'string') return;
      onFrame(data, true);
    });
  } catch {
    bus = null;
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    socket.wake('visible');
    refreshViewed();
    void loadList();
  });
  globalThis.addEventListener('online', () => {
    socket.wake('online');
    refreshViewed();
  });
  void loadList();
  schedulePoll();
}

/** Catch the open thread up now (after opening it, sending or coming back). */
export function pokeThread(id: string): void {
  void catchUp(id);
}
