// Changes waiting to be sent. Every change shows at once (it overlays the
// records it touches), is stored so it survives going offline or closing the
// tab, and is sent in order per account. Each records what it replaced, so it
// can be undone, and so a change made offline can tell when someone else
// changed the same thing meanwhile (a conflict the person resolves).
//
// The outbox is shared by every tab through the cache; each tab sends its own
// entries, and the leader takes over the entries of tabs that closed.
import { EngineError, isTransient } from '../errors';
import type { OutboxEntry } from '../cache';
import { recordKey } from '../keys';
import { applyPatch, inversePatch, patchedProperties, sameValue, valueAt } from '../patch';
import type { SetResult, SourceDef } from '../source-def';
import type { ChangeOutcome, ChangeSpec, DataRecord, EngineErrorInfo, OutboxItem, Where } from '../types';
import type { CoreContext, Rec } from './context';
import { stateKey, typeDef, whereOf } from './context';
import type { RecordStore } from './records';

export interface OutboxHooks {
  /** These records (keys) and types (pending creates) look different now. */
  changed(keys: readonly string[], wheres: readonly Where[]): void;
  /** The server took changes to this type: its lists may have changed. */
  saved(where: Where): void;
  done(id: string, outcome: ChangeOutcome): void;
  failed(id: string, error: EngineErrorInfo): void;
  /** A send found the session gone, or no network. */
  authExpired(): void;
  offline(): void;
}

/** Sends per round trip. */
const BATCH = 8;
/** Tries before a change that keeps failing is parked as failed. */
const MAX_ATTEMPTS = 8;
/** Changes confirmed in this tab that Undo can still reverse. */
const RECENT = 100;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

interface Recent {
  readonly entry: OutboxEntry;
  readonly created: Readonly<Record<string, string>>;
}

function keysOf(entry: OutboxEntry): string[] {
  return [...Object.keys(entry.update ?? {}), ...(entry.destroy ?? [])].map((id) => recordKey(entry, id));
}

/** Wait before try `attempt` (1-based): 2 s, 4 s, … up to 5 min, with jitter. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const cap = Math.min(300_000, 2000 * 2 ** Math.max(0, attempt - 1));
  return Math.round(cap / 2 + (random() * cap) / 2);
}

/** What is left of an entry after the server took part of it: only the refused parts. */
function refusedParts(entry: OutboxEntry, failures: Readonly<Record<string, unknown>>): Partial<OutboxEntry> {
  const keep = <T>(map: Readonly<Record<string, T>> | undefined) => {
    const left = Object.entries(map ?? {}).filter(([id]) => id in failures);
    return left.length ? Object.fromEntries(left) : undefined;
  };
  const destroy = entry.destroy?.filter((id) => id in failures);
  return { create: keep(entry.create), update: keep(entry.update), destroy: destroy?.length ? destroy : undefined };
}

function failuresOf(result: SetResult): Record<string, { type: string; description?: string }> {
  const failures: Record<string, { type: string; description?: string }> = {};
  for (const [id, error] of Object.entries(result.notCreated)) failures[id] = error;
  // Updating or deleting something already gone: nothing left to do.
  for (const [id, error] of Object.entries(result.notUpdated)) if (error.type !== 'notFound') failures[id] = error;
  for (const [id, error] of Object.entries(result.notDestroyed)) if (error.type !== 'notFound') failures[id] = error;
  return failures;
}

