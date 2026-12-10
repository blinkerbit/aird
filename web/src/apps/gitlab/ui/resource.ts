// One loader for everything the page reads. Answers are kept by key while
// the tab is open, so switching tabs or folders shows what was read before at
// once (and reads it again in the background when it is older than `freshMs`).
// Answers for an old key, or after the screen went away, are dropped.
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';

export type ResourceStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface Resource<T> {
  readonly status: ResourceStatus;
  /** The last good answer, kept while a reload runs or after one failed. */
  readonly data: T | undefined;
  /** Why the last read failed (null after a good one). */
  readonly error: unknown;
  /** A read is running over data already shown. */
  readonly refreshing: boolean;
  /** Read again now, keeping what is shown meanwhile. False when that failed (or was overtaken). */
  readonly reload: () => Promise<boolean>;
  /** Show this answer (after a change) without asking the server. */
  readonly set: (data: T) => void;
  /** Change what is shown (nothing while there is no answer yet), without asking the server. */
  readonly update: (change: (data: T) => T) => void;
}

interface Kept {
  readonly value: unknown;
  readonly at: number;
}

const KEEP = 120;
const kept = new Map<string, Kept>();

function remember(key: string, value: unknown): void {
  kept.delete(key);
  kept.set(key, { value, at: Date.now() });
  if (kept.size > KEEP) {
    const oldest = kept.keys().next().value;
    if (oldest !== undefined) kept.delete(oldest);
  }
}

/** Forget answers whose key starts with one of `prefixes` (after a change made them wrong). */
export function forget(...prefixes: readonly string[]): void {
  for (const key of [...kept.keys()]) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) kept.delete(key);
  }
}

/** Tests only. */
export function forgetAll(): void {
  kept.clear();
}

interface State<T> {
  readonly key: string | null;
  readonly status: ResourceStatus;
  readonly data: T | undefined;
  readonly error: unknown;
  readonly refreshing: boolean;
}

function startState<T>(key: string | null): State<T> {
  if (key === null) return { key, status: 'idle', data: undefined, error: null, refreshing: false };
  const found = kept.get(key);
  if (found) return { key, status: 'ready', data: found.value as T, error: null, refreshing: false };
  return { key, status: 'loading', data: undefined, error: null, refreshing: false };
}

export interface ResourceOptions {
  /** Kept answers younger than this are shown without reading again. Default 0: always read again. */
  readonly freshMs?: number;
}

/**
 * Read `load` for `key` (null: nothing to read yet). `load` gets a signal that
 * aborts when the key changes or the screen goes away.
 */
export function useResource<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>, options: ResourceOptions = {}): Resource<T> {
  const [state, setState] = useState<State<T>>(() => startState<T>(key));
  const latest = useRef({ key, load, state });
  latest.current = { key, load, state };
  const running = useRef<AbortController | null>(null);
  const turn = useRef(0);
  /** A read dropped for a local change, and the read run in its place: whoever waited for the first gets the second's answer. */
  const restarts = useRef(new WeakMap<AbortController, Promise<boolean>>());

  const run = useCallback(async (forKey: string): Promise<boolean> => {
    running.current?.abort();
    const controller = new AbortController();
    running.current = controller;
    turn.current += 1;
    const mine = turn.current;
    const current = () => mine === turn.current && latest.current.key === forKey && !controller.signal.aborted;
    const overtaken = async () => {
      const again = restarts.current.get(controller);
      return again ? await again : false;
    };
    setState((now) => {
      if (now.key !== forKey) return now;
      return now.data === undefined ? { ...now, status: 'loading', error: null } : { ...now, refreshing: true };
    });
    try {
      const value = await latest.current.load(controller.signal);
      if (!current()) return await overtaken();
      remember(forKey, value);
      setState({ key: forKey, status: 'ready', data: value, error: null, refreshing: false });
      return true;
    } catch (error) {
      if (!current()) return await overtaken();
      setState((now) => {
        const keep = now.key === forKey ? now.data : undefined;
        return { key: forKey, status: keep === undefined ? 'error' : 'ready', data: keep, error, refreshing: false };
      });
      return false;
    } finally {
      // Nothing on its way any more (unless a newer read took its place).
      if (running.current === controller) running.current = null;
    }
  }, []);

  useEffect(() => {
    setState((now) => (now.key === key ? now : startState<T>(key)));
    if (key === null) {
      running.current?.abort();
      return;
    }
    const found = kept.get(key);
    if (!found || Date.now() - found.at >= (options.freshMs ?? 0)) void run(key);
    // A read for the key before would be dropped anyway (and mustn't be asked
    // again for this key by a change shown meanwhile).
    else running.current?.abort();
  }, [key]);

  useEffect(
    () => () => {
      turn.current += 1;
      running.current?.abort();
    },
    [],
  );

  const reload = useCallback((): Promise<boolean> => {
    const forKey = latest.current.key;
    return forKey === null ? Promise.resolve(false) : run(forKey);
  }, [run]);

  // What we were just told (our own change, or a pushed event) may be newer
  // than the answer of a read already on its way, which would undo it: that
  // read is dropped and asked again after the change is shown, so what it
  // would have brought (a resync after the socket was down) still arrives.
  // Returns what to call once the change is shown.
  const settleLocally = useCallback(
    (forKey: string): (() => void) => {
      const inFlight = running.current;
      turn.current += 1;
      if (!inFlight || inFlight.signal.aborted) return () => undefined;
      inFlight.abort();
      return () => {
        restarts.current.set(inFlight, run(forKey));
      };
    },
    [run],
  );

  const set = useCallback(
    (data: T) => {
      const forKey = latest.current.key;
      if (forKey === null) return;
      const again = settleLocally(forKey);
      remember(forKey, data);
      setState({ key: forKey, status: 'ready', data, error: null, refreshing: false });
      again();
    },
    [settleLocally],
  );

  const update = useCallback(
    (change: (data: T) => T) => {
      const forKey = latest.current.key;
      if (forKey === null) return;
      if (latest.current.state.key !== forKey || latest.current.state.data === undefined) {
        // Nothing shown yet: the read on its way may have left before the change; ask again.
        settleLocally(forKey)();
        return;
      }
      const again = settleLocally(forKey);
      setState((now) => {
        if (now.key !== forKey || now.data === undefined) return now;
        const data = change(now.data);
        remember(forKey, data);
        return { key: forKey, status: 'ready', data, error: null, refreshing: false };
      });
      again();
    },
    [settleLocally],
  );

  // A render with a new key before its effect ran: don't show the old key's data.
  const shown = state.key === key ? state : startState<T>(key);
  return { status: shown.status, data: shown.data, error: shown.error, refreshing: shown.refreshing, reload, set, update };
}

/** For a button: read again, and fail (so the button shows a cross) when that didn't work. */
export function retryOf(resource: Pick<Resource<unknown>, 'reload'>): () => Promise<void> {
  return async () => {
    if (!(await resource.reload())) throw new Error('Reading again did not work.');
  };
}
