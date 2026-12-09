// Live queries. A query shows its cached results at once (marked stale), then
// asks the source what changed since (queryChanges) or, when it can't say,
// loads the first rows again. Rows further down load when the page shows them.
// Each view hides rows that are gone or no longer match (when the type can
// tell, e.g. a message just archived) until the list is asked again, and lists
// records created here but not yet confirmed.
import { EngineError } from '../errors';
import { accountKey, keyPrefix, queryKey } from '../keys';
import type { GetResult, SourceDef, TypeDef } from '../source-def';
import type { DataRecord, EngineErrorInfo, QuerySpec, QueryView, Where } from '../types';
import type { CoreContext } from './context';
import { sameWhere, typeDef, whereOf } from './context';
import type { RecordStore } from './records';

export interface QueryHooks {
  sawState(where: Where, state: string): void;
  /** This query's view changed. */
  dirty(sub: number): void;
}

export interface Overlays {
  pendingCreates(where: Where): DataRecord[];
}

/** Rows asked again when a list can't be patched (more load as the page scrolls). */
const RELOAD_CAP = 500;
/** Ids kept per query in the cache. */
const SAVE_CAP = 1000;
const DEFAULT_PAGE = 50;

interface LiveQuery {
  readonly sub: number;
  readonly spec: QuerySpec;
  readonly where: Where;
  readonly qkey: string;
  readonly prefix: string;
  readonly pageSize: number;
  source: SourceDef | null;
  def: TypeDef;
  /** Ids by position; null where not loaded. */
  ids: (string | null)[];
  total: number | null;
  queryState: string | null;
  canCalc: boolean;
  status: QueryView['status'];
  stale: boolean;
  error: EngineErrorInfo | null;
  /** Rows the page shows. */
  want: readonly [number, number];
  /** Record keys this query holds interest in. */
  keys: Set<string>;
  chain: Promise<void>;
  refreshQueued: boolean;
  closed: boolean;
}

function holesIn(query: LiveQuery, start: number, end: number): number[] {
  const stop = query.total === null ? end : Math.min(end, query.total);
  const holes: number[] = [];
  for (let at = start; at < stop; at += 1) if (!query.ids[at]) holes.push(at);
  return holes;
}

function prefixLength(ids: readonly (string | null)[]): number {
  const gap = ids.indexOf(null);
  return gap < 0 ? ids.length : gap;
}

export class Queries {
  readonly #open = new Map<number, LiveQuery>();

  constructor(
    private readonly ctx: CoreContext,
    private readonly store: RecordStore,
    private readonly overlays: Overlays,
    private readonly hooks: QueryHooks,
  ) {}

  open(sub: number, spec: QuerySpec): void {
    const where = whereOf(spec);
    const pageSize = Math.max(1, Math.min(spec.pageSize ?? DEFAULT_PAGE, 500));
    const query: LiveQuery = {
      sub,
      spec,
      where,
      qkey: queryKey(spec),
      prefix: keyPrefix(where),
      pageSize,
      source: null,
      def: {},
      ids: [],
      total: null,
      queryState: null,
      canCalc: false,
      status: 'loading',
      stale: false,
      error: null,
      want: [0, pageSize],
      keys: new Set(),
      chain: Promise.resolve(),
      refreshQueued: false,
      closed: false,
    };
    this.#open.set(sub, query);
    this.hooks.dirty(sub);
    this.#queue(query, () => this.#start(query));
  }

  showRange(sub: number, start: number, end: number): void {
    const query = this.#open.get(sub);
    if (!query) return;
    const from = Math.max(0, Math.floor(start));
    query.want = [from, Math.max(from, Math.ceil(end))];
    this.#queue(query, () => this.#fill(query));
  }

  refresh(sub: number): void {
    const query = this.#open.get(sub);
    if (query) this.#queueRefresh(query);
  }

  close(sub: number): void {
    const query = this.#open.get(sub);
    if (!query) return;
    query.closed = true;
    this.store.interest(query.keys, -1);
    query.keys = new Set();
    this.#open.delete(sub);
  }

