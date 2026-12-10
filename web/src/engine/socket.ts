// A socket for a protocol of a section's own: super search (/search/ws), P2P
// signalling (/p2p/signal, guests too), GitLab file comments
// (/ws/file-comments), the admin policy feed (/ws/policy-decisions), file
// streaming (/stream/…). Live updates for records ride the engine's live hub
// over /ws/chat instead; never open a second /ws/chat.
//
// Only the engine opens sockets (lint), so every socket follows one set of rules:
//  - same origin: it takes a path, never a URL;
//  - JSON text frames both ways; binary frames arrive as ArrayBuffers;
//  - after an unexpected close it reconnects, waiting 1 s, 2 s, 4 s … up to
//    30 s (with jitter, so a restarted server isn't hit by everyone at once),
//    and at once when the browser comes back online;
//  - it stops for good on close(), on 1008 (the server refused who we are),
//    or after any close when `retry: false` (one-shot sockets: a search).
//
//   const feed = openSocket<Decision, never>('/ws/policy-decisions', {
//     onMessage: (decision) => rows.value = [decision, ...rows.value],
//   });
//   onCleanup(() => feed.close());

export type SocketState = 'connecting' | 'open' | 'closed';

export interface SocketClose {
  readonly code: number;
  readonly reason: string;
  /** True when it will reconnect; false when it stays closed. */
  readonly retrying: boolean;
}

export interface SocketOptions<In> {
  /** Reconnect after an unexpected close (default true). False: one-shot. */
  readonly retry?: boolean;
  /** Each JSON text frame. Frames that aren't JSON are dropped. */
  readonly onMessage?: (frame: In) => void;
  readonly onBinary?: (data: ArrayBuffer) => void;
  /** Each (re)connect: send any subscription or hello again here. */
  readonly onOpen?: () => void;
  readonly onClose?: (info: SocketClose) => void;
}

export interface Socket<Out> {
  /** Sends one JSON frame; false when the socket isn't open (nothing is queued). */
  send(frame: Out): boolean;
  sendBinary(data: ArrayBuffer | ArrayBufferView<ArrayBuffer>): boolean;
  readonly state: SocketState;
  /** Closes it for good (no reconnect, no onClose). */
  close(): void;
}

/** The server refused who we are (signed out, or not allowed): retrying won't help. */
export const SOCKET_AUTH_REFUSED = 1008;
const FIRST_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;

type Factory = (url: string) => WebSocket;
const browserFactory: Factory = (url) => new WebSocket(url);
let factory: Factory = browserFactory;

/** Tests only: '@engine/testing' swaps in fake sockets (fakeSockets()). */
export function setSocketFactory(next: Factory | null): void {
  factory = next ?? browserFactory;
}

/** ws(s)://<this host><path>. Throws for anything but a same-origin path. */
export function socketUrl(path: string): string {
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new TypeError(`openSocket takes a same-origin path like /search/ws, not ${path}`);
  }
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}${path}`;
}

/** How long to wait before reconnect attempt `failures` (1, 2, …): half fixed, half random. */
export function retryDelay(failures: number, random: () => number = Math.random): number {
  const full = Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * 2 ** Math.min(Math.max(failures - 1, 0), 5));
  return Math.round(full / 2 + (random() * full) / 2);
}

export function openSocket<In = unknown, Out = unknown>(path: string, options: SocketOptions<In> = {}): Socket<Out> {
  const url = socketUrl(path);
  const retry = options.retry ?? true;
  let current: WebSocket | null = null;
  let state: SocketState = 'connecting';
  let stopped = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const online = () => {
    if (stopped || current || timer === undefined) return;
    clearTimeout(timer);
    connect();
  };

  function stop() {
    stopped = true;
    state = 'closed';
    clearTimeout(timer);
    timer = undefined;
    globalThis.removeEventListener?.('online', online);
  }

  function waitThenConnect() {
    failures += 1;
    timer = setTimeout(connect, retryDelay(failures));
  }

  function connect() {
    timer = undefined;
    state = 'connecting';
    let socket: WebSocket;
    try {
      socket = factory(url);
    } catch {
      // Blocked by the page's policy or the browser: retrying can't help.
      stop();
      options.onClose?.({ code: 1006, reason: 'could not open', retrying: false });
      return;
    }
    socket.binaryType = 'arraybuffer';
    current = socket;
    socket.onopen = () => {
      if (current !== socket) return;
      failures = 0;
      state = 'open';
      options.onOpen?.();
    };
    socket.onmessage = (event: MessageEvent<unknown>) => {
      if (current !== socket) return;
      if (typeof event.data === 'string') {
        let frame: In;
        try {
          frame = JSON.parse(event.data) as In;
        } catch {
          return;
        }
        options.onMessage?.(frame);
      } else if (event.data instanceof ArrayBuffer) {
        options.onBinary?.(event.data);
      }
    };
    socket.onclose = (event: CloseEvent) => {
      if (current !== socket) return;
      current = null;
      const retrying = retry && !stopped && event.code !== SOCKET_AUTH_REFUSED;
      if (retrying) state = 'connecting';
      else stop();
      options.onClose?.({ code: event.code, reason: event.reason, retrying });
      if (retrying) waitThenConnect();
    };
  }

  function sendRaw(data: string | ArrayBuffer | ArrayBufferView<ArrayBuffer>): boolean {
    if (!current || state !== 'open') return false;
    try {
      current.send(data);
      return true;
    } catch {
      return false;
    }
  }

  if (retry) globalThis.addEventListener?.('online', online);
  connect();

  return {
    send: (frame) => sendRaw(JSON.stringify(frame)),
    sendBinary: (data) => sendRaw(data),
    get state() {
      return state;
    },
    close() {
      const socket = current;
      current = null;
      stop();
      try {
        socket?.close(1000);
      } catch {
        // already gone
      }
    },
  };
}
