// What each token is for the person looking: one POST /api/refs/resolve per
// frame for every chip on screen, answers kept for a minute per person, and
// refreshed by live updates (topic 'refs', and each section's own topics
// through invalidateRefs(kind)).
//
//   const [entry] = useResolved([token]);       // in a component; re-renders as answers come
//   entry.value?.title, entry.loading, entry.offline
//   const items = await resolveNow(tokens);      // outside components
//   invalidateRefs('list');                      // lists changed: look again
import { signal, type Signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import type { RefKind, RefToken, ResolvedRef } from '@contracts/refs';
import { isOffline, onRefsConfig, refsHttp, refsUser } from './config';
import { refKey, uniqueTokens } from './parse';

/** How long an answer counts as current. */
export const RESOLVE_TTL_MS = 60_000;
/** Most tokens per request (the server's limit). */
export const RESOLVE_BATCH = 200;
/** A frame, or this long when frames don't run (a hidden tab). */
const FLUSH_MS = 32;

export interface RefEntry {
  /** The last answer, kept while a newer one loads, and offline. */
  readonly value: ResolvedRef | null;
  /** When `value` came (0: never, or invalidated). */
  readonly at: number;
  readonly loading: boolean;
  /** The last try found no connection. */
  readonly offline: boolean;
  /** The last try failed otherwise. */
  readonly failed: boolean;
}

const EMPTY: RefEntry = { value: null, at: 0, loading: false, offline: false, failed: false };

const entries = new Map<string, Signal<RefEntry>>();
const tokens = new Map<string, RefToken>();
/** How many mounted components show each key. */
const shown = new Map<string, number>();
const waiters = new Map<string, Array<() => void>>();
const queue = new Set<string>();
let scheduled = false;
/** Whose answers the cache holds. */
let cacheUser: string | null = null;
let generation = 0;

function entrySignal(key: string): Signal<RefEntry> {
  let found = entries.get(key);
  if (!found) {
    found = signal<RefEntry>(EMPTY);
    entries.set(key, found);
  }
  return found;
}

function remember(token: RefToken): string {
  const key = refKey(token);
  if (!tokens.has(key)) tokens.set(key, { kind: token.kind, name: token.name });
  return key;
}

function isCurrent(entry: RefEntry, now = Date.now()): boolean {
  return entry.value !== null && entry.at > 0 && now - entry.at < RESOLVE_TTL_MS;
}

function settle(key: string): void {
  const list = waiters.get(key);
  if (!list) return;
  waiters.delete(key);
  for (const done of list) done();
}

function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  let ran = false;
  const run = () => {
    if (ran) return;
    ran = true;
    scheduled = false;
    void flush();
  };
  if (typeof globalThis.requestAnimationFrame === 'function') globalThis.requestAnimationFrame(run);
  setTimeout(run, FLUSH_MS);
}

/** The cache belongs to whoever is signed in now; a different person starts empty. */
function checkUser(): void {
  const user = refsUser();
  if (user === cacheUser) return;
  cacheUser = user;
  generation += 1;
  for (const [key, entry] of entries) {
    entry.value = EMPTY;
    if ((shown.get(key) ?? 0) > 0) queue.add(key);
  }
  if (queue.size) schedule();
}

onRefsConfig((changed) => {
  if (changed.has('user')) checkUser();
  if (changed.has('http')) invalidateRefs();
});

if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('online', () => invalidateRefs());
}

function hiddenFor(token: RefToken): ResolvedRef {
  return { kind: token.kind, name: token.name, state: 'hidden', canOpen: false, title: '' };
}

function isResolved(value: unknown): value is ResolvedRef {
  const item = value as Partial<ResolvedRef> | null;
  return !!item && typeof item.kind === 'string' && typeof item.name === 'string' && typeof item.state === 'string';
}

/** Whether an answer is for this token: the same name, and its kind or (an old sign's fallback) `via`. */
function answers(item: ResolvedRef, token: RefToken): boolean {
  return item.name === token.name && (item.kind === token.kind || item.via === token.kind);
}

/**
 * The server answers one item per token, in order; a fallback answer has the
 * kind it resolved to and `via` the kind asked. Anything missing is hidden.
 */
function answerFor(token: RefToken, items: readonly unknown[], index: number): ResolvedRef {
  const inPlace = items[index];
  const found = isResolved(inPlace) && answers(inPlace, token) ? inPlace : items.find((item): item is ResolvedRef => isResolved(item) && answers(item, token));
  return found ? { ...found, title: found.title ?? '' } : hiddenFor(token);
}

async function fetchChunk(keys: readonly string[], asked: number): Promise<void> {
  const list = keys.flatMap((key) => {
    const token = tokens.get(key);
    return token ? [token] : [];
  });
  try {
    const answer = await refsHttp().post<{ items?: unknown[] }>('/api/refs/resolve', { tokens: list });
    if (asked !== generation) return;
    const now = Date.now();
    const items = answer.items ?? [];
    list.forEach((token, index) => {
      entrySignal(refKey(token)).value = { value: answerFor(token, items, index), at: now, loading: false, offline: false, failed: false };
    });
  } catch (error) {
    if (asked !== generation) return;
    const offline = isOffline(error);
    for (const key of keys) {
      const entry = entrySignal(key);
      entry.value = { ...entry.peek(), loading: false, offline, failed: !offline };
    }
  } finally {
    for (const key of keys) settle(key);
  }
}

