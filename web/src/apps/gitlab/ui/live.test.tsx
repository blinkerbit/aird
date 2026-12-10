// The comments socket's own reconnecting: joined only at comments_ready, slow
// after the server's 1013 "full" close (which follows an accepted upgrade),
// given up when it never joins, and reading the comments again on joining.
import { act, render } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSockets, type FakeSockets } from '@engine/testing';
import { GIVE_UP_AFTER, reconnectDelay, RESYNC_MS, STEADY_MS, TRY_AGAIN_LATER, useLiveComments, type CommentEvent } from './live';

const READY = { type: 'comments_ready', path: 'a.txt' };
const FULL = { type: 'error', message: 'Connection limit exceeded. Please try again later.' };

function Live({ path, onEvent, onResync }: Readonly<{ path: string; onEvent: (event: CommentEvent) => void; onResync: () => void }>) {
  useLiveComments(path, { onEvent, onResync });
  return null;
}

let sockets: FakeSockets;

function show(onResync = vi.fn(), onEvent = vi.fn()) {
  const view = render(<Live path="Work/a.txt" onEvent={onEvent} onResync={onResync} />);
  return { view, onResync, onEvent };
}

const latest = () => sockets.last('/ws/file-comments');

function wait(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  sockets = fakeSockets();
});

afterEach(() => {
  sockets.restore();
  vi.useRealTimers();
});

describe('reconnectDelay', () => {
  it('waits 1 s, 2 s … 30 s, and from a minute up to five after a 1013', () => {
    expect(reconnectDelay(1, 1006, () => 0)).toBe(500);
    expect(reconnectDelay(1, 1006, () => 1)).toBe(1000);
    expect(reconnectDelay(2, 1006, () => 1)).toBe(2000);
    expect(reconnectDelay(9, 1006, () => 1)).toBe(30_000);
    expect(reconnectDelay(1, TRY_AGAIN_LATER, () => 0)).toBe(30_000);
    expect(reconnectDelay(1, TRY_AGAIN_LATER, () => 1)).toBe(60_000);
    expect(reconnectDelay(9, TRY_AGAIN_LATER, () => 1)).toBe(300_000);
  });
});

describe('useLiveComments', () => {
  it('joins at comments_ready, not at open, and reads the comments again then', () => {
    const { onResync, onEvent } = show();
    expect(latest().path).toBe('/ws/file-comments?path=Work%2Fa.txt');
    act(() => latest().accept());
    expect(onResync).not.toHaveBeenCalled();
    act(() => latest().push(READY));
    expect(onResync).toHaveBeenCalledTimes(1);
    act(() => latest().push({ type: 'comment_deleted', id: 'c1' }));
    expect(onEvent).toHaveBeenCalledWith({ type: 'deleted', id: 'c1' });
  });

  it('waits a minute or more after the server says it is full, and gives up when it never joins', () => {
    const { onResync } = show();
    for (let attempt = 1; attempt <= GIVE_UP_AFTER; attempt++) {
      act(() => {
        latest().accept();
        latest().push(FULL);
        latest().drop(TRY_AGAIN_LATER, 'Connection limit exceeded');
      });
      expect(sockets.opened).toHaveLength(attempt);
      if (attempt === GIVE_UP_AFTER) break;
      wait(reconnectDelay(attempt, TRY_AGAIN_LATER, () => 0) - 1);
      expect(sockets.opened).toHaveLength(attempt);
      wait(reconnectDelay(attempt, TRY_AGAIN_LATER, () => 1));
      expect(sockets.opened).toHaveLength(attempt + 1);
    }
    wait(60 * 60_000);
    expect(sockets.opened).toHaveLength(GIVE_UP_AFTER);
    expect(onResync).not.toHaveBeenCalled();
  });

  it('keeps reconnecting a socket that joined before, backing off until it is steady again', () => {
    const { onResync } = show();
    act(() => {
      latest().accept();
      latest().push(READY);
    });
    for (let drop = 1; drop <= GIVE_UP_AFTER + 2; drop++) {
      act(() => latest().drop(1006));
      wait(reconnectDelay(drop, 1006, () => 0) - 1);
      expect(sockets.opened).toHaveLength(drop);
      wait(reconnectDelay(drop, 1006, () => 1));
      expect(sockets.opened).toHaveLength(drop + 1);
    }
    act(() => {
      latest().accept();
      latest().push(READY);
    });
    expect(onResync).toHaveBeenCalledTimes(2);
    // Up for a while: the next drop is retried within a second again.
    wait(STEADY_MS);
    act(() => latest().drop(1006));
    wait(1000);
    expect(sockets.opened).toHaveLength(GIVE_UP_AFTER + 4);
  });

  it('stays closed when the server refuses it (1008)', () => {
    show();
    act(() => latest().drop(1008, 'Access denied'));
    wait(10 * 60_000);
    expect(sockets.opened).toHaveLength(1);
  });

  it('closes its socket, and opens no other, when the screen goes away', () => {
    const { view } = show();
    const socket = latest();
    act(() => {
      socket.accept();
      socket.push(READY);
    });
    // Preact runs an effect's cleanup after paint: act lets it.
    act(() => view.unmount());
    expect(socket.closedWith).toBe(1000);
    wait(10 * 60_000);
    expect(sockets.opened).toHaveLength(1);
  });

  it('reads the comments again on coming back to the page, at most every 15 s', () => {
    const { onResync } = show();
    act(() => {
      globalThis.dispatchEvent(new Event('focus'));
    });
    expect(onResync).not.toHaveBeenCalled();
    wait(RESYNC_MS);
    act(() => {
      globalThis.dispatchEvent(new Event('focus'));
      globalThis.dispatchEvent(new Event('focus'));
    });
    expect(onResync).toHaveBeenCalledTimes(1);
  });
});
