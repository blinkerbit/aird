// openSocket: one set of rules for every socket a section opens.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openSocket, SOCKET_AUTH_REFUSED, type SocketClose } from '@engine';
import { retryDelay, socketUrl, SOCKET_TRY_LATER } from '@engine/socket';
import { fakeSockets, type FakeSockets } from '@engine/testing';

let sockets: FakeSockets;

beforeEach(() => {
  vi.useFakeTimers();
  sockets = fakeSockets();
});

afterEach(() => {
  sockets.restore();
  vi.useRealTimers();
});

describe('socketUrl', () => {
  it('turns a path into a socket URL on this host', () => {
    expect(socketUrl('/search/ws?x=1')).toBe(`ws://${location.host}/search/ws?x=1`);
  });

  it('refuses anything that is not a same-origin path', () => {
    expect(() => socketUrl('wss://elsewhere.example/ws')).toThrow(TypeError);
    expect(() => socketUrl('//elsewhere.example/ws')).toThrow(TypeError);
    expect(() => socketUrl('search/ws')).toThrow(TypeError);
  });
});

describe('retryDelay', () => {
  it('doubles from 1 s up to 30 s, half of it random', () => {
    expect(retryDelay(1, () => 0)).toBe(500);
    expect(retryDelay(1, () => 1)).toBe(1000);
    expect(retryDelay(3, () => 1)).toBe(4000);
    expect(retryDelay(10, () => 1)).toBe(30_000);
    expect(retryDelay(10, () => 0)).toBe(15_000);
  });

  it('doubles from 1 min up to 5 min when the server is full', () => {
    expect(retryDelay(1, () => 1, true)).toBe(60_000);
    expect(retryDelay(1, () => 0, true)).toBe(30_000);
    expect(retryDelay(3, () => 1, true)).toBe(240_000);
    expect(retryDelay(10, () => 1, true)).toBe(300_000);
  });
});

