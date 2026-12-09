// The engine's live updates ride the page's one /ws/chat socket, owned by the
// kept chat-ws.js (globalThis.AirdChatWS). Reconnecting it ourselves would end
// Secure Chat rooms, so this only listens and sends through it.
import type { LiveFrame, LiveTransport } from '@engine';

interface ChatSocket {
  connect?: () => void;
  send: (payload: unknown) => unknown;
  subscribe: (listener: (message: unknown) => void) => () => void;
  isOpen: () => boolean;
}

function socket(): ChatSocket | null {
  const found = (globalThis as { AirdChatWS?: ChatSocket }).AirdChatWS;
  return found && typeof found.subscribe === 'function' ? found : null;
}

function isFrame(message: unknown): message is LiveFrame {
  return typeof message === 'object' && message !== null && typeof (message as { type?: unknown }).type === 'string';
}

/** A transport over chat-ws.js, or null when the page has no chat socket. */
export function chatSocketTransport(): LiveTransport | null {
  const ws = socket();
  if (!ws) return null;
  ws.connect?.();
  const on = (type: string, listener: () => void) =>
    ws.subscribe((message) => {
      if (isFrame(message) && message.type === type) listener();
    });
  return {
    send: (frame) => ws.send(frame) !== false,
    isOpen: () => ws.isOpen(),
    onFrame: (listener) =>
      ws.subscribe((message) => {
        if (isFrame(message) && message.type !== 'chat_ws_open' && message.type !== 'chat_ws_close') listener(message);
      }),
    onOpen: (listener) => on('chat_ws_open', listener),
    onClose: (listener) => on('chat_ws_close', listener),
  };
}
