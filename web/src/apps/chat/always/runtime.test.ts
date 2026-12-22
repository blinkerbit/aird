// The always-on layer: badge, toasts and the Android call hook (on window).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toasts } from '@kit/toast';
import { setBadge } from '@shell';
import { writeRaw } from '@lib/storage';
import { firstKeyMayStart, hasStoredIdentity } from '@lib/legacy/chat/e2e';
import { loadOneDriveKeyBackup } from '@lib/legacy/chat/key-backup';
import type { ChatFrame } from '@lib/legacy/chat/socket';
import { chatApi } from '../data/api';
import { conv } from '../test-fixtures';
import { activeId, conversations, listStatus } from '../data/store';

let listener: ((frame: ChatFrame) => void) | null = null;

vi.mock('@lib/legacy/chat/socket', () => ({
  chatSocket: () => ({
    present: true,
    send: () => true,
    isOpen: () => true,
    whenOpen: () => Promise.resolve(true),
    wake: () => undefined,
    subscribe: (fn: (frame: ChatFrame) => void) => {
      listener = fn;
      return () => {
        listener = null;
      };
    },
  }),
}));
vi.mock('@lib/legacy/chat/e2e', () => ({
  initE2E: vi.fn(() => Promise.resolve()),
  isEnvelope: () => false,
  hasStoredIdentity: vi.fn(() => Promise.resolve(true)),
  firstKeyMayStart: vi.fn(),
}));
vi.mock('@lib/legacy/chat/key-backup', () => ({ loadOneDriveKeyBackup: vi.fn(() => Promise.resolve(null)) }));
const calls = vi.hoisted(() => ({ enabled: false }));
vi.mock('@lib/legacy/chat/calls', () => ({ callsEnabled: () => calls.enabled, callsLoaded: () => true, initCallsEngine: vi.fn(() => Promise.resolve()) }));
vi.mock('../ui/secure-state', () => ({ bootSecureIfRooms: vi.fn() }));
vi.mock('../data/api', () => ({ chatApi: { unread: vi.fn(), callRing: vi.fn() } }));
vi.mock('@shell', async (original) => ({ ...(await original<Record<string, unknown>>()), setBadge: vi.fn(), navigate: vi.fn(), openLink: vi.fn() }));

const { callsContext, keepViewingFresh, startAlways, viewing } = await import('./runtime');
const { mountCallChat, releaseCallChat } = await import('./call-chat');

interface RingWindow {
  __AIRD_SHOW_CALL__?: (payload: Record<string, unknown>) => void;
}

interface AndroidWindow {
  AndroidHost?: { onIncomingCall: ReturnType<typeof vi.fn>; onCallEnded: ReturnType<typeof vi.fn> };
  __AIRD_SILENCE_CALL__?: string;
  __AIRD_NATIVE_CALL_HOOKED__?: boolean;
}

