// Keeping the cache fresh. For every type it holds, the cache remembers the
// source's state it matches. When a live frame, a reconnect or an answer shows
// a different state, the syncer asks the source what changed since, drops what
// was deleted and refreshes what was updated. When the source can't tell (the
// state is too old), the type's cache is dropped and reloaded.
import { EngineError } from '../errors';
import { accountKey, recordKey, typeKey } from '../keys';
import type { ChangesResult, SourceDef } from '../source-def';
import type { Where } from '../types';
import type { CoreContext } from './context';
import { stateKey, typeDef } from './context';
import type { RecordStore } from './records';

export interface SyncHooks {
  /** The type's cache moved to a new state: its queries may have changed. */
  synced(where: Where): void;
  /** The type's cache was dropped. */
  reset(where: Where): void;
}

/** Rounds of hasMoreChanges before giving up and reloading instead. */
const MAX_ROUNDS = 20;
const MAX_CHANGES = 500;

export class Syncer {
  readonly #running = new Map<string, Promise<void>>();
  readonly #again = new Set<string>();

  constructor(
    private readonly ctx: CoreContext,
    private readonly store: RecordStore,
    private readonly hooks: SyncHooks,
  ) {}

  /** A source answered with `state` for this type: start tracking it, or catch up. */
  async noteState(where: Where, state: string): Promise<void> {
    const key = stateKey(where);
    const stored = await this.ctx.cache.getMeta<string>(key);
    if (stored === undefined) await this.ctx.cache.swapMeta(key, undefined, state);
    else if (stored !== state) await this.sync(where);
  }

  /** A live frame says the type is now at `state`. */
  async announce(where: Where, state: string): Promise<void> {
    const stored = await this.ctx.cache.getMeta<string>(stateKey(where));
    if (stored !== undefined && stored !== state) await this.sync(where);
  }

  /** Catch up one type (one run at a time per type; a request during a run runs once more after it). */
  sync(where: Where): Promise<void> {
    const key = typeKey(where);
    const running = this.#running.get(key);
    if (running) {
      this.#again.add(key);
      return running;
    }
    const run = this.#run(where).finally(() => {
      this.#running.delete(key);
      if (this.#again.delete(key)) void this.sync(where).catch((error: unknown) => this.ctx.report(error, 'sync'));
    });
    this.#running.set(key, run);
    return run;
  }

  async #run(where: Where): Promise<void> {
    const source = await this.ctx.source(where.source);
    const key = stateKey(where);
    const start = await this.ctx.cache.getMeta<string>(key);
    if (start === undefined) return;
    if (!source.changes) {
      this.hooks.synced(where);
      return;
    }
    let since = start;
    try {
      for (let round = 0; ; round += 1) {
        if (round >= MAX_ROUNDS) throw new EngineError({ code: 'cannot_calculate_changes', message: 'Too many changes.' });
        const result = await source.changes(this.ctx.sourceCtx, { account: where.account, type: where.type, sinceState: since, maxChanges: MAX_CHANGES });
        await this.#apply(source, where, result);
        since = result.newState;
        if (!result.hasMore) break;
      }
    } catch (error) {
      const failure = EngineError.from(error);
      if (failure.code !== 'cannot_calculate_changes') throw failure;
      await this.reset(where);
      return;
    }
    // Another tab may have moved it on meanwhile; then theirs stands.
    await this.ctx.cache.swapMeta(key, start, since);
    this.hooks.synced(where);
  }

  async #apply(source: SourceDef, where: Where, result: ChangesResult): Promise<void> {
    if (result.destroyed.length) await this.store.gone(where, result.destroyed);
    if (result.updated.length) await this.#refresh(source, where, result.updated);
  }

  /** Updated records: fetch again what can change, for records held anywhere; drop the rest from the cache. */
  async #refresh(source: SourceDef, where: Where, ids: readonly string[]): Promise<void> {
    const rows = await this.ctx.cache.getRecords(accountKey(where), where.type, ids);
    const held = ids.filter((id, index) => rows[index] !== undefined || this.store.peek(recordKey(where, id))?.base);
    if (!held.length) return;
    const mutable = typeDef(source, where.type).mutable;
    if (mutable) {
      await this.store.fetch(where, held, ['id', ...mutable], { noteState: false });
      return;
    }
    const shown = held.filter((id) => (this.store.peek(recordKey(where, id))?.interest ?? 0) > 0);
    const props = new Set<string>();
    for (const id of shown) for (const name of Object.keys(this.store.peek(recordKey(where, id))?.base ?? {})) props.add(name);
    await this.store.dropCached(where, held.filter((id) => !shown.includes(id)));
    if (shown.length) await this.store.fetch(where, shown, props.size ? [...props] : undefined, { noteState: false });
  }

  /** Drop a type's cache: the source lost track of what changed. */
  async reset(where: Where): Promise<void> {
    await this.ctx.cache.clearType(accountKey(where), where.type);
    await this.ctx.cache.deleteMeta(stateKey(where));
    this.hooks.reset(where);
  }
}
