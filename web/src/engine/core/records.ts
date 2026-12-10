// Records the core knows, in memory and in the cache. A record's `base` is the
// server's version; what pages see is the base with queued changes applied on
// top (the overlay, from the outbox). Memory holds only what pages show and
// what queued changes touch; the cache holds the rest.
import { isQuotaError } from '../cache';
import type { CachedRecord } from '../cache';
import { accountKey, parseRecordKey, recordKey } from '../keys';
import type { GetResult } from '../source-def';
import type { DataRecord, Where } from '../types';
import type { CoreContext, Rec } from './context';

export interface Slot {
  readonly key: string;
  readonly where: Where;
  readonly id: string;
  /** The server's version. undefined: not loaded; null: gone on the server. */
  base: Rec | null | undefined;
  /** Page subscriptions showing it. */
  interest: number;
}

export interface StoreHooks {
  /** Base plus queued changes. */
  overlay(key: string, base: Rec | null | undefined): Rec | null | undefined;
  /** Keep the slot in memory even when no page shows it (queued changes touch it). */
  pinned(key: string): boolean;
  /** These records changed (base or overlay): pages and queries showing them need telling. */
  touched(keys: readonly string[]): void;
  /** No page shows these records any more (their interest fell to 0). */
  dropped(keys: readonly string[]): void;
  /** A source answered with this state for the type. */
  sawState(where: Where, state: string): void;
}

function needs(slot: Slot, properties: readonly string[] | undefined): boolean {
  if (slot.base === null) return false;
  if (slot.base === undefined) return true;
  const base = slot.base;
  return properties ? properties.some((name) => !(name in base)) : false;
}

export class RecordStore {
  readonly #slots = new Map<string, Slot>();
  #pendingTabKeys = new Set<string>();
  #postScheduled = false;

  constructor(
    private readonly ctx: CoreContext,
    private readonly hooks: StoreHooks,
  ) {}

  slot(where: Where, id: string): Slot {
    const key = recordKey(where, id);
    let slot = this.#slots.get(key);
    if (!slot) {
      slot = { key, where: { source: where.source, account: where.account, type: where.type }, id, base: undefined, interest: 0 };
      this.#slots.set(key, slot);
    }
    return slot;
  }

  peek(key: string): Slot | undefined {
    return this.#slots.get(key);
  }

