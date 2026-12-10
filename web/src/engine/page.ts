// The engine as the page sees it: signals to render from, and calls that start
// work in the core (in the engine worker, or on this page when there is none).
//
//   const engine = startEngine({ user, workerUrl, transport });
//   const inbox = engine.query({ source: 'jmap', account, type: 'Email', filter, sort, properties });
//   inbox.view.value.ids                      // ids in order; rows read engine.record(where, id)
//   inbox.show(0, 80); inbox.close();
//   const change = engine.change({ source: 'jmap', account, type: 'Email', update: { [id]: { 'keywords/$seen': true } } });
//   await change.undo();
//
// Components use the hooks in engine/hooks.ts instead of opening and closing by hand.
import { batch, signal } from '@preact/signals';
import type { ReadonlySignal, Signal } from '@preact/signals';
import { expose, transfer, wrap } from 'comlink';
import type { Remote } from 'comlink';
import type { LivePresence, LivePresenceSend, Notify } from '@contracts/wire.generated';
import { EngineError } from './errors';
import type { CoreEnv } from './host';
import { createHttp } from './http';
import { readXsrfCookie } from './xsrf';
import type { Http } from './http';
import type { JmapSession, UploadResult } from './jmap/types';
import { recordKey } from './keys';
import type { CoreApi, CoreEvent, Outcome } from './protocol';
import type {
  ChangeOutcome,
  ChangeSpec,
  DataRecord,
  EngineErrorInfo,
  EngineStatus,
  LiveTransport,
  OutboxItem,
  QuerySpec,
  QueryView,
  Where,
} from './types';

export interface StartOptions {
  readonly user: string;
  /** The engine worker's script; absent or null runs the engine on this page. */
  readonly workerUrl?: string | null;
  /** The live socket (the page's /ws/chat). */
  readonly transport?: LiveTransport | null;
  readonly jmapSessionUrl?: string;
  /** Keep nothing on disk. */
  readonly memoryOnly?: boolean;
  /** On-page engine only: parts that can't cross to a worker (tests). */
  readonly env?: CoreEnv;
  /** Page requests (default: fetch). */
  readonly fetch?: typeof fetch;
}

export interface LiveQuery {
  readonly view: ReadonlySignal<QueryView>;
  /** The page shows rows start..end (end exclusive): load them. */
  show(start: number, end: number): void;
  /** Ask the server again (pull to refresh). */
  refresh(): void;
  close(): void;
}

export interface WatchState {
  readonly status: 'loading' | 'ready' | 'error';
  readonly error: EngineErrorInfo | null;
}

export interface LiveWatch {
  readonly state: ReadonlySignal<WatchState>;
  close(): void;
}

export interface ChangeHandle {
  readonly id: string;
  /** Settles once the change is stored (it shows at once and survives a reload). */
  readonly queued: Promise<void>;
  /** Settles when the server took it (created ids by creation id), or fails for good. */
  readonly done: Promise<ChangeOutcome>;
  /** Cancel it if not sent yet; otherwise send the reverse. */
  undo(): Promise<void>;
}

export interface TransferOptions {
  readonly onProgress?: (loaded: number, total: number | null) => void;
  readonly signal?: AbortSignal;
}

export const LOADING_VIEW: QueryView = { ids: [], total: null, status: 'loading', stale: false, error: null, pending: [] };

const STARTING: EngineStatus = {
  ready: false,
  online: true,
  auth: 'ok',
  leader: false,
  storage: 'idb',
  live: false,
  pending: 0,
  failed: 0,
  conflicts: 0,
};

/** Frames the engine cares about; chat's own frames stay with chat. */
const LIVE_TYPES = new Set(['live_state', 'live_presence', 'notify']);

