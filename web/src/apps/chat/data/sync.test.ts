// The store's freshness: socket frames, frames other chat tabs relay
// (BroadcastChannel 'aird-chat-tabs' as {from, data}), catch-up on socket
// open and when the tab comes back, and polling (fast while the socket is down).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatFrame } from '@lib/legacy/chat/socket';
import { applyFrame, catchUp, loadList, refreshLatest, viewedIds } from './store';
import { startSync } from './sync';

const socket = vi.hoisted(() => ({
  open: true,
  listeners: [] as ((frame: ChatFrame) => void)[],
  wakes: [] as string[],
}));

vi.mock('@lib/legacy/chat/socket', () => ({
  chatSocket: () => ({
    isOpen: () => socket.open,
    subscribe: (listener: (frame: ChatFrame) => void) => {
      socket.listeners.push(listener);
      return () => undefined;
    },
    wake: (why: string) => socket.wakes.push(why),
  }),
}));

vi.mock('./store', () => ({
  applyFrame: vi.fn(),
  catchUp: vi.fn(),
  loadList: vi.fn(),
  refreshLatest: vi.fn(),
  viewedIds: vi.fn(),
}));

class FakeChannel {
  static readonly made: FakeChannel[] = [];
  readonly posted: unknown[] = [];
  private readonly listeners: ((event: { data: unknown }) => void)[] = [];

  constructor(readonly name: string) {
    FakeChannel.made.push(this);
  }

  addEventListener(_type: string, listener: (event: { data: unknown }) => void): void {
    this.listeners.push(listener);
  }

  postMessage(data: unknown): void {
    this.posted.push(data);
  }

  deliver(data: unknown): void {
    for (const listener of this.listeners) listener({ data });
  }
}

const frame = (type: string, extra: Record<string, unknown> = {}): ChatFrame => ({ type, conversation_id: 'c1', ...extra });

function fromSocket(f: ChatFrame): void {
  for (const listener of socket.listeners) listener(f);
}

function channel(): FakeChannel {
  const made = FakeChannel.made[0];
  if (!made) throw new Error('no channel');
  return made;
}

beforeAll(() => {
  vi.useFakeTimers();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  vi.mocked(viewedIds).mockReturnValue(['c1']);
  startSync();
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

beforeEach(() => {
  vi.mocked(viewedIds).mockReturnValue(['c1']);
  vi.mocked(catchUp).mockResolvedValue(undefined);
  vi.mocked(loadList).mockResolvedValue(undefined);
  vi.mocked(refreshLatest).mockResolvedValue(undefined);
  socket.open = true;
});

describe('keeping chat fresh', () => {
  it('listens on one channel, aird-chat-tabs', () => {
    expect(FakeChannel.made.map((made) => made.name)).toEqual(['aird-chat-tabs']);
  });

  it('applies socket frames and passes chat events on to the other tabs, but not socket state', () => {
    const message = frame('chat_message', { message: { id: 'm1' } });
    fromSocket(message);
    expect(applyFrame).toHaveBeenCalledWith(message);
    expect(channel().posted).toEqual([{ from: expect.stringMatching(/^t-/) as unknown, data: message }]);
    fromSocket(frame('chat_ws_close'));
    fromSocket(frame('call_invite'));
    expect(channel().posted).toHaveLength(1);
  });

  it('applies what other tabs relay, without relaying it again, and ignores its own posts', () => {
    const own = (channel().posted[0] as { from: string }).from;
    const before = channel().posted.length;
    const edited = frame('chat_message_edited', { message_id: 'm1' });
    channel().deliver({ from: 't-other', data: edited });
    expect(applyFrame).toHaveBeenCalledWith(edited);
    channel().deliver({ from: own, data: frame('chat_message_deleted') });
    channel().deliver({ from: 't-other', data: 'junk' });
    expect(applyFrame).toHaveBeenCalledTimes(1);
    expect(channel().posted).toHaveLength(before);
  });

  it('re-reads the open thread and the list when the socket opens', () => {
    fromSocket(frame('chat_ws_open'));
    expect(refreshLatest).toHaveBeenCalledWith('c1');
    expect(loadList).toHaveBeenCalled();
    expect(applyFrame).not.toHaveBeenCalled();
  });

  it('polls the open thread every 4 s with the socket up, and every 1.5 s without it', () => {
    vi.advanceTimersByTime(100); // the catch-up the open frame asked for
    vi.mocked(catchUp).mockClear();
    vi.advanceTimersByTime(4000);
    expect(catchUp).toHaveBeenCalledTimes(1);
    expect(catchUp).toHaveBeenCalledWith('c1');
    socket.open = false;
    fromSocket(frame('chat_ws_close'));
    vi.advanceTimersByTime(100);
    vi.mocked(catchUp).mockClear();
    vi.advanceTimersByTime(3000);
    expect(catchUp).toHaveBeenCalledTimes(2);
  });

  it('reloads the list every 15 s while the socket is down', () => {
    socket.open = false;
    vi.mocked(loadList).mockClear();
    vi.advanceTimersByTime(16_000);
    expect(loadList).toHaveBeenCalledTimes(1);
  });

  it('wakes the socket and catches up when the tab comes back or goes online', () => {
    document.dispatchEvent(new Event('visibilitychange'));
    globalThis.dispatchEvent(new Event('online'));
    expect(socket.wakes).toEqual(['visible', 'online']);
    expect(refreshLatest).toHaveBeenCalledTimes(2);
  });
});
