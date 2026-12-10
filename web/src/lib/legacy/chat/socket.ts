// The page's one /ws/chat socket, owned by the kept chat-ws.js
// (globalThis.AirdChatWS, loaded by the shell page). Reconnecting it ends
// Secure Chat rooms, so the new UI only listens, sends and asks it to wake.
// It is never imported here: a second copy would be a second socket.

/** A frame on /ws/chat: chat, Secure Chat, calls and live updates. */
export type ChatFrame = Readonly<Record<string, unknown>> & { readonly type: string };

interface AirdChatWS {
  connect(): void;
  reconnect(): void;
  wake(reason?: string): void;
  whenOpen(timeoutMs?: number): Promise<boolean>;
  send(payload: unknown): boolean;
  subscribe(listener: (message: unknown) => void): () => void;
  isOpen(): boolean;
}

function found(): AirdChatWS | null {
  const ws = (globalThis as { AirdChatWS?: AirdChatWS }).AirdChatWS;
  return ws && typeof ws.subscribe === 'function' ? ws : null;
}

function isFrame(message: unknown): message is ChatFrame {
  return typeof message === 'object' && message !== null && typeof (message as { type?: unknown }).type === 'string';
}

export interface ChatSocket {
  /** False when the frame couldn't be sent (closed, or no socket on this page). */
  send(frame: ChatFrame): boolean;
  /** Every frame, plus 'chat_ws_open' / 'chat_ws_close' / 'chat_wake' from chat-ws.js itself. */
  subscribe(listener: (frame: ChatFrame) => void): () => void;
  isOpen(): boolean;
  /** Resolves true once open (false after the timeout or without a socket). */
  whenOpen(timeoutMs?: number): Promise<boolean>;
  /** Probe after the page comes back; reconnects only if the socket is dead. */
  wake(reason?: string): void;
  /** Whether chat-ws.js is on this page at all. */
  readonly present: boolean;
}

/** The socket chat-ws.js owns on this page (calls are no-ops when there is none). */
export function chatSocket(): ChatSocket {
  const ws = found();
  return {
    present: ws !== null,
    send: (frame) => ws?.send(frame) === true,
    subscribe(listener) {
      if (!ws) return () => undefined;
      ws.connect();
      return ws.subscribe((message) => {
        if (isFrame(message)) listener(message);
      });
    },
    isOpen: () => ws?.isOpen() ?? false,
    whenOpen: (timeoutMs) => (ws ? ws.whenOpen(timeoutMs) : Promise.resolve(false)),
    wake: (reason) => ws?.wake(reason),
  };
}
