// The engine core: ties the cache, sources, records, queries, outbox, sync,
// live updates and tabs together, and answers the page (see CoreApi). It runs
// in the engine worker, or on the page in tests and as a fallback; it never
// touches the DOM.
import type { LiveState } from '@contracts/wire.generated';
import { createMemoryCache, deleteCacheDatabase, openIdbCache } from '../cache';
import type { Cache } from '../cache';
import { EngineError } from '../errors';
import { createHttp } from '../http';
import type { Http } from '../http';
import { JmapClient } from '../jmap/client';
import type { JmapCall } from '../jmap/client';
import { createJmapSource } from '../jmap/source';
import type { JmapSession } from '../jmap/types';
import { recordKey } from '../keys';
import { createLiveHub } from '../live';
import type { LiveHub } from '../live';
import type { CoreEvent, InitConfig, Outcome } from '../protocol';
import type { SourceDef } from '../source-def';
import { createTabs } from '../tabs';
import type { TabMessage, Tabs } from '../tabs';
import type { ChangeSpec, DataRecord, EngineStatus, LiveFrame, LiveTransport, QuerySpec, Where } from '../types';
import type { CoreContext } from './context';
import { STATE_PREFIX, whereOf } from './context';
import { Outbox } from './outbox';
import { Queries } from './queries';
import { RecordStore } from './records';
import { Syncer } from './sync';

export interface CoreEnv {
  readonly fetch?: typeof fetch;
  /** Sources by id, used before the generated registry (tests, built-ins). */
  readonly sources?: readonly SourceDef[];
  /** Load a section's source by id (the generated registry). */
  readonly loadSource?: (id: string) => Promise<SourceDef | null>;
  readonly locks?: LockManager | null;
  readonly channel?: ((name: string) => BroadcastChannel) | null;
  readonly openCache?: (user: string) => Promise<Cache>;
  readonly now?: () => number;
  /** Base for relative URLs (tests). */
  readonly base?: string;
  /** How often the leader catches up when live updates are off. Default 5 min; 0 never. */
  readonly pollMs?: number;
}

const SESSION_META = 'jmap:session';
const ACCOUNTS_META = 'accounts';
/** Records the cache keeps before dropping the oldest. */
const CACHE_RECORDS = 20_000;
const XSRF_WAIT_MS = 10_000;
/**
 * Every tab listens to the live topics, but the leader syncs. Another tab acts
 * on a frame itself when the cache hasn't reached the new state this long after
 * it: a leader in a background tab the browser put to sleep or slowed down left
 * new mail out of the open Mail tab until something else woke it.
 */
const FOLLOWER_WAIT_MS = 1500;

/**
 * Page calls name the call whose result they use by its index in the list
 * ('#ids': { resultOf: 0, path: '/ids' }); the batch gives calls their own ids.
 */
function withReferences(args: Readonly<Record<string, unknown>>, made: readonly JmapCall[]): Readonly<Record<string, unknown>> {
  let out: Record<string, unknown> | null = null;
  for (const [key, value] of Object.entries(args)) {
    if (!key.startsWith('#') || !value || typeof value !== 'object') continue;
    const ref = value as { readonly resultOf?: unknown; readonly path?: unknown; readonly name?: unknown };
    if (typeof ref.resultOf !== 'number') continue;
    const call = made[ref.resultOf];
    if (!call || typeof ref.path !== 'string') throw new EngineError({ code: 'bad_request', message: `${key} refers to no earlier call.` });
    out ??= { ...args };
    out[key] = typeof ref.name === 'string' ? call.ref(ref.path, ref.name) : call.ref(ref.path);
  }
  return out ?? args;
}

export async function outcome<T>(work: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    return { ok: false, error: EngineError.from(error).toInfo() };
  }
}