  closeAll(): void {
    for (const sub of [...this.#open.keys()]) this.close(sub);
  }

  /** Records changed: views showing them changed. */
  touched(keys: readonly string[]): void {
    for (const query of this.#open.values()) {
      if (keys.some((key) => query.keys.has(key))) this.hooks.dirty(query.sub);
    }
  }

  /** Queued creates (or changes) of these types changed. */
  typeTouched(wheres: readonly Where[]): void {
    for (const query of this.#open.values()) if (wheres.some((where) => sameWhere(where, query.where))) this.hooks.dirty(query.sub);
  }

  /** The type moved on: ask each of its lists what changed. */
  typeChanged(where: Where): void {
    for (const query of this.#open.values()) if (sameWhere(where, query.where)) this.#queueRefresh(query);
  }

  /** The type's cache was dropped: load each of its lists again. */
  typeReset(where: Where): void {
    for (const query of this.#open.values()) {
      if (!sameWhere(where, query.where)) continue;
      query.queryState = null;
      query.canCalc = false;
      this.#queueRefresh(query);
    }
  }

  view(sub: number): QueryView | null {
    const query = this.#open.get(sub);
    if (!query) return null;
    const ids: (string | undefined)[] = [];
    let hidden = 0;
    const { matches } = query.def;
    const filter = query.spec.filter;
    for (const id of query.ids) {
      if (!id) {
        ids.push(undefined);
        continue;
      }
      const key = `${query.prefix}${JSON.stringify(id)}]`;
      const value = this.store.visible(key);
      const movedOut = value && matches?.(value, filter) === false;
      if (value === null || movedOut) hidden += 1;
      else ids.push(id);
    }
    const unfiltered = filter === undefined || filter === null;
    const pending = this.overlays.pendingCreates(query.where).filter((record) => (matches ? matches(record, filter) === true : unfiltered));
    return {
      ids,
      total: query.total === null ? null : Math.max(0, query.total - hidden),
      status: query.status,
      stale: query.stale,
      error: query.error,
      pending,
    };
  }

  // ---- work (one task at a time per query) ----------------------------------

  #queue(query: LiveQuery, task: () => Promise<void>): void {
    query.chain = query.chain
      .then(() => (query.closed ? undefined : task()))
      .catch((error: unknown) => this.#failed(query, error));
  }

  #queueRefresh(query: LiveQuery): void {
    if (query.refreshQueued) return;
    query.refreshQueued = true;
    this.#queue(query, () => {
      query.refreshQueued = false;
      return this.#refresh(query);
    });
  }

  #failed(query: LiveQuery, error: unknown): void {
    const failure = EngineError.from(error);
    query.error = failure.toInfo();
    if (query.status !== 'ready') query.status = 'error';
    query.stale = true;
    this.hooks.dirty(query.sub);
  }