export class Outbox {
  #entries: OutboxEntry[] = [];
  #overlays = new Map<string, { readonly entry: OutboxEntry; readonly id: string }[]>();
  readonly #recent = new Map<string, Recent>();
  readonly #sending = new Map<string, Promise<void>>();
  #paused = false;
  #online = true;
  #flushing = false;
  #again = false;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly ctx: CoreContext,
    private readonly store: RecordStore,
    private readonly hooks: OutboxHooks,
  ) {}

  // ---- reading -------------------------------------------------------------

  /** `base` with the queued changes to `key` applied. */
  overlay(key: string, base: Rec | null | undefined): Rec | null | undefined {
    const list = this.#overlays.get(key);
    if (!list) return base;
    let value = base;
    for (const { entry, id } of list) {
      if (entry.destroy?.includes(id)) return null;
      const patch = entry.update?.[id];
      if (patch && value) value = applyPatch(value, patch);
    }
    return value;
  }

  touches(key: string): boolean {
    return this.#overlays.has(key);
  }

  /** Records created here that the server hasn't confirmed, oldest first. */
  pendingCreates(where: Where): DataRecord[] {
    const records: DataRecord[] = [];
    for (const entry of this.#entries) {
      if (entry.source !== where.source || entry.account !== where.account || entry.type !== where.type) continue;
      if (entry.status !== 'pending' && entry.status !== 'sending') continue;
      for (const [creationId, value] of Object.entries(entry.create ?? {})) records.push({ ...value, id: `#${creationId}` });
    }
    return records;
  }

  items(): OutboxItem[] {
    return this.#entries.map((entry) => ({
      id: entry.id,
      source: entry.source,
      account: entry.account,
      type: entry.type,
      label: entry.label,
      status: entry.status,
      createdAt: entry.createdAt,
      error: entry.error,
      conflictIds: entry.conflictIds ?? [],
    }));
  }

  counts(): { pending: number; failed: number; conflicts: number } {
    let pending = 0;
    let failed = 0;
    let conflicts = 0;
    for (const entry of this.#entries) {
      if (entry.status === 'failed') failed += 1;
      else if (entry.status === 'conflict') conflicts += 1;
      else pending += 1;
    }
    return { pending, failed, conflicts };
  }

  // ---- loading -------------------------------------------------------------

  /** Read the shared outbox again (at start, and when another tab changed it). */
  async load(): Promise<void> {
    const before = this.#entries;
    this.#entries = (await this.ctx.cache.outboxAll()).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    this.#index();
    const keys = new Set([...before.flatMap(keysOf), ...this.#entries.flatMap(keysOf)]);
    const wheres = [...before, ...this.#entries].filter((entry) => entry.create).map(whereOf);
    this.hooks.changed([...keys], wheres);
  }

  /** Tabs other than this one with changes queued. */
  foreignOwners(): string[] {
    const me = this.ctx.tabs.tabId;
    return [...new Set(this.#entries.filter((entry) => entry.owner !== me).map((entry) => entry.owner))];
  }

  /** Take over entries of tabs that closed (the leader does this). */
  async adopt(): Promise<void> {
    const open = await this.ctx.tabs.openTabs();
    // Without Web Locks no tab can tell which are open: each sends only its own.
    if (open === null) return;
    const me = this.ctx.tabs.tabId;
    const orphans = this.#entries.filter((entry) => entry.owner !== me && !open.has(entry.owner));
    for (const entry of orphans) {
      // A tab that closed mid-send may or may not have got its change through.
      const sending = entry.status === 'sending';
      await this.#update(entry.id, { owner: me, ...(sending ? { status: 'pending', checkConflicts: true } : {}) });
    }
    if (orphans.length) {
      this.ctx.tabs.post({ type: 'outbox' });
      void this.flush();
    }
  }

  // ---- changing ------------------------------------------------------------

  async add(id: string, spec: ChangeSpec, inverseOf?: string): Promise<void> {
    const source = await this.ctx.source(spec.source);
    if (!source.set) throw new EngineError({ code: 'bad_request', message: `${spec.source} data can't be changed.` });
    // What the change replaces (for undo and conflict checks): records no page shows come from the cache.
    const where = whereOf(spec);
    const unknown = Object.keys(spec.update ?? {})
      .map((recordId) => this.store.slot(where, recordId))
      .filter((slot) => slot.base === undefined);
    if (unknown.length) await this.store.fromCache(where, unknown).catch((error: unknown) => this.ctx.report(error, 'cache'));
    const before: Record<string, Record<string, unknown>> = {};
    for (const [recordId, patch] of Object.entries(spec.update ?? {})) {
      const value = this.store.visible(recordKey(spec, recordId));
      if (value) before[recordId] = inversePatch(value, patch);
    }
    const now = this.ctx.now();
    const entry: OutboxEntry = {
      id,
      owner: this.ctx.tabs.tabId,
      source: spec.source,
      account: spec.account,
      type: spec.type,
      ...(spec.create ? { create: spec.create } : {}),
      ...(spec.update ? { update: spec.update } : {}),
      ...(spec.destroy?.length ? { destroy: spec.destroy } : {}),
      ...(spec.args ? { args: spec.args } : {}),
      before,
      label: spec.label ?? null,
      createdAt: now,
      notBefore: now + Math.max(0, spec.holdMs ?? 0),
      status: 'pending',
      attempts: 0,
      error: null,
      checkConflicts: !this.#online && typeDef(source, spec.type).conflicts !== 'mine',
      ...(inverseOf ? { inverseOf } : {}),
    };
    let seq: number;
    try {
      seq = await this.ctx.cache.outboxAdd(entry);
    } catch (error) {
      throw new EngineError({ code: 'unavailable', message: `Couldn't save the change: ${EngineError.from(error).message}` });
    }
    // A reload while storing may already have read it from the cache.
    this.#entries = [...this.#entries.filter((item) => item.id !== id), { ...entry, seq }].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    this.#index();
    this.hooks.changed(keysOf(entry), entry.create ? [whereOf(entry)] : []);
    this.ctx.tabs.post({ type: 'outbox' });
    void this.flush();
  }

  /** Cancel a change not sent yet, or send its reverse. */
  async undo(id: string): Promise<void> {
    const entry = this.#entries.find((item) => item.id === id);
    if (entry?.status === 'sending') {
      await this.#sending.get(id);
      return this.undo(id);
    }
    if (entry) {
      await this.#remove(entry);
      this.hooks.failed(entry.id, { code: 'aborted', message: 'Undone.' });
      return;
    }
    const recent = this.#recent.get(id);
    if (!recent) throw new EngineError({ code: 'not_found', message: 'Too late to undo.' });
    if (recent.entry.destroy?.length) throw new EngineError({ code: 'bad_request', message: "Deleting can't be undone." });
    this.#recent.delete(id);
    const update: Record<string, Rec> = {};
    for (const [recordId, patch] of Object.entries(recent.entry.before)) update[recordId] = patch;
    const destroy = Object.values(recent.created);
    await this.add(
      `${id}:undo`,
      {
        ...whereOf(recent.entry),
        ...(Object.keys(update).length ? { update } : {}),
        ...(destroy.length ? { destroy } : {}),
        ...(recent.entry.label ? { label: recent.entry.label } : {}),
      },
      id,
    );
  }

  async retry(id: string): Promise<void> {
    const entry = this.#entries.find((item) => item.id === id);
    if (!entry || entry.status !== 'failed') return;
    await this.#update(id, { status: 'pending', attempts: 0, error: null, notBefore: this.ctx.now() });
    this.#changedEntry(entry);
    void this.flush();
  }

  async discard(id: string): Promise<void> {
    const entry = this.#entries.find((item) => item.id === id);
    if (!entry || entry.status === 'sending') return;
    await this.#remove(entry);
    this.hooks.failed(entry.id, { code: 'aborted', message: 'Discarded.' });
  }

  /** A conflict: send this change anyway. */
  async keepMine(id: string): Promise<void> {
    const entry = this.#entries.find((item) => item.id === id);
    if (!entry || entry.status !== 'conflict') return;
    await this.#update(id, { status: 'pending', checkConflicts: false, conflictIds: [], error: null, notBefore: this.ctx.now() });
    this.#changedEntry(entry);
    void this.flush();
  }

  setOnline(online: boolean): void {
    const was = this.#online;
    this.#online = online;
    if (online && !was) void this.flush();
  }

  pause(): void {
    this.#paused = true;
  }

  resume(): void {
    this.#paused = false;
    void this.flush();
  }

  stop(): void {
    this.#paused = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
  }

  // ---- sending -------------------------------------------------------------

  async flush(): Promise<void> {
    if (this.#flushing) {
      this.#again = true;
      return;
    }
    this.#flushing = true;
    try {
      do {
        this.#again = false;
        await this.#flushOnce();
      } while (this.#again);
    } catch (error) {
      this.ctx.report(error, 'outbox');
    } finally {
      this.#flushing = false;
    }
  }

  async #flushOnce(): Promise<void> {
    for (;;) {
      if (this.#paused || !this.#online) return;
      const batch = this.#ready();
      if (!batch.length) {
        this.#scheduleNext();
        return;
      }
      const first = batch[0];
      if (!first) return;
      const source = await this.ctx.source(first.source);
      const { sendable, stop } = await this.#withoutConflicts(source, batch);
      if (stop) return;
      const outcomes = await Promise.all(sendable.map((entry) => this.#send(source, entry)));
      if (outcomes.includes('stop')) return;
    }
  }

  /** The next entries to send: this tab's, due, in order; one waiting entry holds back later ones of its account. */
  #ready(): OutboxEntry[] {
    const now = this.ctx.now();
    const me = this.ctx.tabs.tabId;
    const blocked = new Set<string>();
    const batch: OutboxEntry[] = [];
    for (const entry of this.#entries) {
      if (entry.owner !== me || (entry.status !== 'pending' && entry.status !== 'sending')) continue;
      const lane = `${entry.source}\n${entry.account}`;
      if (blocked.has(lane)) continue;
      if (entry.status === 'sending' || entry.notBefore > now) {
        blocked.add(lane);
        continue;
      }
      if (batch.length && (batch.length >= BATCH || batch[0]?.source !== entry.source)) break;
      batch.push(entry);
    }
    return batch;
  }

  #scheduleNext(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    const me = this.ctx.tabs.tabId;
    const waits = this.#entries.filter((entry) => entry.owner === me && entry.status === 'pending').map((entry) => entry.notBefore);
    if (!waits.length) return;
    const delay = Math.max(0, Math.min(...waits) - this.ctx.now());
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.flush();
    }, delay);
  }

  /** Check offline changes against the server's current values; park conflicts. */
  async #withoutConflicts(source: SourceDef, batch: readonly OutboxEntry[]): Promise<{ sendable: OutboxEntry[]; stop: boolean }> {
    const sendable: OutboxEntry[] = [];
    for (const entry of batch) {
      const check = entry.checkConflicts && entry.update && typeDef(source, entry.type).conflicts !== 'mine';
      if (!check) {
        sendable.push(entry);
        continue;
      }
      try {
        const clashes = await this.#conflicts(source, entry);
        if (clashes.length) {
          await this.#update(entry.id, { status: 'conflict', conflictIds: clashes });
          this.#changedEntry(entry);
        } else {
          sendable.push(entry);
        }
      } catch (error) {
        if ((await this.#sendFailed(entry, EngineError.from(error))) === 'stop') return { sendable: [], stop: true };
      }
    }
    return { sendable, stop: false };
  }

  async #conflicts(source: SourceDef, entry: OutboxEntry): Promise<string[]> {
    const update = entry.update ?? {};
    const ids = Object.keys(update);
    const properties = [...new Set(Object.values(update).flatMap(patchedProperties))];
    const where = whereOf(entry);
    const result = await source.get(this.ctx.sourceCtx, { account: entry.account, type: entry.type, ids, properties: ['id', ...properties] });
    await this.store.putServer(where, result.list);
    const clashes = new Set(result.notFound);
    for (const record of result.list) {
      const patch = update[record.id] ?? {};
      const before = entry.before[record.id] ?? {};
      for (const path of Object.keys(patch)) {
        const now = valueAt(record, path) ?? null;
        if (!sameValue(now, before[path] ?? null) && !sameValue(now, patch[path] ?? null)) clashes.add(record.id);
      }
    }
    return [...clashes];
  }

  async #send(source: SourceDef, entry: OutboxEntry): Promise<'ok' | 'stop'> {
    let finished: () => void = () => undefined;
    this.#sending.set(entry.id, new Promise<void>((resolve) => (finished = resolve)));
    try {
      await this.#update(entry.id, { status: 'sending' });
      if (!source.set) throw new EngineError({ code: 'bad_request', message: `${entry.source} data can't be changed.` });
      const result = await source.set(this.ctx.sourceCtx, {
        account: entry.account,
        type: entry.type,
        ...(entry.create ? { create: entry.create } : {}),
        ...(entry.update ? { update: entry.update } : {}),
        ...(entry.destroy ? { destroy: entry.destroy } : {}),
        ...(entry.args ? { args: entry.args } : {}),
      });
      await this.#accepted(entry, result);
      return 'ok';
    } catch (error) {
      return this.#sendFailed(entry, EngineError.from(error));
    } finally {
      this.#sending.delete(entry.id);
      finished();
    }
  }

  /** The server answered: keep what it took, report what it refused. */
  async #accepted(entry: OutboxEntry, result: SetResult): Promise<void> {
    const where = whereOf(entry);
    for (const [id, patch] of Object.entries(entry.update ?? {})) {
      if (!(id in result.updated)) continue;
      const extra = result.updated[id] ?? {};
      await this.store.putPatched(where, id, (base) => ({ ...applyPatch(base, patch), ...extra }));
    }
    const created: Record<string, string> = {};
    const records: DataRecord[] = [];
    for (const [creationId, server] of Object.entries(result.created)) {
      const id = typeof server.id === 'string' ? server.id : creationId;
      created[creationId] = id;
      records.push({ ...(entry.create?.[creationId] ?? {}), ...server, id });
    }
    await this.store.putServer(where, records);
    const gone = [
      ...result.destroyed,
      ...Object.entries(result.notDestroyed).filter(([, error]) => error.type === 'notFound').map(([id]) => id),
      ...Object.entries(result.notUpdated).filter(([, error]) => error.type === 'notFound').map(([id]) => id),
    ];
    await this.store.gone(where, gone);
    // The cache now matches the server's new state, if nothing else changed in between.
    if (result.oldState && result.newState) {
      await this.ctx.cache.swapMeta(stateKey(where), result.oldState, result.newState).catch((error: unknown) => this.ctx.report(error, 'cache'));
    }
    if (records.length || gone.length || Object.keys(result.updated).length) this.hooks.saved(where);
    const failures = failuresOf(result);
    const first = Object.values(failures)[0];
    if (first) {
      const error: EngineErrorInfo = { code: 'jmap', jmapType: first.type, message: first.description ?? first.type, items: failures };
      // Retry sends only what was refused (what was taken must not be sent twice).
      await this.#update(entry.id, { status: 'failed', error, ...refusedParts(entry, failures) });
      this.#changedEntry(entry);
      this.hooks.failed(entry.id, error);
      return;
    }
    this.#recent.set(entry.id, { entry, created });
    if (this.#recent.size > RECENT) this.#recent.delete(this.#recent.keys().next().value ?? '');
    await this.#remove(entry);
    this.hooks.done(entry.id, { created });
  }

  async #sendFailed(entry: OutboxEntry, error: EngineError): Promise<'ok' | 'stop'> {
    const now = this.ctx.now();
    if (error.code === 'offline' || error.code === 'auth_expired') {
      await this.#update(entry.id, { status: 'pending', checkConflicts: true });
      if (error.code === 'offline') {
        this.#online = false;
        this.hooks.offline();
      } else {
        this.#paused = true;
        this.hooks.authExpired();
      }
      return 'stop';
    }
    const transient = isTransient(error.code) || error.code === 'xsrf_stale' || error.jmapType === 'serverUnavailable' || error.jmapType === 'serverFail';
    const attempts = entry.attempts + 1;
    if (transient && attempts < MAX_ATTEMPTS) {
      const wait = error.retryAfter === undefined ? backoffMs(attempts) : error.retryAfter * 1000;
      await this.#update(entry.id, { status: 'pending', attempts, notBefore: now + wait, checkConflicts: true, error: error.toInfo() });
      return 'ok';
    }
    const info = error.toInfo();
    await this.#update(entry.id, { status: 'failed', attempts, error: info });
    this.#changedEntry(entry);
    this.hooks.failed(entry.id, info);
    return 'ok';
  }

  // ---- bookkeeping ---------------------------------------------------------

  /** Change an entry (by id: other tabs may have replaced our copy) and store it. */
  async #update(id: string, patch: Partial<Mutable<OutboxEntry>>): Promise<void> {
    const index = this.#entries.findIndex((item) => item.id === id);
    const current = this.#entries[index];
    if (!current) return;
    const next: OutboxEntry = { ...current, ...patch };
    this.#entries[index] = next;
    this.#index();
    await this.ctx.cache.outboxPut(next).catch((error: unknown) => this.ctx.report(error, 'outbox'));
    this.ctx.tabs.post({ type: 'outbox' });
  }

  async #remove(entry: OutboxEntry): Promise<void> {
    this.#entries = this.#entries.filter((item) => item.id !== entry.id);
    this.#index();
    if (entry.seq !== undefined) await this.ctx.cache.outboxDelete(entry.seq).catch((error: unknown) => this.ctx.report(error, 'outbox'));
    this.#changedEntry(entry);
    this.store.release(keysOf(entry));
    this.ctx.tabs.post({ type: 'outbox' });
  }

  #changedEntry(entry: OutboxEntry): void {
    this.hooks.changed(keysOf(entry), entry.create ? [whereOf(entry)] : []);
  }

  /** Which pending entries overlay which records. Failed and conflicting ones don't. */
  #index(): void {
    const overlays = new Map<string, { entry: OutboxEntry; id: string }[]>();
    for (const entry of this.#entries) {
      if (entry.status !== 'pending' && entry.status !== 'sending') continue;
      for (const id of [...Object.keys(entry.update ?? {}), ...(entry.destroy ?? [])]) {
        const key = recordKey(entry, id);
        overlays.set(key, [...(overlays.get(key) ?? []), { entry, id }]);
      }
    }
    this.#overlays = overlays;
  }
}
