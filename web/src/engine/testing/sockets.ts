// Fake sockets for tests of code that calls openSocket (search, P2P, the admin
// feed): every socket the code opens is recorded, and the test plays the
// server: accept() it, push() frames, drop() it with a close code.
//
//   const sockets = fakeSockets();
//   render(<SearchScreen />);
//   const socket = sockets.last('/search/ws');
//   socket.accept();
//   expect(socket.sent).toEqual([{ query: 'tax' }]);
//   socket.push({ type: 'match', path: '/docs/tax.pdf' });
//   sockets.restore();
import { setSocketFactory } from '../socket';

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;

export class FakeWebSocket {
  readyState = CONNECTING;
  binaryType: BinaryType = 'blob';
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  /** What the code sent: parsed JSON for text frames, the bytes for binary ones. */
  readonly sent: unknown[] = [];
  /** The code the client closed it with (null: it didn't). */
  closedWith: number | null = null;

  constructor(readonly url: string) {}

  /** The path and query it was opened to (/search/ws?x=1). */
  get path(): string {
    const parsed = new URL(this.url);
    return parsed.pathname + parsed.search;
  }

  send(data: string | ArrayBuffer | ArrayBufferView<ArrayBuffer>): void {
    if (this.readyState !== OPEN) throw new Error('FakeWebSocket: send before open');
    this.sent.push(typeof data === 'string' ? JSON.parse(data) : data);
  }

  close(code = 1000): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.closedWith = code;
  }

  // The server's side.

  accept(): void {
    this.readyState = OPEN;
    this.onopen?.({ type: 'open' } as Event);
  }

  /** One JSON text frame from the server. */
  push(frame: unknown): void {
    this.pushText(JSON.stringify(frame));
  }

  pushText(text: string): void {
    this.onmessage?.({ type: 'message', data: text } as MessageEvent);
  }

  pushBinary(data: ArrayBuffer): void {
    this.onmessage?.({ type: 'message', data } as MessageEvent);
  }

  /** The server (or the network) ends it: 1006 is a dropped connection, 1008 a refusal. */
  drop(code = 1006, reason = ''): void {
    this.readyState = CLOSED;
    this.onclose?.({ type: 'close', code, reason, wasClean: code === 1000 } as CloseEvent);
  }
}

export interface FakeSockets {
  /** Every socket opened since fakeSockets(), oldest first. */
  readonly opened: readonly FakeWebSocket[];
  /** The newest socket opened to `path` (its pathname; any query is ignored), or the newest of all. */
  last(path?: string): FakeWebSocket;
  /** Back to real sockets. */
  restore(): void;
}

export function fakeSockets(): FakeSockets {
  const opened: FakeWebSocket[] = [];
  setSocketFactory((url) => {
    const socket = new FakeWebSocket(url);
    opened.push(socket);
    return socket as unknown as WebSocket;
  });
  return {
    opened,
    last(path) {
      const matching = path ? opened.filter((socket) => new URL(socket.url).pathname === path) : opened;
      const socket = matching.at(-1);
      if (!socket) throw new Error(path ? `fakeSockets: nothing opened to ${path}` : 'fakeSockets: nothing opened');
      return socket;
    },
    restore() {
      setSocketFactory(null);
    },
  };
}
