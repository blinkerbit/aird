// The engine's cache: one IndexedDB database per person, with one generic
// layout for every source, so no section ever needs a new database version.
//
//   records  [a, t, id] -> { a, t, id, v, at }   a = "<source>:<account>", t = type
//   queries  [a, t, k]  -> { a, t, k, ids, total, qs, at }   k = queryKey(spec)
//   meta     k          -> { k, v }   type states ("state" + typeKey), the JMAP session, …
//   outbox   seq        -> OutboxEntry   changes waiting to be sent, from every tab
//
// The database is new: the old UI's databases (aird-chat-e2e, aird-list-blocks,
// …) are never opened here, and wiping this one on sign-out leaves them alone.
// When IndexedDB is missing or full, a memory cache with the same interface
// takes over (nothing then survives closing the tab).
import { deleteDB, openDB } from 'idb';
import type { DBSchema, IDBPDatabase } from 'idb';
import type { EngineErrorInfo, OutboxStatus } from './types';

export interface CachedRecord {
  readonly a: string;
  readonly t: string;
  readonly id: string;
  readonly v: Readonly<Record<string, unknown>>;
  /** When it was last written (ms), for pruning. */
  readonly at: number;
}

export interface CachedQuery {
  readonly a: string;
  readonly t: string;
  readonly k: string;
  /** null where a position isn't loaded. */
  readonly ids: readonly (string | null)[];
  readonly total: number | null;
  /** The source's query state, for asking what changed since. */
  readonly qs: string | null;
  readonly at: number;
}

/** One queued change. Stored, so it survives closing the tab and going offline. */
export interface OutboxEntry {
  /** Storage key, set when stored. Orders entries. */
  readonly seq?: number;
  readonly id: string;
  /** The tab that made it; it sends it. Entries of closed tabs are taken over by the leader. */
  readonly owner: string;
  readonly source: string;
  readonly account: string;
  readonly type: string;
  readonly create?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly update?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly destroy?: readonly string[];
  readonly args?: Readonly<Record<string, unknown>>;
  /** Values at every patched path before the change: for Undo and conflict checks. */
  readonly before: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly label: string | null;
  readonly createdAt: number;
  /** Not sent before this time (undo send). */
  readonly notBefore: number;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly error: EngineErrorInfo | null;
  /** Made while offline or retried: check for someone else's edits before sending. */
  readonly checkConflicts: boolean;
  /** For conflicts: ids changed by someone else meanwhile. */
  readonly conflictIds?: readonly string[];
  /** This entry reverses that one (Undo). */
  readonly inverseOf?: string;
}

interface Schema extends DBSchema {
  records: { key: [string, string, string]; value: CachedRecord; indexes: { at: number } };
  queries: { key: [string, string, string]; value: CachedQuery };
  meta: { key: string; value: { k: string; v: unknown } };
  outbox: { key: number; value: OutboxEntry };
}

export interface Cache {
  readonly kind: 'idb' | 'memory';
  getRecords(a: string, t: string, ids: readonly string[]): Promise<(CachedRecord | undefined)[]>;
  putRecords(records: readonly CachedRecord[]): Promise<void>;
  deleteRecords(a: string, t: string, ids: readonly string[]): Promise<void>;
  /** Forget every record and query of a type (after the source lost track of changes). */
  clearType(a: string, t: string): Promise<void>;
  getQuery(a: string, t: string, k: string): Promise<CachedQuery | undefined>;
  putQuery(query: CachedQuery): Promise<void>;
  getMeta<T>(k: string): Promise<T | undefined>;
  putMeta(k: string, v: unknown): Promise<void>;
  deleteMeta(k: string): Promise<void>;
  /** Meta keys starting with `prefix`. */
  metaKeys(prefix: string): Promise<string[]>;
  /**
   * Set meta `k` to `next` only if it still holds `expected` (undefined: absent).
   * True when it was set. Tabs use it to move a type's state forward safely.
   */
  swapMeta(k: string, expected: unknown, next: unknown): Promise<boolean>;
  outboxAll(): Promise<OutboxEntry[]>;
  outboxAdd(entry: OutboxEntry): Promise<number>;
  outboxPut(entry: OutboxEntry): Promise<void>;
  outboxDelete(seq: number): Promise<void>;
  /** Drop the oldest records beyond `keep`. */
  prune(keep: number): Promise<number>;
  close(): void;
}

export const DB_PREFIX = 'aird-engine:';

/** The database name for a person. */
export function databaseName(user: string): string {
  return `${DB_PREFIX}${user}`;
}

function typeRange(a: string, t: string): IDBKeyRange {
  // Compound keys compare item by item, and arrays sort after strings: this
  // covers every string id.
  return IDBKeyRange.bound([a, t, ''], [a, t, []]);
}

