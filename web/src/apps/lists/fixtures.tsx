// Tests only: a small in-memory stand-in for aird/next/lists (the engine
// routes get, query, changes, queryChanges, set, plus find and nudge), the
// '@shell' stand-ins and the screen rendered with the dialog and toast hosts.
// Test files make the FakeJmap (only *.test.tsx files may import
// '@engine/testing') and hand it to serveLists().
import { configure, render } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import { DialogHost } from '@kit/dialog';
import { Toaster } from '@kit/toast';
import type * as ShellApi from '@shell';

// The screen's data arrives through the engine in several requests, which can
// take a few seconds on a busy (shared) machine.
configure({ asyncUtilTimeout: 4000 });
vi.setConfig({ testTimeout: 15_000 });

type Rec = Record<string, unknown> & { id: string };
interface Store {
  readonly records: Map<string, Rec>;
  state: number;
  readonly log: { readonly state: number; readonly ids: readonly string[] }[];
}

/** What a FakeJmap offers that the stand-in needs. */
export interface RouteHost {
  route(method: string, path: string, handler: (request: { readonly url: URL; readonly body: unknown; readonly headers: Headers }) => unknown): void;
}

export interface SetCall {
  readonly type: string;
  readonly account: string;
  readonly create?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly update?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly destroy?: readonly string[];
  readonly sentAt?: number;
}

const NOW = '2026-12-10T09:00:00+00:00';

export function listRecord(id: string, title: string, extra: Record<string, unknown> = {}): Rec {
  return {
    id,
    title,
    notes: '',
    kind: 'todo',
    visibility: 'private',
    organizer: 'ana',
    mine: true,
    readOnly: false,
    allowForward: false,
    canEdit: true,
    mayShare: true,
    groupId: null,
    participants: [],
    shareCount: 0,
    itemShareCount: 0,
    progress: { done: 0, total: 0 },
    active: true,
    nextDue: null,
    itemCount: 0,
    eventCount: 0,
    tags: [],
    tagIds: [],
    slug: id,
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  };
}

export function itemRecord(listId: string, id: string, text: string, order: string, extra: Record<string, unknown> = {}): Rec {
  return {
    id,
    listId,
    kind: 'checkbox',
    text,
    done: false,
    depth: 0,
    order,
    collapsed: false,
    labels: [],
    notes: '',
    dueAt: null,
    remindAt: null,
    members: [],
    eventCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  };
}

const text = (value: unknown) => (typeof value === 'string' ? value : '');

function byText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** What the server keeps of a change: everything but the edit time. */
function stored(props: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(props).filter(([key]) => key !== 'editedAt'));
}

export class FakeLists {
  readonly #stores = new Map<string, Store>();
  /** Every set request, in order. */
  readonly sets: SetCall[] = [];
  /** How many query and queryChanges requests came in. */
  queried = 0;
  /** What `queried` was when the last set request came in. */
  queriedAtSet = 0;
  #next = 1;
  /** Items made while lagging: kept, but left out of query answers (a list that hasn't caught up yet). */
  readonly #lagged = new Set<string>();
  #lagging = false;

  /** From now on, query answers leave out the items set requests make, until `catchUp`. */
  lag(): void {
    this.#lagging = true;
  }

  /** Query answers list the items left out again. */
  catchUp(): void {
    this.#lagging = false;
    const ids = [...this.#lagged];
    this.#lagged.clear();
    for (const store of this.#stores.values()) this.#bump(store, ids.filter((id) => store.records.has(id)));
  }

  #store(type: string, account: string): Store {
    const key = `${type}\n${account}`;
    let store = this.#stores.get(key);
    if (!store) {
      store = { records: new Map(), state: 1, log: [] };
      this.#stores.set(key, store);
    }
    return store;
  }

  put(type: string, account: string, records: readonly Rec[]): void {
    const store = this.#store(type, account);
    for (const record of records) store.records.set(record.id, { ...record });
    this.#bump(store, records.map((record) => record.id));
  }

  get(type: string, account: string, id: string): Rec | undefined {
    return this.#store(type, account).records.get(id);
  }

  all(type: string, account: string): Rec[] {
    return this.#sorted(type, this.#store(type, account));
  }

  #bump(store: Store, ids: readonly string[]): void {
    if (!ids.length) return;
    store.state += 1;
    store.log.push({ state: store.state, ids });
  }