/** The live socket as the core sees it: the page forwards its frames. */
function relayTransport(send: (frame: LiveFrame) => void) {
  let open = false;
  const frames = new Set<(frame: LiveFrame) => void>();
  const opens = new Set<() => void>();
  const transport: LiveTransport = {
    send(frame) {
      if (!open) return false;
      send(frame);
      return true;
    },
    isOpen: () => open,
    onFrame(listener) {
      frames.add(listener);
      return () => {
        frames.delete(listener);
      };
    },
    onOpen(listener) {
      opens.add(listener);
      return () => {
        opens.delete(listener);
      };
    },
  };
  return {
    transport,
    frame: (frame: LiveFrame) => frames.forEach((listener) => listener(frame)),
    opened() {
      open = true;
      opens.forEach((listener) => listener());
    },
    closed() {
      open = false;
    },
  };
}

export class EngineCore {
  readonly #emit: (event: CoreEvent) => void;
  readonly #config: InitConfig;
  readonly #cache: Cache;
  readonly #tabs: Tabs;
  readonly #http: Http;
  readonly #jmap: JmapClient;
  readonly #store: RecordStore;
  readonly #outbox: Outbox;
  readonly #sync: Syncer;
  readonly #queries: Queries;
  readonly #live: LiveHub;
  readonly #relay: ReturnType<typeof relayTransport>;
  readonly #sources = new Map<string, Promise<SourceDef>>();
  readonly #watches = new Map<number, string[]>();
  readonly #transfers = new Map<string, AbortController>();
  /** Other tabs with queued changes this (leader) tab waits on, to send them if the tab closes. */
  readonly #watchedTabs = new Set<string>();
  readonly #env: CoreEnv;
  #status: EngineStatus;
  #statusRev = 0;
  #xsrf: string;
  #xsrfWaiters: ((token: string) => void)[] = [];
  #accounts: [source: string, account: string][] = [];
  #dirtyKeys = new Set<string>();
  #dirtyViews = new Set<number>();
  /** Records nothing shows any more, for the page to let go of. */
  #droppedKeys = new Set<string>();
  #outboxDirty = false;
  /** change-done / change-failed, sent after what they changed. */
  #settled: CoreEvent[] = [];
  #flushQueued = false;
  #poll: ReturnType<typeof setInterval> | undefined;
  #stopped = false;

  static async start(config: InitConfig, emit: (event: CoreEvent) => void, env: CoreEnv = {}): Promise<EngineCore> {
    let cache: Cache;
    if (config.memoryOnly) cache = createMemoryCache();
    else {
      try {
        cache = await (env.openCache ?? openIdbCache)(config.user);
      } catch {
        cache = createMemoryCache();
      }
    }
    const core = new EngineCore(config, emit, env, cache);
    await core.#begin();
    return core;
  }

