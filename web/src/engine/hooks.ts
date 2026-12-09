// Preact hooks over the engine. Components open what they show and the hooks
// close it when they unmount or ask for something else.
//
//   const inbox = useQuery({ source: 'jmap', account, type: 'Email', filter, sort, properties });
//   inbox.ids, inbox.total, inbox.status; inbox.show(first, last) as the list scrolls
//   const { record } = useRecord(where, id, ['subject', 'bodyValues']);
import { useLayoutEffect, useMemo } from 'preact/hooks';
import { stableJson } from './keys';
import { getEngine, LOADING_VIEW } from './page';
import type { Engine, WatchState } from './page';
import type { DataRecord, EngineStatus, QuerySpec, QueryView, Where } from './types';

export interface QueryState extends QueryView {
  /** The page shows rows start..end (end exclusive): load them. */
  show(start: number, end: number): void;
  /** Ask the server again (pull to refresh). */
  refresh(): void;
}

export interface RecordState<T> extends WatchState {
  /** undefined while unknown, null once gone. */
  readonly record: T | null | undefined;
}

const IDLE_VIEW: QueryView = { ...LOADING_VIEW, status: 'ready', total: 0 };
const IDLE_WATCH: WatchState = { status: 'ready', error: null };

export function useEngine(): Engine {
  return getEngine();
}

export function useEngineStatus(): EngineStatus {
  return getEngine().status.value;
}

/** A live query; null shows nothing (and opens nothing). */
export function useQuery(spec: QuerySpec | null): QueryState {
  const engine = getEngine();
  const key = spec ? stableJson(spec) : '';
  // Opened while rendering, so the first frame already asks for data.
  const query = useMemo(() => (spec ? engine.query(spec) : null), [engine, key]);
  useLayoutEffect(() => () => query?.close(), [query]);
  const view = query ? query.view.value : IDLE_VIEW;
  return {
    ...view,
    show: (start, end) => query?.show(start, end),
    refresh: () => query?.refresh(),
  };
}

/** One record, kept loaded with at least these properties. */
export function useRecord<T extends DataRecord = DataRecord>(where: Where | null, id: string | null, properties?: readonly string[]): RecordState<T> {
  const engine = getEngine();
  const key = where && id ? stableJson([where.source, where.account, where.type, id, properties ?? null]) : '';
  const watch = useMemo(() => (where && id ? engine.watch(where, [id], properties) : null), [engine, key]);
  useLayoutEffect(() => () => watch?.close(), [watch]);
  const record = where && id ? engine.record<T>(where, id).value : undefined;
  return { record, ...(watch ? watch.state.value : IDLE_WATCH) };
}

/** A row of a query: the record as the query loaded it (no extra loading). */
export function useRow<T extends DataRecord = DataRecord>(where: Where, id: string | undefined): T | null | undefined {
  const engine = getEngine();
  return id ? engine.record<T>(where, id).value : undefined;
}
