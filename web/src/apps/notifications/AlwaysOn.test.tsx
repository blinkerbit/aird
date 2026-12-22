// The always-on part: the bell's count on start, and again after live frames.
import { act, render } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EngineModule from '@engine';
import type { ChatFrame } from '@lib/legacy/chat/socket';
import { setBadge } from '@shell';
import NotificationsAlwaysOn from './AlwaysOn';
import { changes } from './data/store';
import { FakeNotifications, notification } from './test-server';

const engine = vi.hoisted(() => ({ http: null as EngineModule.Http | null, watch: vi.fn(() => ({ close: () => undefined })) }));
vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof EngineModule>()), getEngine: () => engine }));
vi.mock('@shell', async (original) => ({ ...(await original<Record<string, unknown>>()), setBadge: vi.fn() }));

// The page's chat socket, played by the test.
const socket = vi.hoisted(() => {
  const listeners = new Set<(frame: ChatFrame) => void>();
  return {
    listeners,
    push(frame: ChatFrame) {
      for (const listener of listeners) listener(frame);
    },
  };
});
vi.mock('@lib/legacy/chat/socket', () => ({
  chatSocket: () => ({
    present: true,
    send: () => true,
    isOpen: () => true,
    whenOpen: () => Promise.resolve(true),
    wake: () => undefined,
    subscribe(listener: (frame: ChatFrame) => void) {
      socket.listeners.add(listener);
      return () => socket.listeners.delete(listener);
    },
  }),
}));

let server: FakeNotifications;
const unreadAsks = () => server.requests.filter((request) => request.path === '/api/next/notifications/unread').length;
const frame = (changed: Record<string, string>, topic = 'notifications'): ChatFrame => ({ type: 'live_state', topic, accountId: 'me', changed, at: 1 });
const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

beforeEach(() => {
  vi.useFakeTimers();
  server = new FakeNotifications([notification({}), notification({})]);
  engine.http = server.http;
  engine.watch.mockClear();
  vi.mocked(setBadge).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  socket.listeners.clear();
});

describe('notifications always on', () => {
  it('follows the live topic and sets the badge from the unread count', async () => {
    render(<NotificationsAlwaysOn />);
    await wait(0);
    expect(engine.watch).toHaveBeenCalledWith({ source: 'notifications', account: 'me', type: 'Notification' }, []);
    expect(setBadge).toHaveBeenLastCalledWith('notifications', 2);
    expect(unreadAsks()).toBe(1);
  });

  it('fetches the count again once frames settle, 500 ms after the last', async () => {
    render(<NotificationsAlwaysOn />);
    await wait(0);
    const tick = changes.value;
    server.items.push(notification({}));
    socket.push(frame({ Notification: 's2' }));
    await wait(300);
    socket.push(frame({ Notification: 's3' }));
    await wait(499);
    expect(unreadAsks()).toBe(1);
    await wait(1);
    expect(unreadAsks()).toBe(2);
    expect(setBadge).toHaveBeenLastCalledWith('notifications', 3);
    expect(changes.value).toBe(tick + 1);
  });

  it('ignores frames about other things', async () => {
    render(<NotificationsAlwaysOn />);
    await wait(0);
    socket.push(frame({ ListUnread: 's1' }));
    socket.push(frame({ Notification: 's1' }, 'lists'));
    socket.push({ type: 'chat_notify', title: 'Hi' });
    await wait(1000);
    expect(unreadAsks()).toBe(1);
  });

  it('asks again after the socket comes back, since frames may have been missed', async () => {
    render(<NotificationsAlwaysOn />);
    await wait(0);
    socket.push({ type: 'chat_ws_open' });
    await wait(600);
    expect(unreadAsks()).toBe(1);
    socket.push({ type: 'chat_ws_close' });
    socket.push({ type: 'chat_ws_open' });
    await wait(600);
    expect(unreadAsks()).toBe(2);
  });

  it('stops listening when unmounted', async () => {
    const view = render(<NotificationsAlwaysOn />);
    await wait(0);
    view.unmount();
    socket.push(frame({ Notification: 's2' }));
    await wait(1000);
    expect(unreadAsks()).toBe(1);
    expect(socket.listeners.size).toBe(0);
  });
});