describe('chat on every page', () => {
  let stop: () => void = () => undefined;
  const agent = navigator.userAgent;

  beforeEach(() => {
    vi.mocked(chatApi.unread).mockResolvedValue({ total: 3, conversations: [] });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    Object.defineProperty(navigator, 'userAgent', { value: `${agent} AirdAndroid/1.0`, configurable: true });
    (globalThis as AndroidWindow).AndroidHost = { onIncomingCall: vi.fn(), onCallEnded: vi.fn() };
    stop = startAlways('ana');
  });

  afterEach(() => {
    stop();
    toasts.value = [];
    activeId.value = '';
    listStatus.value = 'idle';
    conversations.value = [];
    Object.defineProperty(navigator, 'userAgent', { value: agent, configurable: true });
  });

  it('gives the call engine the in-call chat on every page, not only /chat', () => {
    const context = callsContext();
    expect(context.mountCallChat).toBe(mountCallChat);
    expect(context.releaseCallChat).toBe(releaseCallChat);
    expect(context.me).toBe('ana');
  });

  it('shows the unread count on the nav badge', async () => {
    await vi.waitFor(() => expect(setBadge).toHaveBeenCalledWith('chat', 3));
    listener?.({ type: 'chat_notify', unread_total: 120, conversation_id: 'c9', sender: 'ben', preview: 'hi' });
    expect(setBadge).toHaveBeenLastCalledWith('chat', 120);
  });

  it('keeps unseen counts on a refresh, including the chat that is open', async () => {
    listStatus.value = 'ready';
    conversations.value = [conv('c1', { unread: 4 }), conv('c2', { unread: 1 })];
    activeId.value = 'c1';
    vi.mocked(chatApi.unread).mockResolvedValue({ total: 9, conversations: [{ id: 'c1', count: 8 }, { id: 'c2', count: 1 }] });
    listener?.({ type: 'chat_notify', unread_total: 9, conversation_id: 'c1', sender: 'ben', preview: 'hi' });
    await vi.waitFor(() => expect(conversations.value.find((c) => c.id === 'c1')?.unread).toBe(8));
    expect(conversations.value.find((c) => c.id === 'c2')?.unread).toBe(1);
    expect(setBadge).toHaveBeenLastCalledWith('chat', 9);
  });

  it('toasts a message unless that conversation is on screen', () => {
    listener?.({ type: 'chat_notify', conversation_id: 'c1', sender: 'ben', preview: 'lunch?' });
    expect(toasts.value.map((x) => x.message)).toContain('ben: lunch?');
    toasts.value = [];
    globalThis.history.replaceState(null, '', '/chat?c=c1');
    activeId.value = 'c1';
    expect(viewing('c1')).toBe(true);
    listener?.({ type: 'chat_notify', conversation_id: 'c1', sender: 'ben', preview: 'again' });
    expect(toasts.value).toHaveLength(0);
    globalThis.history.replaceState(null, '', '/');
  });

  it('tells the service worker every 800 ms which chat is on screen, so it skips pushes for that chat', () => {
    stop();
    vi.useFakeTimers();
    const posted: Record<string, unknown>[] = [];
    const sw = { controller: { postMessage: (m: Record<string, unknown>) => posted.push(m) }, addEventListener: () => undefined, removeEventListener: () => undefined, ready: new Promise(() => undefined) };
    Object.defineProperty(navigator, 'serviceWorker', { value: sw, configurable: true });
    try {
      stop = startAlways('ana');
      globalThis.history.replaceState(null, '', '/chat?c=c1');
      activeId.value = 'c1';
      keepViewingFresh();
      vi.advanceTimersByTime(1700);
      const viewed = posted.filter((m) => m['type'] === 'aird-viewing-chat').map((m) => m['conversation_id']);
      expect(viewed.filter((id) => id === 'c1').length).toBeGreaterThanOrEqual(3);
      activeId.value = '';
      vi.advanceTimersByTime(900);
      expect(posted.slice(-1)[0]).toEqual({ type: 'aird-viewing-chat', conversation_id: '' });
      const count = posted.length;
      vi.advanceTimersByTime(4000);
      expect(posted).toHaveLength(count);
    } finally {
      stop();
      Reflect.deleteProperty(navigator, 'serviceWorker');
      globalThis.history.replaceState(null, '', '/');
      vi.useRealTimers();
    }
  });

  it('tells the service worker it reads nothing while the window is in the background, so no notification is cleared', () => {
    stop();
    const posted: Record<string, unknown>[] = [];
    const sw = { controller: { postMessage: (m: Record<string, unknown>) => posted.push(m) }, addEventListener: () => undefined, removeEventListener: () => undefined, ready: new Promise(() => undefined) };
    Object.defineProperty(navigator, 'serviceWorker', { value: sw, configurable: true });
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    try {
      stop = startAlways('ana');
      globalThis.history.replaceState(null, '', '/chat?c=c1');
      activeId.value = 'c1';
      keepViewingFresh();
      expect(posted.slice(-1)[0]).toEqual({ type: 'aird-viewing-chat', conversation_id: '', visible: false });
    } finally {
      focus.mockRestore();
      activeId.value = '';
      stop();
      Reflect.deleteProperty(navigator, 'serviceWorker');
      globalThis.history.replaceState(null, '', '/');
    }
  });

  it('asks the server for a call that is still ringing after a reload, and shows it', async () => {
    stop();
    calls.enabled = true;
    const show = vi.fn();
    (globalThis as RingWindow).__AIRD_SHOW_CALL__ = show;
    vi.mocked(chatApi.callRing).mockResolvedValue({ ring: { type: 'call_invite', conversation_id: 'c5', call_id: 'k5', from: 'ben', mode: 'audio' }, missed: null });
    try {
      stop = startAlways('ana');
      await vi.waitFor(() => expect(show).toHaveBeenCalledWith(expect.objectContaining({ type: 'call_invite', conversation_id: 'c5', call_id: 'k5', from: 'ben' })));
    } finally {
      calls.enabled = false;
      Reflect.deleteProperty(globalThis, '__AIRD_SHOW_CALL__');
    }
  });

  it('passes "answered on another device" from the service worker to the call engine, not as an end', () => {
    stop();
    let onMessage: ((event: MessageEvent<unknown>) => void) | null = null;
    const posted: Record<string, unknown>[] = [];
    const sw = {
      controller: { postMessage: (m: Record<string, unknown>) => posted.push(m) },
      addEventListener: (type: string, fn: (event: MessageEvent<unknown>) => void) => {
        if (type === 'message') onMessage = fn;
      },
      removeEventListener: () => undefined,
      ready: new Promise(() => undefined),
    };
    Object.defineProperty(navigator, 'serviceWorker', { value: sw, configurable: true });
    const relayed: unknown[] = [];
    const grab = (event: Event): void => {
      relayed.push((event as CustomEvent<unknown>).detail);
    };
    globalThis.addEventListener('aird-call-invite', grab);
    try {
      stop = startAlways('ana');
      onMessage!(new MessageEvent('message', { data: { type: 'aird-call-answered', payload: { conversation_id: 'c1', call_id: 'k1' } } }));
      expect(relayed).toContainEqual({ conversation_id: 'c1', call_id: 'k1', type: 'call_answered' });
      expect(posted).toContainEqual({ type: 'aird-call-clear' });
      expect((globalThis as AndroidWindow).AndroidHost!.onCallEnded).not.toHaveBeenCalled();
    } finally {
      globalThis.removeEventListener('aird-call-invite', grab);
      stop();
      Reflect.deleteProperty(navigator, 'serviceWorker');
    }
  });

  it("passes the server's call limit and close frames to the call engine", () => {
    const relayed: unknown[] = [];
    const grab = (event: Event): void => {
      relayed.push((event as CustomEvent<unknown>).detail);
    };
    globalThis.addEventListener('aird-call-invite', grab);
    try {
      listener?.({ type: 'call_limit', room: 'aird-meet-m1', reason: 'max_length', ends_at: '2026-12-20T10:00:00+00:00' });
      listener?.({ type: 'call_closed', room: 'aird-meet-m1', reason: 'alone' });
      expect(relayed).toEqual([
        { type: 'call_limit', room: 'aird-meet-m1', reason: 'max_length', ends_at: '2026-12-20T10:00:00+00:00' },
        { type: 'call_closed', room: 'aird-meet-m1', reason: 'alone' },
      ]);
    } finally {
      globalThis.removeEventListener('aird-call-invite', grab);
    }
  });

  it('tells the Android app about calls through window events', () => {
    const host = (globalThis as AndroidWindow).AndroidHost!;
    listener?.({ type: 'call_invite', conversation_id: 'c2', call_id: 'k1', from: 'ben', mode: 'video' });
    expect(host.onIncomingCall).toHaveBeenCalledWith('ben', 'video', 'c2', 'k1');
    listener?.({ type: 'call_end', conversation_id: 'c2', call_id: 'k1' });
    expect(host.onCallEnded).toHaveBeenCalledWith('c2');
  });

  it('ignores the event on document (the old listener bug) and silenced calls', () => {
    const host = (globalThis as AndroidWindow).AndroidHost!;
    document.dispatchEvent(new CustomEvent('aird-call-invite', { detail: { type: 'call_invite', conversation_id: 'c3', call_id: 'k3' } }));
    expect(host.onIncomingCall).not.toHaveBeenCalled();
    (globalThis as AndroidWindow).__AIRD_SILENCE_CALL__ = 'k4';
    globalThis.dispatchEvent(new CustomEvent('aird-call-invite', { detail: { type: 'call_invite', conversation_id: 'c4', call_id: 'k4' } }));
    expect(host.onIncomingCall).not.toHaveBeenCalled();
    (globalThis as AndroidWindow).__AIRD_SILENCE_CALL__ = '';
  });

  it('toasts a Secure Chat invite once per room in this tab', () => {
    writeRaw('aird-enhanced-notified', null, 'session');
    listener?.({ type: 'enhanced_request', room_id: 'r1', from: 'cleo' });
    listener?.({ type: 'enhanced_request', room_id: 'r1', from: 'cleo' });
    expect(toasts.value.filter((x) => x.message.startsWith('cleo:'))).toHaveLength(1);
  });
});