  async #start(query: LiveQuery): Promise<void> {
    const source = await this.ctx.source(query.where.source);
    query.source = source;
    query.def = typeDef(source, query.where.type);
    if (!source.query) throw new EngineError({ code: 'bad_request', message: `${query.where.source} can't list ${query.where.type}.` });
    const cached = await this.ctx.cache.getQuery(accountKey(query.where), query.where.type, query.qkey).catch(() => undefined);
    if (cached) {
      query.ids = [...cached.ids];
      query.total = cached.total;
      query.queryState = cached.qs;
      query.canCalc = cached.qs !== null;
      query.status = 'ready';
      query.stale = true;
      this.#setIds(query);
      await this.#windowFromCache(query);
      this.hooks.dirty(query.sub);
    }
    await this.#refresh(query);
  }

  async #refresh(query: LiveQuery): Promise<void> {
    const source = query.source;
    if (!source?.query) return;
    try {
      if (!(await this.#patch(query, source))) await this.#reload(query, source);
      await this.#fill(query);
      query.status = 'ready';
      query.stale = false;
      query.error = null;
      await this.#save(query);
    } catch (error) {
      this.#failed(query, error);
      return;
    }
    this.hooks.dirty(query.sub);
  }

  /** Ask what changed since the query state; false when the source can't say. */
  async #patch(query: LiveQuery, source: SourceDef): Promise<boolean> {
    const held = prefixLength(query.ids);
    if (!query.queryState || !query.canCalc || !source.queryChanges || held === 0) return false;
    let result;
    try {
      result = await source.queryChanges(this.ctx.sourceCtx, {
        account: query.where.account,
        type: query.where.type,
        ...(query.spec.filter === undefined ? {} : { filter: query.spec.filter }),
        ...(query.spec.sort ? { sort: query.spec.sort } : {}),
        ...(query.spec.args ? { args: query.spec.args } : {}),
        sinceQueryState: query.queryState,
        upToId: query.ids[held - 1] ?? undefined,
        maxChanges: 500,
      });
    } catch (error) {
      const failure = EngineError.from(error);
      if (failure.code === 'cannot_calculate_changes' || failure.code === 'jmap') return false;
      throw failure;
    }
    const removed = new Set(result.removed);
    const ids = query.ids.slice(0, held).filter((id): id is string => id !== null && !removed.has(id));
    for (const { id, index } of [...result.added].sort((a, b) => a.index - b.index)) {
      // Past what is held: it loads with its page.
      if (index <= ids.length && !ids.includes(id)) ids.splice(index, 0, id);
    }
    query.ids = ids;
    query.total = result.total ?? query.total;
    query.queryState = result.newQueryState;
    this.#setIds(query);
    return true;
  }

  async #reload(query: LiveQuery, source: SourceDef): Promise<void> {
    const limit = Math.min(RELOAD_CAP, Math.max(query.pageSize, query.want[1]));
    const result = await this.#ask(query, source, 0, limit);
    query.ids = [...result.ids];
    query.total = result.total ?? (result.ids.length < limit ? result.ids.length : null);
    query.queryState = result.queryState;
    query.canCalc = result.canCalculateChanges;
    this.#setIds(query);
    if (result.records) await this.#take(query, result.records);
  }

  /** Load the rows the page shows, and their records. */
  async #fill(query: LiveQuery): Promise<void> {
    const source = query.source;
    if (!source?.query) return;
    const [start, end] = query.want;
    const holes = holesIn(query, start, end);
    const first = holes[0];
    const last = holes.at(-1);
    if (first !== undefined && last !== undefined) {
      const result = await this.#ask(query, source, first, last + 1 - first);
      if (query.queryState && result.queryState && result.queryState !== query.queryState) {
        // The list changed meanwhile: patch it first, then fill.
        this.#queueRefresh(query);
        return;
      }
      for (let at = query.ids.length; at < result.position; at += 1) query.ids[at] = null;
      result.ids.forEach((id, index) => {
        query.ids[result.position + index] = id;
      });
      // Without a total, a short page marks the end.
      query.total = result.total ?? (result.ids.length < last + 1 - first ? result.position + result.ids.length : query.total);
      query.queryState ??= result.queryState;
      this.#setIds(query);
      if (result.records) await this.#take(query, result.records);
      this.hooks.dirty(query.sub);
    }
    const around = query.ids.slice(Math.max(0, start - query.pageSize), end + query.pageSize).filter((id): id is string => id !== null);
    await this.store.ensure(query.where, around, query.spec.properties);
  }

  #ask(query: LiveQuery, source: SourceDef, position: number, limit: number) {
    if (!source.query) throw new EngineError({ code: 'bad_request', message: 'No query.' });
    return source.query(this.ctx.sourceCtx, {
      account: query.where.account,
      type: query.where.type,
      ...(query.spec.filter === undefined ? {} : { filter: query.spec.filter }),
      ...(query.spec.sort ? { sort: query.spec.sort } : {}),
      ...(query.spec.args ? { args: query.spec.args } : {}),
      position,
      limit,
      withRecords: true,
      ...(query.spec.properties ? { properties: query.spec.properties } : {}),
    });
  }

  async #take(query: LiveQuery, records: GetResult): Promise<void> {
    await this.store.putServer(query.where, records.list);
    if (records.state) this.hooks.sawState(query.where, records.state);
  }

  async #windowFromCache(query: LiveQuery): Promise<void> {
    const end = query.want[1] + query.pageSize;
    const slots = query.ids
      .slice(0, end)
      .filter((id): id is string => id !== null)
      .map((id) => this.store.slot(query.where, id))
      .filter((slot) => slot.base === undefined);
    if (slots.length) await this.store.fromCache(query.where, slots);
  }

  /** Hold interest in exactly the records the query lists. */
  #setIds(query: LiveQuery): void {
    const next = new Set<string>();
    for (const id of query.ids) if (id) next.add(`${query.prefix}${JSON.stringify(id)}]`);
    const added = [...next].filter((key) => !query.keys.has(key));
    const removed = [...query.keys].filter((key) => !next.has(key));
    query.keys = next;
    this.store.interest(added, 1);
    this.store.interest(removed, -1);
  }

  async #save(query: LiveQuery): Promise<void> {
    await this.ctx.cache
      .putQuery({
        a: accountKey(query.where),
        t: query.where.type,
        k: query.qkey,
        ids: query.ids.slice(0, SAVE_CAP),
        total: query.total,
        qs: query.canCalc ? query.queryState : null,
        at: this.ctx.now(),
      })
      .catch((error: unknown) => this.ctx.report(error, 'cache'));
  }
}
