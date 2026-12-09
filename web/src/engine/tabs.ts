// Several tabs share one cache. One of them, the leader, keeps it fresh (live
// updates, catching up after a reconnect) and sends changes left behind by
// tabs that closed; the others read the cache and hear about what changed over
// a BroadcastChannel. Web Locks choose the leader: when it closes, the next tab
// in line takes over. Each tab also holds a lock named after itself, so the
// leader can tell which tabs are still open.
import type { Where } from './types';

export type TabMessage =
  /** The shared outbox changed: read it again. */
  | { readonly type: 'outbox' }
  /** These cached records changed (record keys). */
  | { readonly type: 'records'; readonly keys: readonly string[] }
  /** A type was synced: its queries may have changed. */
  | { readonly type: 'synced'; readonly where: Where }
  /** A type's cache was dropped: reload what you show. */
  | { readonly type: 'reset'; readonly where: Where }
  /** The cache was deleted (sign-out): stop. */
  | { readonly type: 'wiped' };

export interface Tabs {
  readonly tabId: string;
  readonly isLeader: boolean;
  onLeader(listener: () => void): () => void;
  post(message: TabMessage): void;
  onMessage(listener: (message: TabMessage) => void): () => void;
  /** Ids of the tabs still open, or null when this browser can't tell. */
  openTabs(): Promise<ReadonlySet<string> | null>;
  /** Settles once that tab has closed (at once when this browser can't tell). */
  whenClosed(tabId: string): Promise<void>;
  close(): void;
}

export interface TabsOptions {
  readonly user: string;
  readonly tabId: string;
  /** navigator.locks; null when missing (then every tab leads). */
  readonly locks?: LockManager | null;
  readonly channel?: ((name: string) => BroadcastChannel) | null;
}

export function lockPrefix(user: string): string {
  return `aird-engine:${user}`;
}

function openChannel(make: TabsOptions['channel'], name: string): BroadcastChannel | null {
  if (make !== undefined) return make?.(name) ?? null;
  return typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(name);
}

export function createTabs(options: TabsOptions): Tabs {
  const prefix = lockPrefix(options.user);
  const tabPrefix = `${prefix}:tab:`;
  const locks = options.locks === undefined ? (globalThis.navigator?.locks ?? null) : options.locks;
  const channel = openChannel(options.channel, prefix);
  const leaderListeners = new Set<() => void>();
  const messageListeners = new Set<(message: TabMessage) => void>();
  let leader = false;
  // Ends lock requests still waiting when this tab closes.
  const stop = new AbortController();
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const becomeLeader = () => {
    leader = true;
    for (const listener of leaderListeners) listener();
  };

  if (locks) {
    locks.request(`${tabPrefix}${options.tabId}`, () => held).catch(() => undefined);
    locks
      .request(`${prefix}:leader`, { signal: stop.signal }, () => {
        becomeLeader();
        return held;
      })
      .catch(() => undefined);
  } else {
    queueMicrotask(becomeLeader);
  }

  const onChannelMessage = (event: MessageEvent<TabMessage>) => {
    for (const listener of messageListeners) listener(event.data);
  };
  channel?.addEventListener('message', onChannelMessage);

  return {
    tabId: options.tabId,
    get isLeader() {
      return leader;
    },
    onLeader(listener) {
      leaderListeners.add(listener);
      if (leader) queueMicrotask(listener);
      return () => {
        leaderListeners.delete(listener);
      };
    },
    post(message) {
      channel?.postMessage(message);
    },
    onMessage(listener) {
      messageListeners.add(listener);
      return () => {
        messageListeners.delete(listener);
      };
    },
    async openTabs() {
      if (!locks) return null;
      const state = await locks.query();
      const ids = new Set<string>();
      for (const lock of state.held ?? []) {
        if (lock.name?.startsWith(tabPrefix)) ids.add(lock.name.slice(tabPrefix.length));
      }
      return ids;
    },
    async whenClosed(tabId) {
      if (!locks) return;
      // Free only once that tab is gone (its own lock is held while it is open).
      await locks.request(`${tabPrefix}${tabId}`, { signal: stop.signal }, () => undefined);
    },
    close() {
      stop.abort();
      release();
      channel?.removeEventListener('message', onChannelMessage);
      channel?.close();
      leaderListeners.clear();
      messageListeners.clear();
    },
  };
}