describe("this page's first chat key", () => {
  let stop: () => void = () => undefined;

  afterEach(() => {
    stop();
  });

  it('in a browser without a key, loads the OneDrive restore before the key may start', async () => {
    vi.mocked(hasStoredIdentity).mockResolvedValue(false);
    stop = startAlways('ana', { oneDriveRestore: true });
    await vi.waitFor(() => expect(firstKeyMayStart).toHaveBeenCalled());
    expect(hasStoredIdentity).toHaveBeenCalledWith('ana');
    expect(loadOneDriveKeyBackup).toHaveBeenCalled();
    const loaded = vi.mocked(loadOneDriveKeyBackup).mock.invocationCallOrder[0] ?? Infinity;
    const opened = vi.mocked(firstKeyMayStart).mock.invocationCallOrder[0] ?? -Infinity;
    expect(loaded).toBeLessThan(opened);
  });

  it('lets the key start at once for people without OneDrive, or a browser that has its key', async () => {
    stop = startAlways('ana', { oneDriveRestore: false });
    await vi.waitFor(() => expect(firstKeyMayStart).toHaveBeenCalled());
    stop();
    vi.mocked(hasStoredIdentity).mockResolvedValue(true);
    stop = startAlways('ana', { oneDriveRestore: true });
    await vi.waitFor(() => expect(firstKeyMayStart).toHaveBeenCalledTimes(2));
    expect(loadOneDriveKeyBackup).not.toHaveBeenCalled();
  });

  it('still lets the key start when OneDrive fails to load', async () => {
    vi.mocked(hasStoredIdentity).mockResolvedValue(false);
    vi.mocked(loadOneDriveKeyBackup).mockRejectedValue(new Error('chunk failed'));
    stop = startAlways('ana', { oneDriveRestore: true });
    await vi.waitFor(() => expect(firstKeyMayStart).toHaveBeenCalled());
  });
});
