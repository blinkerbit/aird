// Tests only: a fake of the Notifications API (docs/blinks-notifications-api.md)
// standing in for getEngine().http. It keeps items, read state and muted
// groups, filters and pages like the server, and records every request.
//
// Section tests can't start the real test engine, so each test file mocks getEngine():
//   const engine = vi.hoisted(() => ({ http: null as Http | null, watch: () => ({ close() {} }) }));
//   vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof Engine>()), getEngine: () => engine }));
import type { Http, RequestOptions } from '@engine';
import { EngineError } from '@engine';

export interface RawNotification {
  id: string;
  kind: string;
  group: string;
  actors: { username: string; name: string }[];
  actorCount: number;
  count: number;
  title: string;
  body: string;
  url: string;
  createdAt: number;
  updatedAt: number;
  readAt: number | null;
  /** End-to-end items only: the sealed text (docs/e2ee-format.md §8). */
  e2e?: { v: 1; space: string; e: number; iv: string; ct: string };
}

export interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly body: unknown;
}

const BASE = '/api/next/notifications';

const FILTER_KINDS: Readonly<Record<string, (kind: string) => boolean>> = {
  all: () => true,
  mentions: (kind) => kind === 'mention',
  lists: (kind) => kind.startsWith('list.'),
  meetings: (kind) => kind.startsWith('meet.') || kind.startsWith('call.'),
  calendar: (kind) => kind === 'booking' || kind.startsWith('calendar.'),
};

let made = 0;

/** An item as the server sends it; `at` is its last update. */
export function notification(fields: Partial<RawNotification> & { at?: number }): RawNotification {
  made += 1;
  const at = fields.at ?? Date.now();
  return {
    id: `n_${made}`,
    kind: 'list.changes',
    group: `list:${made}`,
    actors: [{ username: 'asha', name: 'Asha Rao' }],
    actorCount: 1,
    count: 1,
    title: `Item ${made}`,
    body: '',
    url: `/lists?id=${made}`,
    createdAt: at,
    updatedAt: at,
    readAt: null,
    ...fields,
  };
}

export class FakeNotifications {
  items: RawNotification[] = [];
  muted = new Set<string>();
  /** Items per page, whatever the client asks (to test paging with few items). */
  pageSize: number | null = null;
  readonly requests: SeenRequest[] = [];
  readonly #failures: EngineError[] = [];

  constructor(items: RawNotification[] = []) {
    this.items = items;
  }

  get unread(): number {
    return this.items.filter((item) => item.readAt === null).length;
  }

  /** The next request fails with this status. */
  failNext(status = 500): void {
    this.#failures.push(new EngineError({ code: status >= 500 ? 'internal' : 'bad_request', status, message: 'refused' }));
  }

  writes(): { path: string; body: unknown }[] {
    return this.requests.filter((request) => request.method === 'POST').map(({ path, body }) => ({ path, body }));
  }

  readonly http: Http = {
    request: (url, options) => this.#handle(options?.method ?? 'GET', url, options) as never,
    get: (url, options) => this.#handle('GET', url, options) as never,
    post: (url, json, options) => this.#handle('POST', url, { ...options, json }) as never,
    put: (url, json, options) => this.#handle('PUT', url, { ...options, json }) as never,
    patch: (url, json, options) => this.#handle('PATCH', url, { ...options, json }) as never,
    del: (url, options) => this.#handle('DELETE', url, options) as never,
    xsrf: () => 'test-xsrf',
  };

  async #handle(method: string, url: string, options: RequestOptions = {}): Promise<unknown> {
    await Promise.resolve();
    const target = new URL(url, 'http://aird.test');
    const query: Record<string, string> = Object.fromEntries(target.searchParams);
    for (const [key, value] of Object.entries(options.query ?? {})) if (value !== undefined) query[key] = String(value);
    const body = options.json === undefined ? undefined : (JSON.parse(JSON.stringify(options.json)) as unknown);
    this.requests.push({ method, path: target.pathname, query, body });
    const failure = this.#failures.shift();
    if (failure) throw failure;
    return this.#answer(method, target.pathname, query, body);
  }

  #answer(method: string, path: string, query: Readonly<Record<string, string>>, body: unknown): unknown {
    const route = `${method} ${path}`;
    if (route === `GET ${BASE}`) return this.#page(query);
    if (route === `GET ${BASE}/unread`) return { unread: this.unread };
    if (route === `GET ${BASE}/muted`) return { groups: [...this.muted] };
    if (route === `POST ${BASE}/read`) return this.#read(body ?? {});
    if (route === `POST ${BASE}/mute`) return this.#mute(body as { group: string; muted: boolean });
    throw new EngineError({ code: 'not_found', status: 404, message: `no route ${route}` });
  }

  #read(ask: { ids?: string[]; group?: string; all?: boolean }): unknown {
    const now = Date.now();
    const wanted = (item: RawNotification) => ask.all === true || ask.ids?.includes(item.id) === true || (!!ask.group && item.group === ask.group);
    for (const item of this.items) if (item.readAt === null && wanted(item)) item.readAt = now;
    return { unread: this.unread };
  }

  #mute(ask: { group: string; muted: boolean }): unknown {
    if (ask.muted) this.muted.add(ask.group);
    else this.muted.delete(ask.group);
    return { groups: [...this.muted] };
  }

  #page(query: Readonly<Record<string, string>>): unknown {
    const keep = FILTER_KINDS[query['filter'] ?? 'all'] ?? FILTER_KINDS['all'];
    const all = this.items.filter((item) => keep?.(item.kind)).sort((a, b) => b.updatedAt - a.updatedAt);
    const from = query['before'] ? Number(query['before'].slice(1)) : 0;
    const size = this.pageSize ?? Number(query['limit'] ?? 50);
    const items = all.slice(from, from + size);
    const end = from + items.length;
    return { items, unread: this.unread, next: end < all.length ? `c${end}` : null };
  }
}