  #sorted(type: string, store: Store): Rec[] {
    const rows = [...store.records.values()];
    if (type === 'ListItem') return rows.sort((a, b) => byText(text(a['order']), text(b['order'])) || byText(a.id, b.id));
    if (type === 'ListGroup') return rows.sort((a, b) => Number(a['sortOrder'] ?? 0) - Number(b['sortOrder'] ?? 0));
    return rows.sort((a, b) => text(b['updatedAt']).localeCompare(text(a['updatedAt'])) || text(a['title']).localeCompare(text(b['title'])));
  }

  #listed(type: string, store: Store): Rec[] {
    return this.#sorted(type, store).filter((row) => !this.#lagged.has(row.id));
  }

  #changed(store: Store, since: string): string[] | null {
    const from = Number(since);
    if (!Number.isFinite(from) || from > store.state) return null;
    return [...new Set(store.log.filter((entry) => entry.state > from).flatMap((entry) => entry.ids))];
  }

  serve(server: RouteHost): void {
    const body = (raw: unknown) => (typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {});
    server.route('POST', '/api/next/lists/get', ({ body: raw }) => {
      const request = body(raw);
      const store = this.#store(text(request['type']), text(request['account']));
      const ids = Array.isArray(request['ids']) ? (request['ids'] as string[]) : [...store.records.keys()];
      return { list: ids.flatMap((id) => (store.records.has(id) ? [store.records.get(id)] : [])), notFound: ids.filter((id) => !store.records.has(id)), state: String(store.state) };
    });
    server.route('POST', '/api/next/lists/query', ({ body: raw }) => {
      const request = body(raw);
      const type = text(request['type']);
      const store = this.#store(type, text(request['account']));
      this.queried += 1;
      const rows = this.#listed(type, store);
      const position = Number(request['position'] ?? 0);
      const limit = Number(request['limit'] ?? rows.length);
      const page = rows.slice(position, position + limit);
      return {
        ids: page.map((row) => row.id),
        position,
        total: rows.length,
        queryState: String(store.state),
        canCalculateChanges: true,
        ...(request['withRecords'] ? { records: { list: page, notFound: [], state: String(store.state) } } : {}),
      };
    });
    server.route('POST', '/api/next/lists/changes', ({ body: raw }) => {
      const request = body(raw);
      const store = this.#store(text(request['type']), text(request['account']));
      const changed = this.#changed(store, text(request['sinceState']));
      if (!changed) return { cannotCalculateChanges: true, newState: String(store.state) };
      return {
        oldState: text(request['sinceState']),
        newState: String(store.state),
        created: [],
        updated: changed.filter((id) => store.records.has(id)),
        destroyed: changed.filter((id) => !store.records.has(id)),
      };
    });
    server.route('POST', '/api/next/lists/queryChanges', ({ body: raw }) => {
      const request = body(raw);
      const type = text(request['type']);
      const store = this.#store(type, text(request['account']));
      const changed = this.#changed(store, text(request['sinceQueryState']));
      this.queried += 1;
      if (!changed) return { cannotCalculateChanges: true, newQueryState: String(store.state) };
      const rows = this.#listed(type, store);
      const moved = new Set(changed);
      return {
        newQueryState: String(store.state),
        total: rows.length,
        removed: changed,
        added: rows.flatMap((row, index) => (moved.has(row.id) ? [{ id: row.id, index }] : [])),
      };
    });
    server.route('POST', '/api/next/lists/set', ({ body: raw }) => this.#set(body(raw) as unknown as SetCall));
    server.route('POST', '/api/next/lists/nudge', () => ({ nudged: [] }));
    server.route('GET', '/api/next/lists/find', ({ url }) => {
      const item = url.searchParams.get('item') ?? '';
      for (const [key, store] of this.#stores) {
        const [type, account] = key.split('\n');
        if (type === 'ListItem' && store.records.has(item)) return { listId: account, itemId: item };
      }
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- FakeJmap answers with a thrown Response as is
      throw new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
    });
  }

  #made(type: string, account: string, cid: string, fields: Record<string, unknown>): Rec {
    if (type === 'ListItem') return itemRecord(account, text(fields['id']) || cid, text(fields['text']), text(fields['order']) || 'P', fields);
    const id = `${type === 'List' ? 'L' : 'G'}${100 + this.#next++}`;
    if (type === 'List') return listRecord(id, text(fields['title']), fields);
    return { id, name: text(fields['name']), owner: 'ana', mine: true, sortOrder: 0, position: 0, participants: [], ...fields };
  }

  #set(request: SetCall) {
    this.sets.push(request);
    this.queriedAtSet = this.queried;
    const { type, account } = request;
    const store = this.#store(type, account);
    const created: Record<string, Rec> = {};
    const updated: Record<string, null> = {};
    const destroyed: string[] = [];
    const touched: string[] = [];
    const oldState = String(store.state);
    for (const [cid, props] of Object.entries(request.create ?? {})) {
      const record = this.#made(type, account, cid, stored(props));
      store.records.set(record.id, record);
      if (this.#lagging) this.#lagged.add(record.id);
      created[cid] = record;
      touched.push(record.id);
    }
    for (const [id, patch] of Object.entries(request.update ?? {})) {
      const before = store.records.get(id);
      if (!before) continue;
      store.records.set(id, { ...before, ...stored(patch), updatedAt: '2026-12-10T09:30:00+00:00' });
      updated[id] = null;
      touched.push(id);
    }
    for (const id of request.destroy ?? []) {
      if (store.records.delete(id)) {
        destroyed.push(id);
        touched.push(id);
      }
    }
    this.#bump(store, touched);
    return { oldState, newState: String(store.state), created, updated, destroyed, notCreated: {}, notUpdated: {}, notDestroyed: {} };
  }
}

