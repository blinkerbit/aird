// Starting an Enhanced Secure Chat: the room opens as soon as the engine has it.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toasts } from '@kit/toast';
import { navigate } from '@shell';
import type { SecureEvent, SecureRoom } from '@lib/legacy/chat/secret';
import { startSecure } from './secure-state';

const fake = vi.hoisted(() => {
  const rooms: SecureRoom[] = [];
  const listeners = new Set<(event: SecureEvent) => void>();
  let fail: ((text: string) => boolean) | null = null;
  return {
    rooms,
    listeners,
    start: vi.fn((_peer: string) => Promise.resolve()),
    setFail: (handler: ((text: string) => boolean) | null) => {
      fail = handler;
    },
    failUser: (text: string) => fail?.(text) ?? false,
  };
});

vi.mock('@lib/legacy/chat/secret', () => {
  const engine = { start: (peer: string) => fake.start(peer) };
  return {
    hasSecureRooms: () => false,
    loadSecure: () => Promise.resolve(engine),
    secureEngine: () => engine,
    onSecure: (listener: (event: SecureEvent) => void) => {
      fake.listeners.add(listener);
      return () => fake.listeners.delete(listener);
    },
    secureSnapshot: () => ({ viewing: null, rooms: [...fake.rooms] }),
    setSecureFailHandler: fake.setFail,
  };
});
vi.mock('@shell', async (original) => ({ ...(await original<Record<string, unknown>>()), navigate: vi.fn() }));

function room(roomId: string, peer: string): SecureRoom {
  return { roomId, peer, open: false, requested: false, unread: 0, rtcLink: false, messages: [] };
}

/** What the engine does when the server answers: the room is there, and the list should redraw. */
function serverNames(roomId: string, peer: string): void {
  fake.rooms.push(room(roomId, peer));
  for (const listener of fake.listeners) listener({ kind: 'list' });
}

beforeEach(() => {
  fake.rooms.length = 0;
  toasts.value = [];
  globalThis.history.replaceState(null, '', '/chat?c=12');
});

describe('starting an Enhanced Secure Chat', () => {
  it('says the invite went out, then opens the room once the server names it', async () => {
    await startSecure('ben');
    expect(toasts.value.map((item) => item.message)).toContain('Invited ben to an Enhanced Secure Chat');
    expect(navigate).not.toHaveBeenCalled();
    serverNames('r1', 'ben');
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('/chat?secure=r1'));
  });

  it('opens a room that is already there at once', async () => {
    fake.start.mockImplementationOnce(() => {
      fake.rooms.push(room('r2', 'cleo'));
      return Promise.resolve();
    });
    await startSecure('cleo');
    expect(navigate).toHaveBeenCalledWith('/chat?secure=r2');
    expect(toasts.value).toEqual([]);
  });

  it('stops waiting when the start failed', async () => {
    fake.start.mockImplementationOnce(() => {
      fake.failUser('Chat connection is not open. Keep the app online and try again.');
      return Promise.resolve();
    });
    await startSecure('dan');
    expect(toasts.value.map((item) => item.message)).toEqual(['Chat connection is not open. Keep the app online and try again.']);
    serverNames('r3', 'dan');
    await Promise.resolve();
    await Promise.resolve();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('stops waiting when the start throws, and passes the error on', async () => {
    fake.start.mockRejectedValueOnce(new Error('keys not ready'));
    await expect(startSecure('hal')).rejects.toThrow('keys not ready');
    expect(toasts.value).toEqual([]);
    serverNames('r7', 'hal');
    await Promise.resolve();
    await Promise.resolve();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('opens it from the dock on another page too', async () => {
    globalThis.history.replaceState(null, '', '/files/');
    await startSecure('fay');
    serverNames('r5', 'fay');
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('/chat?secure=r5'));
  });

  it('leaves the person where they went if they moved on before the room was ready', async () => {
    await startSecure('gus');
    globalThis.history.replaceState(null, '', '/meet');
    serverNames('r6', 'gus');
    await Promise.resolve();
    await Promise.resolve();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('stops waiting after 20 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await startSecure('eve');
      vi.setSystemTime(Date.now() + 20_001);
      serverNames('r4', 'eve');
      await Promise.resolve();
      await Promise.resolve();
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