  private constructor(config: InitConfig, emit: (event: CoreEvent) => void, env: CoreEnv, cache: Cache) {
    this.#config = config;
    this.#emit = emit;
    this.#env = env;
    this.#cache = cache;
    this.#xsrf = config.xsrf;
    this.#status = {
      ready: false,
      online: config.online,
      auth: 'ok',
      leader: false,
      storage: cache.kind,
      live: false,
      pending: 0,
      failed: 0,
      conflicts: 0,
    };
    this.#tabs = createTabs({
      user: config.user,
      tabId: config.tabId,
      ...(env.locks === undefined ? {} : { locks: env.locks }),
      ...(env.channel === undefined ? {} : { channel: env.channel }),
    });
    this.#http = createHttp({
      xsrf: () => this.#xsrf,
      refreshXsrf: () => this.#askXsrf(),
      onAuthExpired: () => this.#authExpired(),
      onReachability: (online) => this.#reachable(online),
      ...(env.fetch ? { fetch: env.fetch } : {}),
      ...(env.base ? { base: env.base } : {}),
    });
    this.#jmap = new JmapClient({
      http: this.#http,
      ...(config.jmapSessionUrl ? { sessionUrl: config.jmapSessionUrl } : {}),
      // A given fetch (tests) must see uploads too.
      ...(env.fetch ? { xhrUploads: false } : {}),
      onSession: (session) => this.#sawSession(session),
    });
    const ctx: CoreContext = {
      cache,
      sourceCtx: { http: this.#http },
      source: (id) => this.#source(id),
      tabs: this.#tabs,
      emit: (event) => this.#emit(event),
      now: env.now ?? Date.now,
      report: (error, task) => this.#report(error, task),
    };
    this.#store = new RecordStore(ctx, {
      overlay: (key, base) => this.#outbox.overlay(key, base),
      pinned: (key) => this.#outbox.touches(key),
      touched: (keys) => this.#touched(keys),
      dropped: (keys) => this.#dropped(keys),
      sawState: (where, state) => void this.#sync.noteState(where, state).catch((error: unknown) => this.#report(error, 'sync')),
    });
    this.#outbox = new Outbox(ctx, this.#store, {
      changed: (keys, wheres) => {
        this.#touched(keys);
        this.#queries.typeTouched(wheres);
        this.#outboxDirty = true;
        this.#queueFlush();
      },
      saved: (where) => {
        this.#queries.typeChanged(where);
        this.#tabs.post({ type: 'synced', where });
      },
      done: (id, result) => this.#settle({ type: 'change-done', id, outcome: result }),
      failed: (id, error) => this.#settle({ type: 'change-failed', id, error }),
      authExpired: () => this.#authExpired(),
      offline: () => this.#setStatus({ online: false }),
    });
    this.#sync = new Syncer(ctx, this.#store, {
      synced: (where) => {
        this.#queries.typeChanged(where);
        this.#tabs.post({ type: 'synced', where });
      },
      reset: (where) => {
        this.#reset(where);
        this.#tabs.post({ type: 'reset', where });
      },
    });
    this.#queries = new Queries(ctx, this.#store, this.#outbox, {
      sawState: (where, state) => void this.#sync.noteState(where, state).catch((error: unknown) => this.#report(error, 'sync')),
      dirty: (sub) => {
        this.#dirtyViews.add(sub);
        this.#queueFlush();
      },
    });
    this.#relay = relayTransport((frame) => this.#emit({ type: 'live-send', frame }));
    this.#live = createLiveHub(this.#relay.transport);
  }

  async #begin(): Promise<void> {
    const session = await this.#cache.getMeta<JmapSession>(SESSION_META).catch(() => undefined);
    if (session) {
      this.#jmap.useSession(session);
      this.#emit({ type: 'session', session });
    }
    this.#accounts = (await this.#cache.getMeta<[string, string][]>(ACCOUNTS_META).catch(() => undefined)) ?? [];
    await this.#outbox.load();
    this.#outbox.setOnline(this.#config.online);
    this.#live.onState((frame) => void this.#liveState(frame));
    this.#live.onPresence((frame) => this.#emit({ type: 'presence', frame }));
    this.#live.onNotify((frame) => this.#emit({ type: 'notify', frame }));
    this.#live.onOpen(() => {
      this.#setStatus({ live: true });
      void this.#catchUp();
    });
    this.#tabs.onMessage((message) => void this.#tabMessage(message));
    this.#tabs.onLeader(() => void this.#lead());
    void this.#updateTopics();
    this.#setStatus({ ready: true });
    void this.#outbox.flush();
  }

  get status(): { readonly status: EngineStatus; readonly rev: number } {
    return { status: this.#status, rev: this.#statusRev };
  }

  // ---- page calls ------------------------------------------------------------

  openQuery(sub: number, spec: QuerySpec): void {
    void this.#noteAccount(spec);
    this.#queries.open(sub, spec);
  }

  showRange(sub: number, start: number, end: number): void {
    this.#queries.showRange(sub, start, end);
  }

  refresh(sub: number): void {
    this.#queries.refresh(sub);
  }

  watch(sub: number, where: Where, ids: readonly string[], properties?: readonly string[]): void {
    void this.#noteAccount(where);
    const keys = ids.map((id) => recordKey(where, id));
    this.#watches.set(sub, keys);
    this.#store.interest(keys, 1);
    this.#emit({ type: 'watch', sub, status: 'loading', error: null });
    this.#store.ensure(where, ids, properties).then(
      () => this.#emit({ type: 'watch', sub, status: 'ready', error: null }),
      (error: unknown) => this.#emit({ type: 'watch', sub, status: 'error', error: EngineError.from(error).toInfo() }),
    );
  }

  close(sub: number): void {
    const keys = this.#watches.get(sub);
    if (keys) {
      this.#watches.delete(sub);
      this.#store.interest(keys, -1);
      return;
    }
    this.#queries.close(sub);
  }

  change(id: string, spec: ChangeSpec): Promise<Outcome<void>> {
    return outcome(() => this.#outbox.add(id, spec));
  }

  undo(id: string): Promise<Outcome<void>> {
    return outcome(() => this.#outbox.undo(id));
  }

  retry(id: string): Promise<Outcome<void>> {
    return outcome(() => this.#outbox.retry(id));
  }

  discard(id: string): Promise<Outcome<void>> {
    return outcome(() => this.#outbox.discard(id));
  }

  keepMine(id: string): Promise<Outcome<void>> {
    return outcome(() => this.#outbox.keepMine(id));
  }

  jmap(calls: readonly (readonly [string, Readonly<Record<string, unknown>>])[]): Promise<Outcome<readonly Readonly<Record<string, unknown>>[]>> {
    return outcome(async () => {
      const batch = this.#jmap.batch();
      const made: JmapCall[] = [];
      for (const [method, args] of calls) made.push(batch.call(method, withReferences(args, made)));
      return Promise.all(made);
    });
  }

  jmapSession(): Promise<Outcome<JmapSession>> {
    return outcome(() => this.#jmap.session());
  }

  upload(op: string, accountId: string, blob: Blob) {
    return this.#transfer(op, (signal) =>
      this.#jmap.upload(accountId, blob, { signal, onProgress: (loaded, total) => this.#emit({ type: 'progress', op, loaded, total }) }),
    );
  }

  download(op: string, accountId: string, blobId: string, name: string, type: string) {
    return this.#transfer(op, (signal) =>
      this.#jmap.download(accountId, blobId, { name, type, signal, onProgress: (loaded, total) => this.#emit({ type: 'progress', op, loaded, total }) }),
    );
  }

  cancelTransfer(op: string): void {
    this.#transfers.get(op)?.abort();
  }

  setXsrf(token: string): void {
    this.#xsrf = token;
    const waiters = this.#xsrfWaiters;
    this.#xsrfWaiters = [];
    for (const resolve of waiters) resolve(token);
  }

  setOnline(online: boolean): void {
    this.#setStatus({ online });
    this.#outbox.setOnline(online);
    if (online) void this.#catchUp();
  }

  liveFrame(frame: LiveFrame): void {
    this.#relay.frame(frame);
  }

  liveOpen(): void {
    this.#relay.opened();
  }

  liveClosed(): void {
    this.#relay.closed();
    this.#setStatus({ live: false });
  }

  presenceTopics(topics: readonly string[]): void {
    this.#live.want('presence', topics);
  }

  sendPresence(frame: Parameters<LiveHub['sendPresence']>[0]): void {
    this.#live.sendPresence(frame);
  }

  resume(): void {
    this.#setStatus({ auth: 'ok' });
    this.#outbox.resume();
    void this.#catchUp();
  }

  wipe(): Promise<Outcome<void>> {
    return outcome(async () => {
      this.#tabs.post({ type: 'wiped' });
      this.stop();
      await deleteCacheDatabase(this.#config.user).catch(() => undefined);
    });
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    if (this.#poll !== undefined) clearInterval(this.#poll);
    for (const controller of this.#transfers.values()) controller.abort();
    this.#outbox.stop();
    this.#queries.closeAll();
    this.#live.close();
    this.#tabs.close();
    this.#store.clear();
    this.#cache.close();
  }

  // ---- inside --------------------------------------------------------------

  #source(id: string): Promise<SourceDef> {
    let found = this.#sources.get(id);
    if (!found) {
      found = this.#loadSource(id);
      this.#sources.set(id, found);
      found.catch(() => this.#sources.delete(id));
    }
    return found;
  }

  async #loadSource(id: string): Promise<SourceDef> {
    const given = this.#env.sources?.find((source) => source.id === id);
    if (given) return given;
    if (id === 'jmap') return createJmapSource(this.#jmap);
    const loaded = await this.#env.loadSource?.(id);
    if (!loaded) throw new EngineError({ code: 'not_found', message: `No data source "${id}".` });
    return loaded;
  }

  #touched(keys: readonly string[]): void {
    if (!keys.length) return;
    for (const key of keys) this.#dirtyKeys.add(key);
    this.#queries.touched(keys);
    this.#queueFlush();
  }

  #dropped(keys: readonly string[]): void {
    for (const key of keys) this.#droppedKeys.add(key);
    this.#queueFlush();
  }

  #queueFlush(): void {
    if (this.#flushQueued) return;
    this.#flushQueued = true;
    queueMicrotask(() => this.#flush());
  }

  /** Post now what a flush would post next (before an answer, so the answer comes after it). */
  flushNow(): void {
    if (this.#flushQueued) this.#flush();
  }

  #settle(event: CoreEvent): void {
    this.#settled.push(event);
    this.#queueFlush();
  }

  /**
   * Records first, then views (a view never shows records the page hasn't got),
   * then records nothing shows any more, the outbox, and last how changes ended
   * (so a page awaiting one sees its result).
   *
   * The page lets go of a record only when told here, so it never drops one this
   * core still counts as shown: a record shown again later is sent again.
   */
  #flush(): void {
    this.#flushQueued = false;
    if (this.#stopped) return;
    const records: (readonly [string, DataRecord | null])[] = [];
    for (const key of this.#dirtyKeys) {
      if ((this.#store.peek(key)?.interest ?? 0) === 0) continue;
      const value = this.#store.visible(key);
      if (value !== undefined) records.push([key, value as DataRecord | null]);
    }
    this.#dirtyKeys = new Set();
    if (records.length) this.#emit({ type: 'records', records });
    for (const sub of this.#dirtyViews) {
      const view = this.#queries.view(sub);
      if (view) this.#emit({ type: 'view', sub, view });
    }
    this.#dirtyViews = new Set();
    // Shown again since (in this same tick)? Then it was sent above instead.
    const dropped = [...this.#droppedKeys].filter((key) => (this.#store.peek(key)?.interest ?? 0) === 0);
    this.#droppedKeys = new Set();
    if (dropped.length) this.#emit({ type: 'dropped', keys: dropped });
    if (this.#outboxDirty) {
      this.#outboxDirty = false;
      this.#emit({ type: 'outbox', items: this.#outbox.items() });
      this.#setStatus(this.#outbox.counts());
    }
    for (const event of this.#settled.splice(0)) this.#emit(event);
  }

  #setStatus(patch: Partial<EngineStatus>): void {
    const next = { ...this.#status, ...patch };
    const changed = (Object.keys(patch) as (keyof EngineStatus)[]).some((key) => next[key] !== this.#status[key]);
    if (!changed) return;
    this.#status = next;
    this.#statusRev += 1;
    this.#emit({ type: 'status', status: next, rev: this.#statusRev });
  }

  #report(error: unknown, task: string): void {
    const failure = EngineError.from(error);
    if (failure.code === 'offline' || failure.code === 'aborted' || failure.code === 'auth_expired') return;
    // Background work has nobody to tell; the console helps when debugging.
    console.warn(`aird engine: ${task}:`, failure.code, failure.message);
  }

  #askXsrf(): Promise<string> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(this.#xsrf), XSRF_WAIT_MS);
      this.#xsrfWaiters.push((token) => {
        clearTimeout(timer);
        resolve(token);
      });
      this.#emit({ type: 'xsrf-needed' });
    });
  }

  #authExpired(): void {
    this.#outbox.pause();
    this.#setStatus({ auth: 'expired' });
  }

  #reachable(online: boolean): void {
    if (online === this.#status.online) return;
    this.#setStatus({ online });
    this.#outbox.setOnline(online);
    if (online) void this.#catchUp();
  }

  #sawSession(session: JmapSession): void {
    this.#emit({ type: 'session', session });
    void this.#cache.putMeta(SESSION_META, session).catch((error: unknown) => this.#report(error, 'cache'));
  }

  async #noteAccount(where: Pick<Where, 'source' | 'account'>): Promise<void> {
    if (this.#accounts.some(([source, account]) => source === where.source && account === where.account)) return;
    this.#accounts = [...this.#accounts, [where.source, where.account]];
    await this.#cache.putMeta(ACCOUNTS_META, this.#accounts).catch((error: unknown) => this.#report(error, 'cache'));
    await this.#updateTopics();
  }

  async #updateTopics(): Promise<void> {
    const topics: string[] = [];
    for (const [sourceId, account] of this.#accounts) {
      const source = await this.#source(sourceId).catch(() => null);
      topics.push(...(source?.topics?.(account) ?? []));
    }
    this.#live.want('sync', topics);
  }

  async #lead(): Promise<void> {
    this.#setStatus({ leader: true });
    await this.#updateTopics();
    await this.#outbox.adopt();
    this.#watchTabs();
    void this.#cache.prune(CACHE_RECORDS).catch((error: unknown) => this.#report(error, 'cache'));
    const every = this.#env.pollMs ?? 300_000;
    if (every > 0) {
      this.#poll = setInterval(() => {
        if (!this.#status.live) void this.#catchUp();
      }, every);
    }
    void this.#catchUp();
  }

  /** The leader sends what closed tabs left: wait on each other tab with queued changes. */
  #watchTabs(): void {
    if (!this.#tabs.isLeader || this.#stopped) return;
    for (const owner of this.#outbox.foreignOwners()) {
      if (this.#watchedTabs.has(owner)) continue;
      this.#watchedTabs.add(owner);
      this.#tabs
        .whenClosed(owner)
        .then(() => {
          this.#watchedTabs.delete(owner);
          return this.#stopped ? undefined : this.#outbox.adopt();
        })
        .catch(() => undefined);
    }
  }

  /** Brings every cached type up to date (after a reconnect, coming online, …); other tabs after the leader. */
  async #catchUp(): Promise<void> {
    if (this.#stopped) return;
    if (!this.#tabs.isLeader) await new Promise((resolve) => setTimeout(resolve, FOLLOWER_WAIT_MS));
    if (this.#stopped) return;
    const keys = await this.#cache.metaKeys(STATE_PREFIX).catch(() => [] as string[]);
    await Promise.all(
      keys.map((key) => {
        const [source, account, type] = JSON.parse(key.slice(STATE_PREFIX.length)) as [string, string, string];
        return this.#sync.sync({ source, account, type }).catch((error: unknown) => this.#report(error, 'sync'));
      }),
    );
  }

  async #liveState(frame: LiveState): Promise<void> {
    if (!this.#tabs.isLeader) await new Promise((resolve) => setTimeout(resolve, FOLLOWER_WAIT_MS));
    if (this.#stopped) return;
    const sourceIds = [...new Set(this.#accounts.map(([source]) => source))];
    for (const id of sourceIds) {
      const source = await this.#source(id).catch(() => null);
      const parsed = source?.fromLive?.(frame);
      if (!parsed) continue;
      for (const [type, state] of Object.entries(parsed.changed)) {
        void this.#sync.announce({ source: id, account: parsed.account, type }, state).catch((error: unknown) => this.#report(error, 'sync'));
      }
    }
  }

  /** A type's cache was dropped: reload what pages show. */
  #reset(where: Where): void {
    const shown = this.#store.forget(where);
    this.#queries.typeReset(where);
    if (shown.length) {
      void this.#store.ensure(where, shown.map((slot) => slot.id)).catch((error: unknown) => this.#report(error, 'reset'));
    }
  }

  async #tabMessage(message: TabMessage): Promise<void> {
    switch (message.type) {
      case 'outbox':
        await this.#outbox.load();
        if (this.#tabs.isLeader) {
          await this.#outbox.adopt();
          this.#watchTabs();
        }
        return;
      case 'records':
        await this.#store.reread(message.keys);
        return;
      case 'synced':
        this.#queries.typeChanged(whereOf(message.where));
        return;
      case 'reset':
        this.#reset(whereOf(message.where));
        return;
      case 'wiped':
        this.stop();
        return;
      default:
        return;
    }
  }

  #transfer<T>(op: string, work: (signal: AbortSignal) => Promise<T>): Promise<Outcome<T>> {
    const controller = new AbortController();
    this.#transfers.set(op, controller);
    return outcome(() => work(controller.signal)).finally(() => this.#transfers.delete(op));
  }
}