/**
 * ana's lists: "Groceries" (L1, hers, in her group "Home") with Milk, Bread
 * and Rye under Bread; "Team plan" (L2, ben's, read-only for her) with one line.
 */
export function seedLists(lists: FakeLists): void {
  lists.put('ListGroup', 'me', [{ id: 'G1', name: 'Home', owner: 'ana', mine: true, sortOrder: 0, position: 0, participants: [] }]);
  lists.put('List', 'me', [
    listRecord('L1', 'Groceries', { groupId: 'G1', progress: { done: 0, total: 3 }, itemCount: 3 }),
    listRecord('L2', 'Team plan', { organizer: 'ben', mine: false, canEdit: false, readOnly: true, participants: ['ana'], updatedAt: '2026-12-09T09:00:00+00:00', itemCount: 1 }),
  ]);
  lists.put('ListItem', 'L1', [itemRecord('L1', 'i1', 'Milk', 'a'), itemRecord('L1', 'i2', 'Bread', 'b'), itemRecord('L1', 'i3', 'Rye', 'c', { depth: 1 })]);
  lists.put('ListItem', 'L2', [itemRecord('L2', 'j1', 'Agenda', 'a', { kind: 'bullet', listId: 'L2' })]);
}

/** Where the screen navigated, and the hook that moves the rendered screen there. */
export const nav = { to: null as ((url: string) => void) | null, urls: [] as string[] };

const settings = new Map<string, unknown>();

/** The flags /api/me reports in tests (set `planner: true` for the Planner's parts; tests reset it). */
export const testFlags: Record<string, boolean> = {};
/** Plugins on besides Lists (tests set and clear them). */
export const testPlugins: Record<string, boolean> = {};

/** '@shell' with navigation recorded, settings kept in memory and ana signed in. */
export function mockShell(real: typeof ShellApi): typeof ShellApi {
  return {
    ...real,
    navigate: (url: string) => {
      nav.urls.push(url);
      nav.to?.(url);
    },
    useSetting: <T,>(key: string): [T, (value: T) => void] => {
      const [value, setValue] = useState<T>(settings.get(key) as T);
      return [
        value,
        (next: T) => {
          settings.set(key, next);
          setValue(next);
        },
      ];
    },
    useMe: (): Me => ({
      user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false },
      plugins: { lists: true, ...testPlugins },
      flags: { ...testFlags },
      mail: { primary: 'ana@example.com', shared: [] },
      build: 'test',
    }),
  };
}

async function screenModule() {
  const { default: manifest } = await import('./manifest');
  const route = manifest.routes[0];
  if (!route) throw new Error('no route');
  return (await route.load()).default;
}

