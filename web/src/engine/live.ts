// Live updates over /ws/chat. Several parts of the engine want topics (the
// leader tab's sync, this tab's presence); the socket gets their union in one
// live_subscribe, sent again after every reconnect. Incoming frames are routed
// by type.
import type { LivePresence, LivePresenceSend, LiveState, Notify } from '@contracts/wire.generated';
import type { LiveFrame, LiveTransport } from './types';

/** live_subscribe takes at most this many topics (LiveSubscribe in the wire schema). */
export const MAX_TOPICS = 64;

export interface LiveHub {
  /** Topics wanted by `owner`; replaces that owner's earlier set. */
  want(owner: string, topics: readonly string[]): void;
  onState(listener: (frame: LiveState) => void): () => void;
  onPresence(listener: (frame: LivePresence) => void): () => void;
  onNotify(listener: (frame: Notify) => void): () => void;
  /** Each (re)connect: anything may have been missed meanwhile. */
  onOpen(listener: () => void): () => void;
  sendPresence(frame: LivePresenceSend): boolean;
  readonly connected: boolean;
  close(): void;
}

type Listener<T> = (value: T) => void;

function fanOut<T>() {
  const listeners = new Set<Listener<T>>();
  return {
    add(listener: Listener<T>) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(value: T) {
      for (const listener of listeners) {
        try {
          listener(value);
        } catch {
          // One listener's failure stays its own.
        }
      }
    },
  };
}

export function createLiveHub(transport: LiveTransport | null): LiveHub {
  const wanted = new Map<string, readonly string[]>();
  let sent = '';
  const states = fanOut<LiveState>();
  const presence = fanOut<LivePresence>();
  const notifies = fanOut<Notify>();
  const opens = fanOut<undefined>();

  const union = () => [...new Set([...wanted.values()].flat())].sort((a, b) => a.localeCompare(b)).slice(0, MAX_TOPICS);

  function subscribe(force: boolean) {
    if (!transport?.isOpen()) return;
    const topics = union();
    const text = topics.join('\n');
    if (!force && text === sent) return;
    if (transport.send({ type: 'live_subscribe', topics })) sent = text;
  }

  const offFrame = transport?.onFrame((frame: LiveFrame) => {
    if (frame.type === 'live_state') states.emit(frame as unknown as LiveState);
    else if (frame.type === 'live_presence') presence.emit(frame as unknown as LivePresence);
    else if (frame.type === 'notify') notifies.emit(frame as unknown as Notify);
  });
  const offOpen = transport?.onOpen(() => {
    sent = '';
    subscribe(true);
    opens.emit(undefined);
  });

  return {
    want(owner, topics) {
      if (topics.length) wanted.set(owner, topics);
      else wanted.delete(owner);
      subscribe(false);
    },
    onState: (listener) => states.add(listener),
    onPresence: (listener) => presence.add(listener),
    onNotify: (listener) => notifies.add(listener),
    onOpen: (listener) => opens.add(listener),
    sendPresence: (frame) => transport?.send(frame as unknown as LiveFrame) ?? false,
    get connected() {
      return transport?.isOpen() ?? false;
    },
    close() {
      offFrame?.();
      offOpen?.();
    },
  };
}