describe('openSocket', () => {
  it('sends and receives JSON frames once open', () => {
    const got: unknown[] = [];
    const socket = openSocket<{ n: number }, { q: string }>('/search/ws', { onMessage: (frame) => got.push(frame) });
    const server = sockets.last('/search/ws');
    expect(socket.state).toBe('connecting');
    expect(socket.send({ q: 'early' })).toBe(false);

    server.accept();
    expect(socket.state).toBe('open');
    expect(socket.send({ q: 'tax' })).toBe(true);
    expect(server.sent).toEqual([{ q: 'tax' }]);

    server.push({ n: 1 });
    server.pushText('not json');
    server.push({ n: 2 });
    expect(got).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it('passes binary frames through as ArrayBuffers', () => {
    const got: ArrayBuffer[] = [];
    const socket = openSocket('/p2p/signal', { onBinary: (data) => got.push(data) });
    const server = sockets.last();
    expect(server.binaryType).toBe('arraybuffer');
    server.accept();
    const bytes = new Uint8Array([1, 2, 3]);
    expect(socket.sendBinary(bytes)).toBe(true);
    expect(server.sent).toEqual([bytes]);
    server.pushBinary(bytes.buffer);
    expect(got).toEqual([bytes.buffer]);
  });

  it('reconnects after an unexpected close, waiting longer each time, and calls onOpen again', () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const opens = vi.fn();
    const closes: SocketClose[] = [];
    openSocket('/ws/policy-decisions', { onOpen: opens, onClose: (info) => closes.push(info) });
    sockets.last().accept();
    sockets.last().drop(1006);
    expect(closes).toEqual([{ code: 1006, reason: '', retrying: true }]);
    expect(sockets.opened).toHaveLength(1);

    vi.advanceTimersByTime(999);
    expect(sockets.opened).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets.opened).toHaveLength(2);

    sockets.last().drop(1006); // never opened: the next wait doubles
    vi.advanceTimersByTime(1999);
    expect(sockets.opened).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets.opened).toHaveLength(3);

    sockets.last().accept();
    expect(opens).toHaveBeenCalledTimes(2);
    sockets.last().push({ hello: true }); // a frame proves it works: back to the first delay
    sockets.last().drop(1001);
    vi.advanceTimersByTime(1000);
    expect(sockets.opened).toHaveLength(4);
  });

  it('keeps backing off while the server accepts and drops it at once', () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    openSocket('/ws/policy-decisions');
    for (const wait of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
      sockets.last().accept();
      sockets.last().drop(1011);
      const count = sockets.opened.length;
      vi.advanceTimersByTime(wait - 1);
      expect(sockets.opened).toHaveLength(count);
      vi.advanceTimersByTime(1);
      expect(sockets.opened).toHaveLength(count + 1);
    }
  });

  it('keeps backing off when the server sends an error frame and closes on purpose', () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    openSocket('/ws/policy-decisions');
    for (const wait of [1000, 2000, 4000, 8000]) {
      sockets.last().accept();
      sockets.last().push({ type: 'error', message: 'Database unavailable' });
      sockets.last().drop(1011, 'Database unavailable');
      const count = sockets.opened.length;
      vi.advanceTimersByTime(wait - 1);
      expect(sockets.opened).toHaveLength(count);
      vi.advanceTimersByTime(1);
      expect(sockets.opened).toHaveLength(count + 1);
    }
  });

  it('starts the waits over once a connection stayed open a while or sent a frame', () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    openSocket('/ws/policy-decisions');
    sockets.last().drop(1006);
    vi.advanceTimersByTime(1000);
    sockets.last().drop(1006);
    vi.advanceTimersByTime(2000);
    expect(sockets.opened).toHaveLength(3); // the next wait would be 4 s

    sockets.last().accept();
    vi.advanceTimersByTime(10_000); // open long enough to count as working
    sockets.last().drop(1006);
    vi.advanceTimersByTime(1000);
    expect(sockets.opened).toHaveLength(4);

    sockets.last().accept();
    vi.advanceTimersByTime(9000); // not long enough, and silent: the wait grows
    sockets.last().drop(1006);
    vi.advanceTimersByTime(1999);
    expect(sockets.opened).toHaveLength(4);
    vi.advanceTimersByTime(1);
    expect(sockets.opened).toHaveLength(5);

    sockets.last().accept();
    sockets.last().pushBinary(new ArrayBuffer(1)); // any frame proves it works
    sockets.last().drop(1006);
    vi.advanceTimersByTime(1000);
    expect(sockets.opened).toHaveLength(6);
  });

  it('waits minutes, not seconds, when the server is full (1013)', () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const closes: SocketClose[] = [];
    openSocket('/ws/policy-decisions', { onClose: (info) => closes.push(info) });
    sockets.last().drop(1006);
    vi.advanceTimersByTime(1000);
    // The server says it is full the way Aird does: an error frame, then 1013.
    for (const wait of [60_000, 120_000, 240_000, 300_000, 300_000]) {
      sockets.last().accept();
      sockets.last().push({ type: 'error', message: 'Connection limit exceeded. Please try again later.' });
      sockets.last().drop(SOCKET_TRY_LATER, 'Connection limit exceeded');
      const count = sockets.opened.length;
      vi.advanceTimersByTime(wait - 1);
      expect(sockets.opened).toHaveLength(count);
      vi.advanceTimersByTime(1);
      expect(sockets.opened).toHaveLength(count + 1);
    }
    expect(closes.every((info) => info.retrying)).toBe(true);

    // Let in at last: after a while there, being turned away waits 1 min again,
    sockets.last().accept();
    vi.advanceTimersByTime(10_000);
    sockets.last().drop(SOCKET_TRY_LATER);
    vi.advanceTimersByTime(59_999);
    expect(sockets.opened).toHaveLength(7);
    vi.advanceTimersByTime(1);
    expect(sockets.opened).toHaveLength(8);
    // and once it works, an ordinary drop waits 1 s.
    sockets.last().accept();
    sockets.last().push({ hello: true });
    sockets.last().drop(1006);
    vi.advanceTimersByTime(1000);
    expect(sockets.opened).toHaveLength(9);
  });

  it('stops for good when the server refuses who we are (1008)', () => {
    const closes: SocketClose[] = [];
    const socket = openSocket('/ws/file-comments?project=1', { onClose: (info) => closes.push(info) });
    sockets.last().accept();
    sockets.last().drop(SOCKET_AUTH_REFUSED, 'auth');
    expect(closes).toEqual([{ code: SOCKET_AUTH_REFUSED, reason: 'auth', retrying: false }]);
    expect(socket.state).toBe('closed');
    vi.advanceTimersByTime(60_000);
    expect(sockets.opened).toHaveLength(1);
  });

  it('is one-shot with retry: false', () => {
    const socket = openSocket('/search/ws', { retry: false });
    sockets.last().accept();
    sockets.last().drop(1000);
    expect(socket.state).toBe('closed');
    vi.advanceTimersByTime(60_000);
    expect(sockets.opened).toHaveLength(1);
  });

  it('close() ends it without onClose, and stops a pending reconnect', () => {
    const onClose = vi.fn();
    const socket = openSocket('/ws/policy-decisions', { onClose });
    const first = sockets.last();
    first.accept();
    socket.close();
    expect(first.closedWith).toBe(1000);
    expect(socket.state).toBe('closed');
    first.drop(1000); // the browser's late close event is ignored
    expect(onClose).not.toHaveBeenCalled();

    const again = openSocket('/ws/policy-decisions', { onClose });
    sockets.last().drop(1006);
    again.close();
    vi.advanceTimersByTime(60_000);
    expect(sockets.opened).toHaveLength(2);
  });

  it('stays closed when onClose itself calls close()', () => {
    const closes: SocketClose[] = [];
    const socket = openSocket('/ws/policy-decisions', {
      onClose: (info) => {
        closes.push(info);
        socket.close();
      },
    });
    sockets.last().accept();
    sockets.last().drop(1006);
    expect(closes).toEqual([{ code: 1006, reason: '', retrying: true }]);
    expect(socket.state).toBe('closed');
    expect(vi.getTimerCount()).toBe(0); // no reconnect waiting
    vi.advanceTimersByTime(10 * 60_000);
    globalThis.dispatchEvent(new Event('online'));
    expect(sockets.opened).toHaveLength(1);
  });

  it('reconnects at once when the browser comes back online', () => {
    openSocket('/ws/policy-decisions');
    sockets.last().drop(1006);
    expect(sockets.opened).toHaveLength(1);
    globalThis.dispatchEvent(new Event('online'));
    expect(sockets.opened).toHaveLength(2);
  });

  it('ignores events from a socket it has let go', () => {
    const got: unknown[] = [];
    const socket = openSocket('/search/ws', { onMessage: (frame) => got.push(frame) });
    const first = sockets.last();
    first.accept();
    socket.close();
    first.push({ late: true });
    expect(got).toEqual([]);
  });
});
