// The always-on layer: badge, toasts and the Android call hook (on window).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toasts } from '@kit/toast';
import { setBadge } from '@shell';
import { writeRaw } from '@lib/storage';
import type { ChatFrame } from '@lib/legacy/chat/socket';
import { chatApi } from '../data/api';
import { activeId } from '../data/store';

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
vi.mock('@lib/legacy/chat/e2e', () => ({ initE2E: vi.fn(() => Promise.resolve()), isEnvelope: () => false }));
vi.mock('@lib/legacy/chat/calls', () => ({ callsEnabled: () => false, callsLoaded: () => true, initCallsEngine: vi.fn() }));
vi.mock('../ui/secure-state', () => ({ bootSecureIfRooms: vi.fn() }));
vi.mock('../data/api', () => ({ chatApi: { unread: vi.fn(), callRing: vi.fn() } }));
vi.mock('@shell', async (original) => ({ ...(await original<Record<string, unknown>>()), setBadge: vi.fn(), navigate: vi.fn() }));

const { startAlways, viewing } = await import('./runtime');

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
    Object.defineProperty(navigator, 'userAgent', { value: agent, configurable: true });
  });

  it('shows the unread count on the nav badge', async () => {
    await vi.waitFor(() => expect(setBadge).toHaveBeenCalledWith('chat', 3));
    listener?.({ type: 'chat_notify', unread_total: 120, conversation_id: 'c9', sender: 'ben', preview: 'hi' });
    expect(setBadge).toHaveBeenLastCalledWith('chat', 120);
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
