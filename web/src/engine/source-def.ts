// A data source: how the engine reads and changes one kind of backend. JMAP
// (mail, calendar, contacts) is built in; a section adds its own Aird data by
// exporting `default` from web/src/apps/<id>/source.ts (the build finds it).
//
// Everything follows JMAP's shape, so the engine caches, syncs and queues
// changes the same way for all of them. Only `get` is required: without
// `changes` the cache refreshes by asking again; without `set` the data is
// read-only; without `query`, lists come from the section's own calls.
import type { Http } from './http';
import type { LiveState } from '@contracts/wire.generated';
import type { Comparator, DataRecord } from './types';

export interface SourceContext {
  /** Aird's fetch wrapper: XSRF header, sign-out detection, typed errors. */
  readonly http: Http;
}

export interface GetRequest {
  readonly account: string;
  readonly type: string;
  readonly ids: readonly string[];
  /** Absent: the default set. */
  readonly properties?: readonly string[];
}

export interface GetResult {
  readonly list: readonly DataRecord[];
  readonly notFound: readonly string[];
  /** The type's state these records are at, when the source has states. */
  readonly state: string | null;
}

export interface QueryRequest {
  readonly account: string;
  readonly type: string;
  readonly filter?: unknown;
  readonly sort?: readonly Comparator[];
  readonly args?: Readonly<Record<string, unknown>>;
  readonly position: number;
  readonly limit: number;
  /** Also return the records (in the same round trip, when the source can). */
  readonly withRecords: boolean;
  readonly properties?: readonly string[];
}

export interface QueryResult {
  readonly ids: readonly string[];
  readonly position: number;
  readonly total: number | null;
  readonly queryState: string | null;
  readonly canCalculateChanges: boolean;
  readonly records?: GetResult;
}

export interface QueryChangesRequest {
  readonly account: string;
  readonly type: string;
  readonly filter?: unknown;
  readonly sort?: readonly Comparator[];
  readonly args?: Readonly<Record<string, unknown>>;
  readonly sinceQueryState: string;
  /** Only changes up to this id matter (the end of what is loaded). */
  readonly upToId?: string;
  readonly maxChanges?: number;
}

export interface QueryChangesResult {
  readonly newQueryState: string;
  readonly total: number | null;
  readonly removed: readonly string[];
  readonly added: readonly { readonly id: string; readonly index: number }[];
}

export interface ChangesRequest {
  readonly account: string;
  readonly type: string;
  readonly sinceState: string;
  readonly maxChanges?: number;
}

export interface ChangesResult {
  readonly oldState: string;
  readonly newState: string;
  readonly hasMore: boolean;
  readonly created: readonly string[];
  readonly updated: readonly string[];
  readonly destroyed: readonly string[];
}

export interface SetError {
  readonly type: string;
  readonly description?: string;
  readonly properties?: readonly string[];
}

export interface SetRequest {
  readonly account: string;
  readonly type: string;
  readonly create?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly update?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly destroy?: readonly string[];
  readonly args?: Readonly<Record<string, unknown>>;
}

export interface SetResult {
  readonly oldState: string | null;
  readonly newState: string | null;
  /** Creation id to what the server set (at least the id). */
  readonly created: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Id to properties the server changed beyond the patch, or null. */
  readonly updated: Readonly<Record<string, Readonly<Record<string, unknown>> | null>>;
  readonly destroyed: readonly string[];
  readonly notCreated: Readonly<Record<string, SetError>>;
  readonly notUpdated: Readonly<Record<string, SetError>>;
  readonly notDestroyed: Readonly<Record<string, SetError>>;
}

export interface TypeDef {
  /** Properties that can change after creation; when the type changes, only these are fetched again. */
  readonly mutable?: readonly string[];
  /**
   * Someone else changed what you changed while your change waited (offline):
   * 'ask' shows both and lets the person choose; 'mine' sends yours anyway.
   * Default 'ask'.
   */
  readonly conflicts?: 'ask' | 'mine';
  /** Whether a record belongs in a query's results, when that can be told here (undefined: can't tell). */
  readonly matches?: (record: Readonly<Record<string, unknown>>, filter: unknown) => boolean | undefined;
}

export interface SourceDef {
  /** 'jmap', or the section id. */
  readonly id: string;
  readonly types?: Readonly<Record<string, TypeDef>>;
  get(ctx: SourceContext, request: GetRequest): Promise<GetResult>;
  query?(ctx: SourceContext, request: QueryRequest): Promise<QueryResult>;
  queryChanges?(ctx: SourceContext, request: QueryChangesRequest): Promise<QueryChangesResult>;
  changes?(ctx: SourceContext, request: ChangesRequest): Promise<ChangesResult>;
  set?(ctx: SourceContext, request: SetRequest): Promise<SetResult>;
  /** Live topics that announce this account's changes (see LiveState). */
  topics?(account: string): readonly string[];
  /** The account and new type states a live_state frame announces, or null if not ours. */
  fromLive?(frame: LiveState): { readonly account: string; readonly changed: Readonly<Record<string, string>> } | null;
}

/** Empty SetResult parts, for sources that build theirs by hand. */
export const EMPTY_SET: SetResult = {
  oldState: null,
  newState: null,
  created: {},
  updated: {},
  destroyed: [],
  notCreated: {},
  notUpdated: {},
  notDestroyed: {},
};