function randomId(): string {
  // randomUUID needs a secure context; getRandomValues doesn't.
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

type Listener<T> = (value: T) => void;

const stoppedError = () => new EngineError({ code: 'aborted', message: 'The engine has stopped.' });

function listen<T>(listeners: Set<Listener<T>>, listener: Listener<T>): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export class Engine {
  /** Engine status: online, signed in, leader tab, queued changes. */
  readonly status: ReadonlySignal<EngineStatus>;
  /** The JMAP session (accounts, capabilities), once known. */
  readonly session: ReadonlySignal<JmapSession | null>;
  /** Waiting, failed and conflicting changes. */
  readonly outbox: ReadonlySignal<readonly OutboxItem[]>;
  /** Aird's own JSON APIs, for one-off calls (same errors as the engine's). */
  readonly http: Http;

  readonly #status = signal<EngineStatus>(STARTING);
  readonly #session = signal<JmapSession | null>(null);
  readonly #outbox = signal<readonly OutboxItem[]>([]);
  readonly #records = new Map<string, Signal<DataRecord | null | undefined>>();
  readonly #views = new Map<number, Signal<QueryView>>();
  readonly #watches = new Map<number, Signal<WatchState>>();
  /** Record keys each open query or watch shows (to let go of the rest). */
  readonly #subKeys = new Map<number, ReadonlySet<string>>();
  readonly #queryWhere = new Map<number, Where>();
  readonly #changes = new Map<string, { resolve: (outcome: ChangeOutcome) => void; reject: (error: EngineError) => void }>();
  readonly #progress = new Map<string, NonNullable<TransferOptions['onProgress']>>();
  readonly #failures = new Set<Listener<{ id: string; error: EngineError }>>();
  readonly #presence = new Set<Listener<LivePresence>>();
  readonly #notify = new Set<Listener<Notify>>();
  #remote: Remote<CoreApi> | null = null;
  /** The engine on this page (no worker). Stopped directly: its port closes with ours. */
  #local: CoreApi | null = null;
  #ready: Promise<void> = Promise.resolve();
  readonly #transport: LiveTransport | null;
  readonly #cleanup: (() => void)[] = [];
  #nextSub = 0;
  #xsrf = '';
  #worker: Worker | null = null;
  #stopped = false;
  #statusRev = -1;
  /** The port events come on, and how many have come (see Outcome.events). */
  #eventsPort: MessagePort | null = null;
  #received = 0;
  /** Calls answered before the events posted ahead of their answer arrived. */
  #behind: { readonly upTo: number; readonly resume: () => void }[] = [];

  /** A new engine; startEngine() keeps the page's one. */
  static create(options: StartOptions): Engine {
    const engine = new Engine(options);
    engine.#begin(options);
    return engine;
  }

  private constructor(options: StartOptions) {
    this.status = this.#status;
    this.session = this.#session;
    this.outbox = this.#outbox;
    this.#transport = options.transport ?? null;
    this.#xsrf = readXsrfCookie();
    this.http = createHttp({ xsrf: () => readXsrfCookie(), ...(options.fetch ? { fetch: options.fetch } : {}) });
  }

  #begin(options: StartOptions): void {
    this.#ready = this.#start(options);
    this.#ready.catch(() => undefined);
    this.#listen(options);
  }

  async #start(options: StartOptions): Promise<void> {
    if (options.workerUrl && typeof Worker !== 'undefined' && (await this.#startWorker(options.workerUrl, options))) return;
    // No worker (or it couldn't load): run the engine here. Loaded only then, so pages don't carry it.
    const { createHost } = await import('./host');
    if (this.#stopped) throw stoppedError();
    const host = createHost(options.env);
    this.#local = host;
    const channel = new MessageChannel();
    expose(host, channel.port1);
    this.#cleanup.push(() => {
      channel.port1.close();
      channel.port2.close();
    });
    await this.#init(wrap<CoreApi>(channel.port2), options);
  }

  /** Start the engine in its worker; false when the worker can't load. */
  async #startWorker(url: string, options: StartOptions): Promise<boolean> {
    let worker: Worker;
    try {
      worker = new Worker(url, { type: 'module', name: 'aird-engine' });
    } catch {
      return false;
    }
    this.#worker = worker;
    const failed = new Promise<false>((resolve) => worker.addEventListener('error', () => resolve(false), { once: true }));
    const started = await Promise.race([this.#init(wrap<CoreApi>(worker), options).then(() => true), failed]);
    if (!started) {
      worker.terminate();
      this.#worker = null;
    }
    return started;
  }

  async #init(remote: Remote<CoreApi>, options: StartOptions): Promise<void> {
    const events = new MessageChannel();
    this.#eventsPort?.close();
    this.#eventsPort = events.port1;
    this.#received = 0;
    events.port1.onmessage = (event: MessageEvent<CoreEvent>) => {
      if (this.#eventsPort !== events.port1) return;
      // Counted even if handling it throws, so no call waits for it forever.
      this.#received += 1;
      try {
        this.#onEvent(event.data);
      } finally {
        this.#catchUp();
      }
    };
    this.#cleanup.push(() => events.port1.close());
    const config = {
      user: options.user,
      tabId: randomId(),
      xsrf: this.#xsrf,
      online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
      ...(options.jmapSessionUrl ? { jmapSessionUrl: options.jmapSessionUrl } : {}),
      ...(options.memoryOnly ? { memoryOnly: true } : {}),
    };
    const result = await remote.init(config, transfer(events.port2, [events.port2]));
    if (!result.ok) throw EngineError.fromInfo(result.error);
    this.#takeStatus(result.value.status, result.value.rev);
    if (this.#stopped) {
      void remote.stop();
      throw stoppedError();
    }
    this.#remote = remote;
  }

  /** Settles when the engine has started (rejects if it couldn't). */
  get ready(): Promise<void> {
    return this.#ready;
  }

  // ---- reading -------------------------------------------------------------

  query(spec: QuerySpec): LiveQuery {
    const sub = this.#sub();
    const view = signal<QueryView>(LOADING_VIEW);
    this.#views.set(sub, view);
    this.#queryWhere.set(sub, { source: spec.source, account: spec.account, type: spec.type });
    this.#fire((remote) => remote.openQuery(sub, spec));
    return {
      view,
      show: (start, end) => this.#fire((remote) => remote.showRange(sub, start, end)),
      refresh: () => this.#fire((remote) => remote.refresh(sub)),
      close: () => this.#close(sub),
    };
  }

  /** Keep records loaded and current; read them with record(). */
  watch(where: Where, ids: readonly string[], properties?: readonly string[]): LiveWatch {
    const sub = this.#sub();
    const state = signal<WatchState>({ status: 'loading', error: null });
    this.#watches.set(sub, state);
    this.#subKeys.set(sub, new Set(ids.map((id) => recordKey(where, id))));
    this.#fire((remote) => remote.watch(sub, where, ids, properties));
    return { state, close: () => this.#close(sub) };
  }

  /** A record as pages see it: undefined while unknown, null once gone. Rows of a query read this. */
  record<T extends DataRecord = DataRecord>(where: Where, id: string): ReadonlySignal<T | null | undefined> {
    return this.#mirror(recordKey(where, id)) as unknown as ReadonlySignal<T | null | undefined>;
  }

  // ---- changing ------------------------------------------------------------

  change(spec: ChangeSpec): ChangeHandle {
    const id = randomId();
    let resolve!: (outcome: ChangeOutcome) => void;
    let reject!: (error: EngineError) => void;
    const done = new Promise<ChangeOutcome>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    done.catch(() => undefined);
    this.#changes.set(id, { resolve, reject });
    const queued = this.#call((remote) => remote.change(id, spec)).catch((error: unknown) => {
      const failure = EngineError.from(error);
      this.#changes.delete(id);
      reject(failure);
      throw failure;
    });
    queued.catch(() => undefined);
    return { id, queued, done, undo: () => this.undo(id) };
  }

  undo(id: string): Promise<void> {
    return this.#call((remote) => remote.undo(id));
  }

  retry(id: string): Promise<void> {
    return this.#call((remote) => remote.retry(id));
  }

  discard(id: string): Promise<void> {
    return this.#call((remote) => remote.discard(id));
  }

  /** A conflict: send my change anyway. */
  keepMine(id: string): Promise<void> {
    return this.#call((remote) => remote.keepMine(id));
  }

  /**
   * Raw JMAP calls in one request, for what isn't a record (search snippets,
   * parsing, a picker's search). '#name': { resultOf: <index>, path } uses the
   * result of an earlier call in the list:
   *
   *   const [, cards] = await engine.jmap([
   *     ['ContactCard/query', { accountId, filter: { text }, limit: 8 }],
   *     ['ContactCard/get', { accountId, '#ids': { resultOf: 0, path: '/ids' }, properties: ['name', 'emails'] }],
   *   ]);
   */
  jmap(calls: readonly (readonly [method: string, args: Readonly<Record<string, unknown>>])[]): Promise<readonly Readonly<Record<string, unknown>>[]> {
    return this.#call((remote) => remote.jmap(calls));
  }

  jmapSession(): Promise<JmapSession> {
    return this.#call((remote) => remote.jmapSession());
  }

  upload(accountId: string, blob: Blob, options: TransferOptions = {}): Promise<UploadResult> {
    return this.#transfer(options, (remote, op) => remote.upload(op, accountId, blob));
  }

  download(accountId: string, blobId: string, name: string, type: string, options: TransferOptions = {}): Promise<Blob> {
    return this.#transfer(options, (remote, op) => remote.download(op, accountId, blobId, name, type));
  }

  // ---- events --------------------------------------------------------------

  /** A queued change failed for good (the shell shows it with Retry). */
  onChangeFailed(listener: Listener<{ id: string; error: EngineError }>): () => void {
    return listen(this.#failures, listener);
  }

  onPresence(listener: Listener<LivePresence>): () => void {
    return listen(this.#presence, listener);
  }

  onNotify(listener: Listener<Notify>): () => void {
    return listen(this.#notify, listener);
  }

  presenceTopics(topics: readonly string[]): void {
    this.#fire((remote) => remote.presenceTopics(topics));
  }

  sendPresence(frame: LivePresenceSend): void {
    this.#fire((remote) => remote.sendPresence(frame));
  }

  /** Signed in again: send what waited. */
  resume(): void {
    this.#fire((remote) => remote.resume());
  }

  /** Delete this person's cache and queued changes (sign-out, app lock). */
  async wipe(): Promise<void> {
    await this.#call((remote) => remote.wipe());
    this.stop();
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#local?.stop();
    this.#local = null;
    for (const clean of this.#cleanup.splice(0)) clean();
    this.#eventsPort = null;
    // Calls still waiting for their events never settle, like calls in flight
    // when the ports close: whoever made them is done with this engine.
    this.#behind = [];
    // Ending the worker ends its engine (and frees its locks).
    this.#worker?.terminate();
    this.#worker = null;
    this.#remote = null;
  }

  // ---- inside --------------------------------------------------------------

  #listen(options: StartOptions): void {
    const transport = this.#transport;
    if (transport) {
      this.#cleanup.push(
        transport.onFrame((frame) => {
          if (LIVE_TYPES.has(frame.type)) this.#fire((remote) => remote.liveFrame(frame));
        }),
        transport.onOpen(() => this.#fire((remote) => remote.liveOpen())),
      );
      const offClose = transport.onClose?.(() => this.#fire((remote) => remote.liveClosed()));
      if (offClose) this.#cleanup.push(offClose);
      if (transport.isOpen()) this.#fire((remote) => remote.liveOpen());
    }
    if (typeof window !== 'undefined') {
      const online = () => this.#fire((remote) => remote.setOnline(navigator.onLine !== false));
      window.addEventListener('online', online);
      window.addEventListener('offline', online);
      this.#cleanup.push(() => {
        window.removeEventListener('online', online);
        window.removeEventListener('offline', online);
      });
    }
    // Ask the browser not to evict the cache under storage pressure (queued changes live there).
    if (!options.memoryOnly) void globalThis.navigator?.storage?.persist?.().catch(() => false);
  }

  #sub(): number {
    this.#nextSub += 1;
    return this.#nextSub;
  }

  #fire(work: (remote: Remote<CoreApi>) => Promise<unknown>): void {
    void this.#ready.then(() => (this.#remote ? work(this.#remote) : undefined)).catch(() => undefined);
  }

  async #call<T>(work: (remote: Remote<CoreApi>) => Promise<Outcome<T>>): Promise<T> {
    await this.#ready;
    if (!this.#remote) throw stoppedError();
    const result = await work(this.#remote);
    if (!result.ok) throw EngineError.fromInfo(result.error);
    const upTo = result.events ?? 0;
    if (upTo > this.#received && !this.#stopped) await new Promise<void>((resume) => this.#behind.push({ upTo, resume }));
    return result.value;
  }

  /** Settle the calls whose events have all arrived. */
  #catchUp(): void {
    if (!this.#behind.length) return;
    const ready = this.#behind.filter((call) => call.upTo <= this.#received);
    this.#behind = this.#behind.filter((call) => call.upTo > this.#received);
    for (const call of ready) call.resume();
  }

  async #transfer<T>(options: TransferOptions, work: (remote: Remote<CoreApi>, op: string) => Promise<Outcome<T>>): Promise<T> {
    const op = randomId();
    if (options.onProgress) this.#progress.set(op, options.onProgress);
    const abort = () => this.#fire((remote) => remote.cancelTransfer(op));
    options.signal?.addEventListener('abort', abort, { once: true });
    try {
      return await this.#call((remote) => work(remote, op));
    } finally {
      this.#progress.delete(op);
      options.signal?.removeEventListener('abort', abort);
    }
  }

  #mirror(key: string): Signal<DataRecord | null | undefined> {
    let value = this.#records.get(key);
    if (!value) {
      value = signal<DataRecord | null | undefined>(undefined);
      this.#records.set(key, value);
    }
    return value;
  }

  #close(sub: number): void {
    this.#views.delete(sub);
    this.#watches.delete(sub);
    this.#queryWhere.delete(sub);
    this.#subKeys.delete(sub);
    this.#fire((remote) => remote.close(sub));
  }

  #onView(sub: number, view: QueryView): void {
    const target = this.#views.get(sub);
    const where = this.#queryWhere.get(sub);
    if (!target || !where) return;
    const keys = new Set<string>();
    for (const id of view.ids) if (id) keys.add(recordKey(where, id));
    this.#subKeys.set(sub, keys);
    target.value = view;
  }

  /**
   * Let go of record mirrors the core no longer counts as shown (it sends them
   * again if anything shows them later). Not on close: a query opened in the
   * same render may list them, and the core, counting it already, wouldn't
   * send them again.
   */
  #dropped(keys: readonly string[]): void {
    for (const key of keys) {
      // A watch opened since, that the core hasn't heard of yet.
      if (![...this.#subKeys.values()].some((shown) => shown.has(key))) this.#records.delete(key);
    }
  }

  #onEvent(event: CoreEvent): void {
    switch (event.type) {
      case 'status':
        this.#takeStatus(event.status, event.rev);
        return;
      case 'records':
        batch(() => {
          for (const [key, value] of event.records) this.#mirror(key).value = value;
        });
        return;
      case 'view':
        this.#onView(event.sub, event.view);
        return;
      case 'dropped':
        this.#dropped(event.keys);
        return;
      case 'watch': {
        const state = this.#watches.get(event.sub);
        if (state) state.value = { status: event.status, error: event.error };
        return;
      }
      case 'outbox':
        this.#outbox.value = event.items;
        return;
      case 'change-done':
        this.#changes.get(event.id)?.resolve(event.outcome);
        this.#changes.delete(event.id);
        return;
      case 'change-failed':
        this.#changeFailed(event.id, EngineError.fromInfo(event.error));
        return;
      case 'session':
        this.#session.value = event.session;
        return;
      default:
        this.#onOther(event);
    }
  }

  #onOther(event: CoreEvent): void {
    switch (event.type) {
      case 'progress':
        this.#progress.get(event.op)?.(event.loaded, event.total);
        return;
      case 'live-send':
        this.#transport?.send(event.frame);
        return;
      case 'presence':
        for (const listener of this.#presence) listener(event.frame);
        return;
      case 'notify':
        for (const listener of this.#notify) listener(event.frame);
        return;
      case 'xsrf-needed':
        void this.#refreshXsrf();
        return;
      default:
        return;
    }
  }

  /** Status comes with init's reply and as events, on two ports: keep the newest. */
  #takeStatus(status: EngineStatus, rev: number): void {
    if (rev < this.#statusRev) return;
    this.#statusRev = rev;
    this.#status.value = status;
  }

  #changeFailed(id: string, error: EngineError): void {
    this.#changes.get(id)?.reject(error);
    this.#changes.delete(id);
    // Undone or discarded: settled, but nothing failed.
    if (error.code === 'aborted') return;
    for (const listener of this.#failures) listener({ id, error });
  }

  /** The token was refused: the cookie may have changed; if not, any page load sets a fresh one. */
  async #refreshXsrf(): Promise<void> {
    let token = readXsrfCookie();
    if (token === this.#xsrf) {
      await this.http.get('/api/me').catch(() => undefined);
      token = readXsrfCookie();
    }
    this.#xsrf = token;
    this.#fire((remote) => remote.setXsrf(token));
  }
}

let current: Engine | null = null;

/** Start the engine for this page (the shell does this once). */
export function startEngine(options: StartOptions): Engine {
  current?.stop();
  current = Engine.create(options);
  return current;
}

/** The running engine. */
export function getEngine(): Engine {
  if (!current) throw new EngineError({ code: 'unavailable', message: 'The engine has not started.' });
  return current;
}

/** Stop the running engine (tests, sign-out). */
export function stopEngine(): void {
  current?.stop();
  current = null;
}