async function flush(): Promise<void> {
  checkUser();
  const keys = [...queue];
  queue.clear();
  if (!keys.length) return;
  for (const key of keys) {
    const entry = entrySignal(key);
    entry.value = { ...entry.peek(), loading: true };
  }
  const asked = generation;
  const chunks: string[][] = [];
  for (let at = 0; at < keys.length; at += RESOLVE_BATCH) chunks.push(keys.slice(at, at + RESOLVE_BATCH));
  await Promise.all(chunks.map((chunk) => fetchChunk(chunk, asked)));
}

/** Ask for any of these that aren't current (or all of them, with force). Answers come through the signals. */
export function ensureResolved(list: readonly RefToken[], force = false): void {
  checkUser();
  const now = Date.now();
  for (const token of list) {
    const key = remember(token);
    const entry = entrySignal(key).peek();
    if (entry.loading || queue.has(key)) continue;
    if (force || !isCurrent(entry, now)) queue.add(key);
  }
  if (queue.size) schedule();
}

/** The current entry for a token (reading it in a component subscribes to it). */
export function refEntry(token: RefToken): RefEntry {
  return entrySignal(remember(token)).value;
}

/** The entry without subscribing. */
export function peekRefEntry(token: RefToken): RefEntry {
  return entrySignal(remember(token)).peek();
}

/** What the tokens are, in the same order. Waits for one request (batched with others asked this frame). */
export async function resolveNow(list: readonly RefToken[], options: { readonly force?: boolean } = {}): Promise<readonly ResolvedRef[]> {
  checkUser();
  const wanted = uniqueTokens(list);
  const now = Date.now();
  const pending = wanted.filter((token) => options.force || !isCurrent(peekRefEntry(token), now));
  if (pending.length) {
    const waits = pending.map(
      (token) =>
        new Promise<void>((done) => {
          const key = remember(token);
          const list2 = waiters.get(key) ?? [];
          list2.push(done);
          waiters.set(key, list2);
        }),
    );
    ensureResolved(pending, options.force);
    // Already loading (asked this frame by a chip): its answer settles the waiter.
    await Promise.all(waits);
  }
  return list.map((token) => {
    const entry = peekRefEntry(token);
    if (entry.value) return entry.value;
    throw Object.assign(new Error(entry.offline ? 'offline' : 'failed'), { code: entry.offline ? 'offline' : 'internal' });
  });
}

/**
 * The entries for these tokens, kept current while the component is shown.
 * Ask once per frame for all chips together.
 */
export function useResolved(list: readonly RefToken[]): readonly RefEntry[] {
  const keys = list.map((token) => remember(token));
  const joined = keys.join('\n');
  useEffect(() => {
    for (const key of keys) shown.set(key, (shown.get(key) ?? 0) + 1);
    ensureResolved(list);
    return () => {
      for (const key of keys) {
        const left = (shown.get(key) ?? 1) - 1;
        if (left > 0) shown.set(key, left);
        else shown.delete(key);
      }
    };
    // `joined` names the tokens.
  }, [joined]);
  return keys.map((key) => entrySignal(key).value);
}

/** One token's entry (null token: an empty entry). */
export function useResolvedRef(token: RefToken | null): RefEntry {
  const [entry] = useResolved(token ? [token] : []);
  return entry ?? EMPTY;
}

/**
 * Something changed: answers for this kind (or all) are out of date. Chips on
 * screen ask again at once; the rest when next shown.
 */
export function invalidateRefs(kind?: RefKind): void {
  for (const [key, entry] of entries) {
    if (kind && !key.startsWith(`${kind}:`)) continue;
    const now = entry.peek();
    if (now.at) entry.value = { ...now, at: 0 };
    if ((shown.get(key) ?? 0) > 0 && !now.loading) queue.add(key);
  }
  if (queue.size) schedule();
}

/** Answers a screen already has (a chat card's title): shown at once, current for a minute. */
export function primeRefs(items: readonly ResolvedRef[]): void {
  checkUser();
  const now = Date.now();
  for (const item of items) {
    const key = remember(item);
    entrySignal(key).value = { value: item, at: now, loading: false, offline: false, failed: false };
  }
}

/**
 * A live_state frame's `changed` on topic 'refs': the kinds named in it (as
 * keys, or a `kinds` list) are out of date, or every kind when it names none.
 */
export function refsChanged(changed: Readonly<Record<string, unknown>> | null | undefined): void {
  const named = new Set<RefKind>();
  const known = new Set<string>(['person', 'group', 'tag', 'list', 'line', 'poll', 'meet', 'mail', 'event', 'file', 'contact']);
  for (const key of Object.keys(changed ?? {})) if (known.has(key)) named.add(key as RefKind);
  const kinds = (changed as { kinds?: unknown } | null | undefined)?.kinds;
  if (Array.isArray(kinds)) for (const kind of kinds) if (typeof kind === 'string' && known.has(kind)) named.add(kind as RefKind);
  if (!named.size) invalidateRefs();
  else for (const kind of named) invalidateRefs(kind);
}

/** Tests: forget everything. */
export function resetRefCache(): void {
  for (const entry of entries.values()) entry.value = EMPTY;
  entries.clear();
  tokens.clear();
  shown.clear();
  queue.clear();
  for (const key of [...waiters.keys()]) settle(key);
  scheduled = false;
  cacheUser = refsUser();
  generation += 1;
}
