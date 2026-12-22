import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class FakeSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = FakeSocket.CONNECTING;
    this.sent = [];
    FakeSocket.instances.push(this);
  }

  close() {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({ code: 1000 });
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }

  receive(payload) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

async function loadChatWs() {
  vi.resetModules();
  delete globalThis.AirdChatWS;
  await import('/static/js/chat-ws.js');
  return globalThis.AirdChatWS;
}

describe('chat socket liveness', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    document.body.innerHTML = '<a href="/chat">Chat</a>';
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete globalThis.AirdChatWS;
    document.body.innerHTML = '';
  });

  it('opens a new socket when a ping gets no pong', async () => {
    await loadChatWs();
    const first = FakeSocket.instances[0];
    first.open();
    vi.advanceTimersByTime(25000);
    expect(first.sent).toContainEqual({ type: 'ping' });
    vi.advanceTimersByTime(9999);
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(first.readyState).toBe(FakeSocket.CLOSED);
  });

  it('keeps the socket while pongs come back', async () => {
    await loadChatWs();
    const first = FakeSocket.instances[0];
    first.open();
    vi.advanceTimersByTime(25000);
    first.receive({ type: 'pong' });
    vi.advanceTimersByTime(10000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('does not push a running wake probe back', async () => {
    const ws = await loadChatWs();
    const first = FakeSocket.instances[0];
    first.open();
    vi.advanceTimersByTime(100);
    ws.wake('visible');
    vi.advanceTimersByTime(1500);
    ws.wake('online');
    vi.advanceTimersByTime(500);
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('a pong ends the wake probe without reconnecting', async () => {
    const ws = await loadChatWs();
    const first = FakeSocket.instances[0];
    first.open();
    vi.advanceTimersByTime(100);
    ws.wake('visible');
    first.receive({ type: 'pong' });
    vi.advanceTimersByTime(2000);
    expect(FakeSocket.instances).toHaveLength(1);
  });
});

describe('chat socket away status', () => {
  let state = 'visible';

  function setVisibility(next) {
    state = next;
    document.dispatchEvent(new Event('visibilitychange'));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    state = 'visible';
    vi.stubGlobal('WebSocket', FakeSocket);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.body.innerHTML = '<a href="/chat">Chat</a>';
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete document.visibilityState;
    delete globalThis.AirdChatWS;
    document.body.innerHTML = '';
  });

  it('says when the page goes to the background and comes back', async () => {
    await loadChatWs();
    const first = FakeSocket.instances[0];
    first.open();
    setVisibility('hidden');
    expect(first.sent).toContainEqual({ type: 'chat_available', online: false });
    setVisibility('visible');
    expect(first.sent).toContainEqual({ type: 'chat_available', online: true });
  });

  it('opens a new socket as away after a minute in the background', async () => {
    const ws = await loadChatWs();
    const first = FakeSocket.instances[0];
    expect(first.url.endsWith('/ws/chat')).toBe(true);
    first.open();
    setVisibility('hidden');
    vi.advanceTimersByTime(60000);
    first.receive({ type: 'pong' });
    ws.reconnect();
    const next = FakeSocket.instances.at(-1);
    expect(next.url.endsWith('/ws/chat?available=0')).toBe(true);
    next.open();
    expect(next.sent).toContainEqual({ type: 'chat_available', online: false });
  });
});