  visible(key: string): Rec | null | undefined {
    return this.hooks.overlay(key, this.#slots.get(key)?.base);
  }

  /** Slots of one type in memory. */
  slotsOf(where: Where): Slot[] {
    return [...this.#slots.values()].filter(
      (slot) => slot.where.source === where.source && slot.where.account === where.account && slot.where.type === where.type,
    );
  }

  /** Pages started (+1) or stopped (-1) showing these records. */
  interest(keys: Iterable<string>, delta: 1 | -1): void {
    const fresh: string[] = [];
    const dropped: string[] = [];
    for (const key of keys) {
      let slot = this.#slots.get(key);
      if (!slot) {
        const { where, id } = parseRecordKey(key);
        slot = this.slot(where, id);
      }
      const before = slot.interest;
      slot.interest = Math.max(0, slot.interest + delta);
      if (delta === 1 && slot.interest === 1 && slot.base !== undefined) fresh.push(key);
      if (before > 0 && slot.interest === 0) dropped.push(key);
      if (slot.interest === 0 && !this.hooks.pinned(key)) this.#slots.delete(key);
    }
    if (fresh.length) this.hooks.touched(fresh);
    if (dropped.length) this.hooks.dropped(dropped);
  }

  /** Let memory go of these records if no page shows them and no queued change touches them. */
  release(keys: readonly string[]): void {
    for (const key of keys) {
      const slot = this.#slots.get(key);
      if (slot && slot.interest === 0 && !this.hooks.pinned(key)) this.#slots.delete(key);
    }
  }

  /** Load records into memory with at least these properties: from the cache, then the source. */
  async ensure(where: Where, ids: readonly string[], properties?: readonly string[]): Promise<void> {
    if (!ids.length) return;
    const slots = ids.map((id) => this.slot(where, id));
    const unknown = slots.filter((slot) => slot.base === undefined);
    if (unknown.length) await this.fromCache(where, unknown);
    const missing = slots.filter((slot) => needs(slot, properties));
    if (missing.length) await this.fetch(where, missing.map((slot) => slot.id), properties);
  }

  /** Fill not-loaded slots from the cache. */
  async fromCache(where: Where, slots: readonly Slot[]): Promise<void> {
    const rows = await this.ctx.cache.getRecords(accountKey(where), where.type, slots.map((slot) => slot.id));
    const loaded: string[] = [];
    rows.forEach((row, index) => {
      const slot = slots[index];
      if (row && slot && slot.base === undefined) {
        slot.base = row.v;
        loaded.push(slot.key);
      }
    });
    if (loaded.length) this.hooks.touched(loaded);
  }

  /** Ask the source for records, then store them. */
  async fetch(where: Where, ids: readonly string[], properties?: readonly string[], options: { noteState?: boolean } = {}): Promise<GetResult> {
    const source = await this.ctx.source(where.source);
    const result = await source.get(this.ctx.sourceCtx, { account: where.account, type: where.type, ids, ...(properties ? { properties } : {}) });
    await this.putServer(where, result.list);
    if (result.notFound.length) await this.gone(where, result.notFound);
    if (result.state && options.noteState !== false) this.hooks.sawState(where, result.state);
    return result;
  }

  /** Records as the server has them: merged with what is known (other properties), stored, shown. */
  async putServer(where: Where, list: readonly DataRecord[]): Promise<void> {
    if (!list.length) return;
    const slots = list.map((record) => this.slot(where, record.id));
    const unknown = slots.filter((slot) => slot.base === undefined);
    if (unknown.length) await this.fromCache(where, unknown);
    list.forEach((record, index) => {
      const slot = slots[index];
      if (slot) slot.base = slot.base ? { ...slot.base, ...record } : { ...record };
    });
    await this.#write(where, slots);
    this.#settle(slots);
  }

  /** Apply a patch the server accepted, also to records only in the cache. */
  async putPatched(where: Where, id: string, patch: (base: Rec) => Rec): Promise<void> {
    const slot = this.slot(where, id);
    if (slot.base === undefined) await this.fromCache(where, [slot]);
    if (!slot.base) {
      this.#settle([slot]);
      return;
    }
    slot.base = patch(slot.base);
    await this.#write(where, [slot]);
    this.#settle([slot]);
  }

  /** Gone on the server. */
  async gone(where: Where, ids: readonly string[]): Promise<void> {
    if (!ids.length) return;
    const slots = ids.map((id) => this.slot(where, id));
    for (const slot of slots) slot.base = null;
    await this.ctx.cache.deleteRecords(accountKey(where), where.type, ids).catch((error: unknown) => this.ctx.report(error, 'cache'));
    this.#tellTabs(slots.map((slot) => slot.key));
    this.#settle(slots);
  }

  /** Drop cached copies (they may be stale) of records no page shows. */
  async dropCached(where: Where, ids: readonly string[]): Promise<void> {
    if (!ids.length) return;
    for (const id of ids) {
      const slot = this.#slots.get(recordKey(where, id));
      if (slot && slot.interest === 0) slot.base = undefined;
    }
    await this.ctx.cache.deleteRecords(accountKey(where), where.type, ids).catch((error: unknown) => this.ctx.report(error, 'cache'));
  }

  /** Forget everything about a type (its cache was dropped). Returns slots pages still show. */
  forget(where: Where): Slot[] {
    const shown: Slot[] = [];
    for (const slot of this.slotsOf(where)) {
      slot.base = undefined;
      if (slot.interest > 0) shown.push(slot);
      else if (!this.hooks.pinned(slot.key)) this.#slots.delete(slot.key);
    }
    return shown;
  }

  /** Another tab wrote these records: read them again. */
  async reread(keys: readonly string[]): Promise<void> {
    const byType = new Map<string, Slot[]>();
    for (const key of keys) {
      const slot = this.#slots.get(key);
      if (!slot) continue;
      const group = `${accountKey(slot.where)}\n${slot.where.type}`;
      byType.set(group, [...(byType.get(group) ?? []), slot]);
    }
    for (const slots of byType.values()) {
      const first = slots[0];
      if (!first) continue;
      const rows = await this.ctx.cache.getRecords(accountKey(first.where), first.where.type, slots.map((slot) => slot.id));
      rows.forEach((row, index) => {
        const slot = slots[index];
        if (slot) slot.base = row ? row.v : null;
      });
    }
    this.hooks.touched(keys.filter((key) => this.#slots.has(key)));
  }

  clear(): void {
    this.#slots.clear();
  }

  async #write(where: Where, slots: readonly Slot[]): Promise<void> {
    const at = this.ctx.now();
    const rows: CachedRecord[] = [];
    for (const slot of slots) if (slot.base) rows.push({ a: accountKey(where), t: where.type, id: slot.id, v: slot.base, at });
    try {
      await this.ctx.cache.putRecords(rows);
      this.#tellTabs(slots.map((slot) => slot.key));
    } catch (error) {
      // A full disk loses the copy on disk, not the record: memory still has it.
      if (!isQuotaError(error)) this.ctx.report(error, 'cache');
    }
  }

  /** Tell pages and queries, and let memory go of records nobody shows. */
  #settle(slots: readonly Slot[]): void {
    this.hooks.touched(slots.map((slot) => slot.key));
    for (const slot of slots) if (slot.interest === 0 && !this.hooks.pinned(slot.key)) this.#slots.delete(slot.key);
  }

  #tellTabs(keys: readonly string[]): void {
    for (const key of keys) this.#pendingTabKeys.add(key);
    if (this.#postScheduled) return;
    this.#postScheduled = true;
    queueMicrotask(() => {
      this.#postScheduled = false;
      const all = [...this.#pendingTabKeys];
      this.#pendingTabKeys = new Set();
      if (all.length) this.ctx.tabs.post({ type: 'records', keys: all });
    });
  }
}
