// What lib/refs needs from the page, handed over by the shell at start
// (web/src/shell/refs.ts): the engine's HTTP client, who is signed in, and how
// to load the sections' RefKindDefs. lib may not import the engine or the
// shell, so they come in here. Tests call configureRefs() with fakes.
import type { RefKind, RefKindDef } from '@contracts/refs';
import type { MessageKey } from '@contracts/ui';

/** The part of the engine's Http that references use. */
export interface RefsHttp {
  get<T = unknown>(url: string, options?: { readonly query?: Readonly<Record<string, string | number | boolean | undefined>>; readonly signal?: AbortSignal }): Promise<T>;
  post<T = unknown>(url: string, json?: unknown, options?: { readonly signal?: AbortSignal }): Promise<T>;
  del<T = unknown>(url: string, options?: { readonly signal?: AbortSignal }): Promise<T>;
}

export interface RefsConfig {
  readonly http?: RefsHttp | null;
  /** Who is signed in: answers are kept per person. */
  readonly user?: string | null;
  /** Every RefKindDef of the sections this person may use. */
  readonly loadKinds?: (() => Promise<readonly RefKindDef[]>) | null;
  /** Kinds whose section is turned off for this person, with that section's title ("Lists"). */
  readonly offKinds?: (() => Promise<ReadonlyMap<RefKind, MessageKey>>) | null;
}

interface State {
  http: RefsHttp | null;
  user: string | null;
  loadKinds: (() => Promise<readonly RefKindDef[]>) | null;
  offKinds: (() => Promise<ReadonlyMap<RefKind, MessageKey>>) | null;
}

const state: State = { http: null, user: null, loadKinds: null, offKinds: null };
const listeners = new Set<(changed: ReadonlySet<keyof State>) => void>();

/** Hand over (or replace) what lib/refs needs. Fields left out stay as they were. */
export function configureRefs(config: RefsConfig): void {
  const changed = new Set<keyof State>();
  for (const key of Object.keys(config) as (keyof RefsConfig)[]) {
    const value = config[key] ?? null;
    if (state[key] === value) continue;
    (state as unknown as Record<string, unknown>)[key] = value;
    changed.add(key);
  }
  if (changed.size) for (const listener of [...listeners]) listener(changed);
}

/** Told which parts changed after each configureRefs(). Returns the unsubscribe. */
export function onRefsConfig(listener: (changed: ReadonlySet<keyof State>) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export class RefsUnavailable extends Error {
  readonly code = 'offline';
  constructor() {
    super('References are not available on this page.');
    this.name = 'RefsUnavailable';
  }
}

/** The HTTP client, or a RefsUnavailable error (no engine on this page). */
export function refsHttp(): RefsHttp {
  if (!state.http) throw new RefsUnavailable();
  return state.http;
}

export function refsUser(): string | null {
  return state.user;
}

export function refsKindLoader(): (() => Promise<readonly RefKindDef[]>) | null {
  return state.loadKinds;
}

export function refsOffLoader(): (() => Promise<ReadonlyMap<RefKind, MessageKey>>) | null {
  return state.offKinds;
}

/** Whether an error means "no connection" (the engine's 'offline', or the browser says so). */
export function isOffline(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'offline' || code === 'timeout') return true;
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}