type Screen = Awaited<ReturnType<typeof screenModule>>;

/** Load the screen's code once up front (in beforeAll), so the first test's waits don't time out on it. */
export async function warmUp(): Promise<void> {
  await screenModule();
}

function Routed({ Screen, initial }: Readonly<{ Screen: Screen; initial: Record<string, string> }>) {
  const [query, setQuery] = useState(initial);
  nav.to = (url) => setQuery(Object.fromEntries(new URL(url, 'http://aird.test').searchParams));
  return <Screen params={{}} query={query} />;
}

/** The screen at `initial` (its query), with the dialog and toast hosts. Start the engine first. */
export async function renderScreen(initial: Record<string, string>) {
  const Screen = await screenModule();
  settings.clear();
  return render(
    <>
      <Routed Screen={Screen} initial={initial} />
      <DialogHost />
      <Toaster />
    </>,
  );
}

// --------------------------------------------------------------------------- who changed what

function refuse(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), { status, headers: { 'Content-Type': 'application/json' } });
}

/**
 * A stand-in for GET /api/next/lists/activity, POST /api/next/lists/seen and
 * GET /api/next/lists/unread. A list without a reply answers 404, like a
 * server without the feature.
 */
export class FakeActivity {
  /** Activity replies by list id (change them to answer differently from then on). */
  readonly replies = new Map<string, Record<string, unknown>>();
  unread: Record<string, unknown> = { total: 0, lists: [] };
  /** Every call, in order: 'activity:L1', 'seen:L1', 'unread'. */
  readonly calls: string[] = [];

  serve(server: RouteHost): void {
    server.route('GET', '/api/next/lists/activity', ({ url }) => {
      const id = url.searchParams.get('list') ?? '';
      this.calls.push(`activity:${id}`);
      const reply = this.replies.get(id);
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- FakeJmap answers with a thrown Response as is
      if (!reply) throw refuse(404, 'not_found');
      return reply;
    });
    server.route('POST', '/api/next/lists/seen', ({ body, headers }) => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- as above
      if (!headers.get('X-XSRFToken')) throw refuse(403, 'xsrf_stale');
      const id = typeof body === 'object' && body !== null ? String((body as Record<string, unknown>)['listId']) : '';
      this.calls.push(`seen:${id}`);
      return { seenAt: Date.now(), unread: { total: 0 } };
    });
    server.route('GET', '/api/next/lists/unread', () => {
      this.calls.push('unread');
      return this.unread;
    });
  }

  count(call: string): number {
    return this.calls.filter((entry) => entry === call).length;
  }
}

/** The page's chat socket (chat-ws.js) as the live listeners see it: push() sends a frame to them. */
export function fakeChatSocket() {
  const listeners = new Set<(message: unknown) => void>();
  const host = globalThis as { AirdChatWS?: unknown };
  host.AirdChatWS = {
    connect: () => undefined,
    reconnect: () => undefined,
    wake: () => undefined,
    whenOpen: () => Promise.resolve(true),
    send: () => true,
    isOpen: () => true,
    subscribe(listener: (message: unknown) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    push(frame: Record<string, unknown>) {
      for (const listener of [...listeners]) listener(frame);
    },
    get listening() {
      return listeners.size;
    },
    remove() {
      delete host.AirdChatWS;
      listeners.clear();
    },
  };
}

/** IntersectionObserver for tests: showAll() reports every watched element as on screen. */
export class FakeObserver {
  static readonly all: FakeObserver[] = [];
  readonly targets = new Set<Element>();
  readonly #callback: (entries: { target: Element; isIntersecting: boolean }[], observer: FakeObserver) => void;

  constructor(callback: (entries: { target: Element; isIntersecting: boolean }[], observer: FakeObserver) => void) {
    this.#callback = callback;
    FakeObserver.all.push(this);
  }

  observe(target: Element): void {
    this.targets.add(target);
  }

  unobserve(target: Element): void {
    this.targets.delete(target);
  }

  disconnect(): void {
    this.targets.clear();
  }

  takeRecords(): [] {
    return [];
  }

  static showAll(): void {
    for (const observer of FakeObserver.all) {
      const entries = [...observer.targets].map((target) => ({ target, isIntersecting: true }));
      if (entries.length) observer.#callback(entries, observer);
    }
  }
}
