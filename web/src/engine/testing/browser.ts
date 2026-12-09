// Browser parts tabs share, for tests: Web Locks and BroadcastChannels that
// several engines in one test share like tabs of one browser.

interface Waiting {
  readonly name: string;
  readonly grant: () => void;
}

type Callback = (lock: Lock | null) => unknown;

/** Exclusive Web Locks in memory (enough for the engine: request, ifAvailable, signal, query). */
export function fakeLocks(): LockManager {
  const held = new Set<string>();
  const waiting: Waiting[] = [];

  // The lock passes straight to the next request waiting for it.
  const next = (name: string) => {
    const index = waiting.findIndex((item) => item.name === name);
    if (index < 0) {
      held.delete(name);
      return;
    }
    waiting.splice(index, 1)[0]?.grant();
  };

  const wait = (name: string, signal: AbortSignal | undefined) =>
    new Promise<void>((resolve, reject) => {
      const item: Waiting = { name, grant: resolve };
      waiting.push(item);
      signal?.addEventListener(
        'abort',
        () => {
          const at = waiting.indexOf(item);
          if (at < 0) return;
          waiting.splice(at, 1);
          reject(new DOMException('The lock request was aborted.', 'AbortError'));
        },
        { once: true },
      );
    });

  async function request(name: string, options: LockOptions | Callback, maybe?: Callback): Promise<unknown> {
    const opts: LockOptions = typeof options === 'function' ? {} : options;
    const callback = typeof options === 'function' ? options : maybe;
    if (!callback) throw new TypeError('No callback.');
    if (opts.signal?.aborted) throw new DOMException('The lock request was aborted.', 'AbortError');
    if (held.has(name)) {
      if (opts.ifAvailable) return callback(null);
      await wait(name, opts.signal);
    } else {
      held.add(name);
    }
    try {
      return await callback({ name, mode: 'exclusive' });
    } finally {
      next(name);
    }
  }

  return {
    request,
    query: () =>
      Promise.resolve({
        held: [...held].map((name) => ({ name, mode: 'exclusive' as const, clientId: '' })),
        pending: waiting.map(({ name }) => ({ name, mode: 'exclusive' as const, clientId: '' })),
      }),
  };
}

/** BroadcastChannels in memory: channels of one hub with the same name hear each other (not themselves). */
export function fakeChannels(): (name: string) => BroadcastChannel {
  const open = new Set<FakeChannel>();

  class FakeChannel extends EventTarget {
    #closed = false;

    constructor(readonly name: string) {
      super();
      open.add(this);
    }

    postMessage(message: unknown): void {
      if (this.#closed) throw new DOMException('The channel is closed.', 'InvalidStateError');
      const data = structuredClone(message);
      for (const other of open) {
        if (other === this || other.name !== this.name) continue;
        setTimeout(() => {
          if (open.has(other)) other.dispatchEvent(new MessageEvent('message', { data }));
        }, 0);
      }
    }

    close(): void {
      this.#closed = true;
      open.delete(this);
    }
  }

  return (name) => new FakeChannel(name) as unknown as BroadcastChannel;
}