export async function openIdbCache(user: string): Promise<Cache> {
  const db: IDBPDatabase<Schema> = await openDB<Schema>(databaseName(user), 1, {
    upgrade(database) {
      const records = database.createObjectStore('records', { keyPath: ['a', 't', 'id'] });
      records.createIndex('at', 'at');
      database.createObjectStore('queries', { keyPath: ['a', 't', 'k'] });
      database.createObjectStore('meta', { keyPath: 'k' });
      database.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
    },
    // A newer tab upgraded the database: let it, and stop using this connection.
    blocking() {
      db.close();
    },
  });

  return {
    kind: 'idb',
    async getRecords(a, t, ids) {
      const tx = db.transaction('records');
      const found = await Promise.all(ids.map((id) => tx.store.get([a, t, id])));
      await tx.done;
      return found;
    },
    async putRecords(records) {
      if (!records.length) return;
      const tx = db.transaction('records', 'readwrite');
      await Promise.all([...records.map((record) => tx.store.put(record)), tx.done]);
    },
    async deleteRecords(a, t, ids) {
      if (!ids.length) return;
      const tx = db.transaction('records', 'readwrite');
      await Promise.all([...ids.map((id) => tx.store.delete([a, t, id])), tx.done]);
    },
    async clearType(a, t) {
      const tx = db.transaction(['records', 'queries'], 'readwrite');
      await Promise.all([tx.objectStore('records').delete(typeRange(a, t)), tx.objectStore('queries').delete(typeRange(a, t)), tx.done]);
    },
    getQuery: (a, t, k) => db.get('queries', [a, t, k]),
    async putQuery(query) {
      await db.put('queries', query);
    },
    async getMeta<T>(k: string) {
      return (await db.get('meta', k))?.v as T | undefined;
    },
    async putMeta(k, v) {
      await db.put('meta', { k, v });
    },
    async deleteMeta(k) {
      await db.delete('meta', k);
    },
    metaKeys: (prefix) => db.getAllKeys('meta', IDBKeyRange.bound(prefix, `${prefix}\uffff`)),
    async swapMeta(k, expected, next) {
      const tx = db.transaction('meta', 'readwrite');
      const current = (await tx.store.get(k))?.v;
      if (current !== expected) {
        await tx.done;
        return false;
      }
      await tx.store.put({ k, v: next });
      await tx.done;
      return true;
    },
    outboxAll: () => db.getAll('outbox'),
    async outboxAdd(entry) {
      const stored: Omit<OutboxEntry, 'seq'> & { seq?: number } = { ...entry };
      delete stored.seq;
      return db.add('outbox', stored);
    },
    async outboxPut(entry) {
      await db.put('outbox', entry);
    },
    async outboxDelete(seq) {
      await db.delete('outbox', seq);
    },
    async prune(keep) {
      const count = await db.count('records');
      if (count <= keep) return 0;
      let remove = count - keep;
      const tx = db.transaction('records', 'readwrite');
      let cursor = await tx.store.index('at').openCursor();
      while (cursor && remove > 0) {
        await cursor.delete();
        remove -= 1;
        cursor = await cursor.continue();
      }
      await tx.done;
      return count - keep - remove;
    },
    close: () => db.close(),
  };
}

/** Delete a person's engine database (sign-out, app lock). Other databases are untouched. */
export function deleteCacheDatabase(user: string): Promise<void> {
  // Open connections close on 'versionchange' (see `blocking` above), then this finishes.
  return deleteDB(databaseName(user));
}

/** The same cache in memory: tests, and browsers without (room in) IndexedDB. */
export function createMemoryCache(seed?: { outbox?: readonly OutboxEntry[]; meta?: ReadonlyMap<string, unknown> }): Cache {
  const records = new Map<string, CachedRecord>();
  const queries = new Map<string, CachedQuery>();
  const meta = new Map<string, unknown>(seed?.meta);
  const outbox = new Map<number, OutboxEntry>();
  let nextSeq = 1;
  for (const entry of seed?.outbox ?? []) {
    const seq = nextSeq++;
    outbox.set(seq, { ...entry, seq });
  }
  const rk = (a: string, t: string, id: string) => JSON.stringify([a, t, id]);
  const prefix = (a: string, t: string) => JSON.stringify([a, t, '']).slice(0, -3);

  return {
    kind: 'memory',
    getRecords: (a, t, ids) => Promise.resolve(ids.map((id) => records.get(rk(a, t, id)))),
    putRecords(list) {
      for (const record of list) records.set(rk(record.a, record.t, record.id), record);
      return Promise.resolve();
    },
    deleteRecords(a, t, ids) {
      for (const id of ids) records.delete(rk(a, t, id));
      return Promise.resolve();
    },
    clearType(a, t) {
      const start = prefix(a, t);
      for (const key of [...records.keys()]) if (key.startsWith(start)) records.delete(key);
      for (const key of [...queries.keys()]) if (key.startsWith(start)) queries.delete(key);
      return Promise.resolve();
    },
    getQuery: (a, t, k) => Promise.resolve(queries.get(rk(a, t, k))),
    putQuery(query) {
      queries.set(rk(query.a, query.t, query.k), query);
      return Promise.resolve();
    },
    getMeta: <T>(k: string) => Promise.resolve(meta.get(k) as T | undefined),
    putMeta(k, v) {
      meta.set(k, v);
      return Promise.resolve();
    },
    deleteMeta(k) {
      meta.delete(k);
      return Promise.resolve();
    },
    metaKeys: (prefix) => Promise.resolve([...meta.keys()].filter((key) => key.startsWith(prefix)).sort((a, b) => a.localeCompare(b))),
    swapMeta(k, expected, next) {
      if (meta.get(k) !== expected) return Promise.resolve(false);
      meta.set(k, next);
      return Promise.resolve(true);
    },
    outboxAll: () => Promise.resolve([...outbox.values()].sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0))),
    outboxAdd(entry) {
      const seq = nextSeq++;
      outbox.set(seq, { ...entry, seq });
      return Promise.resolve(seq);
    },
    outboxPut(entry) {
      if (entry.seq !== undefined) outbox.set(entry.seq, entry);
      return Promise.resolve();
    },
    outboxDelete(seq) {
      outbox.delete(seq);
      return Promise.resolve();
    },
    prune(keep) {
      const extra = records.size - keep;
      if (extra <= 0) return Promise.resolve(0);
      const oldest = [...records.entries()].sort(([, x], [, y]) => x.at - y.at).slice(0, extra);
      for (const [key] of oldest) records.delete(key);
      return Promise.resolve(oldest.length);
    },
    close: () => undefined,
  };
}

/** True for errors that mean the disk (or quota) is full. */
export function isQuotaError(error: unknown): boolean {
  const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED';
}
