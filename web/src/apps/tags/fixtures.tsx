// Test helpers for the Tags screen: an in-memory Tags server on the fake
// engine's HTTP routes, ana signed in, and the screen at an address.
import { configure, render } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import { DialogHost } from '@kit/dialog';
import { Toaster } from '@kit/toast';
import type * as ShellApi from '@shell';
import type { AbacItems, AutoRule, GroupChoice, GroupInfo, Items, MyTag, Overview, SharedTag } from './data/api';

configure({ asyncUtilTimeout: 4000 });
vi.setConfig({ testTimeout: 15_000 });

export interface Call {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly body: unknown;
}

interface FakeRequest {
  readonly method: string;
  readonly url: URL;
  readonly body: unknown;
}

/** The fake engine server's custom routes (FakeJmap.route). */
export interface RouteHost {
  route(method: string, path: string, handler: (request: FakeRequest) => unknown): void;
}

function refuse(status: number, error: string, detail = ''): never {
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- FakeJmap answers with a thrown Response as is
  throw new Response(JSON.stringify({ error, ...(detail ? { detail } : {}) }), { status, headers: { 'Content-Type': 'application/json' } });
}
const zero = { files: 0, polls: 0, lists: 0, meetings: 0 };
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export class FakeTags {
  tags: MyTag[] = [];
  shared: SharedTag[] = [];
  abac: { name: string; color: MyTag['color'] }[] = [];
  auto: AutoRule[] = [];
  groups: GroupChoice[] = [];
  readonly groupInfo = new Map<string, GroupInfo>();
  readonly items = new Map<number, Items>();
  readonly abacItems = new Map<string, AbacItems>();
  readonly calls: Call[] = [];
  #next = 10;

  overview(): Overview {
    return { tags: this.tags, shared: this.shared, abac: this.abac, auto: this.auto };
  }

  /** Group ids as the server answers them on a tag. */
  #groupsOf(value: unknown): GroupInfo[] {
    const ids = Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
    return ids.map((id) => this.groupInfo.get(id) ?? { id, kind: 'chat', name: id, members: 0, state: 'gone' });
  }

  #log({ method, url, body }: FakeRequest): void {
    this.calls.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
  }

  serve(server: RouteHost): void {
    server.route('GET', '/api/next/tags', (request) => (this.#log(request), this.overview()));
    server.route('POST', '/api/next/tags', (request) => {
      this.#log(request);
      const body = isObject(request.body) ? request.body : {};
      const name = typeof body['name'] === 'string' ? body['name'] : '';
      if (this.tags.some((tag) => tag.name.toLowerCase() === name.toLowerCase())) refuse(409, 'conflict', 'name');
      const tag: MyTag = {
        id: this.#next++,
        name,
        color: (body['color'] as MyTag['color'] | undefined) ?? 'indigo',
        people: (body['people'] as string[] | undefined) ?? [],
        groups: this.#groupsOf(body['groups']),
        except: (body['except'] as string[] | undefined) ?? [],
        counts: zero,
        createdAt: '2026-12-10T10:00:00Z',
      };
      this.tags = [...this.tags, tag];
      this.items.set(tag.id, { tag: { id: tag.id, name, owner: 'ana', mine: true, color: tag.color, people: tag.people }, files: [], polls: [], lists: [], meetings: [] });
      return tag;
    });
    server.route('GET', '/api/next/tags/abac', (request) => {
      this.#log(request);
      const found = this.abacItems.get(request.url.searchParams.get('name') ?? '');
      if (!found) refuse(404, 'not_found', 'tag');
      return found;
    });
    server.route('GET', '/api/users/search', (request) => {
      this.#log(request);
      const wanted = (request.url.searchParams.get('q') ?? '').toLowerCase();
      return { users: [{ username: 'ben', display_name: 'Ben Brooks' }, { username: 'cleo', display_name: 'Cleo Chen' }].filter((user) => user.username.includes(wanted) || user.display_name.toLowerCase().includes(wanted)) };
    });
    server.route('GET', '/api/refs/groups', (request) => {
      this.#log(request);
      const wanted = (request.url.searchParams.get('q') ?? '').toLowerCase();
      return { groups: this.groups.filter((group) => group.name.toLowerCase().includes(wanted)) };
    });
    for (const id of ['chat:c1', 'tag:2']) {
      server.route('GET', `/api/next/tags/groups/${id}`, (request) => {
        this.#log(request);
        const found = this.groupInfo.get(id);
        if (!found?.people) refuse(404, 'not_found', 'group');
        return found;
      });
    }
    for (let id = 1; id < 20; id++) this.#serveTag(server, id);
  }

  #serveTag(server: RouteHost, id: number): void {
    const own = () => this.tags.find((tag) => tag.id === id);
    server.route('PATCH', `/api/next/tags/${id}`, (request) => {
      this.#log(request);
      const tag = own();
      if (!tag) refuse(404, 'not_found', 'tag');
      const change = isObject(request.body) ? request.body : {};
      const next: MyTag = { ...tag, ...change, ...('groups' in change ? { groups: this.#groupsOf(change['groups']) } : {}) };
      this.tags = this.tags.map((entry) => (entry.id === id ? next : entry));
      return next;
    });
    server.route('DELETE', `/api/next/tags/${id}`, (request) => {
      this.#log(request);
      if (!own()) refuse(404, 'not_found', 'tag');
      this.tags = this.tags.filter((tag) => tag.id !== id);
      this.items.delete(id);
      return { deleted: true };
    });
    server.route('GET', `/api/next/tags/${id}/items`, (request) => {
      this.#log(request);
      const found = this.items.get(id);
      if (!found) refuse(404, 'not_found', 'tag');
      return found;
    });
    server.route('DELETE', `/api/next/tags/${id}/items`, (request) => {
      this.#log(request);
      const found = this.items.get(id);
      const key = request.url.searchParams.get('key');
      if (!found || !found.files.some((entry) => entry.key === key)) refuse(404, 'not_found', 'item');
      // An automatic tag remembers what it was taken off.
      const removed = found.tag.auto ? [...(found.removed ?? []), { kind: 'file' as const, key: key ?? '' }] : found.removed;
      this.items.set(id, { ...found, files: found.files.filter((entry) => entry.key !== key), ...(removed ? { removed } : {}) });
      return { removed: true };
    });
    server.route('POST', `/api/next/tags/${id}/items`, (request) => {
      this.#log(request);
      const found = this.items.get(id);
      if (!found?.tag.auto) refuse(400, 'bad_request', 'item');
      return { restored: true };
    });
    server.route('POST', `/api/user-tags/${id}/links`, (request) => {
      this.#log(request);
      return { ok: true };
    });
  }
}

/**
 * ana's tags: Family (1, rose, shared with ben; a folder, a file that's gone,
 * a poll and a list), Work (2, nothing yet); ben's Trip (7) shared with her;
 * the admin's "photos".
 */
export function seedTags(tags: FakeTags): void {
  tags.tags = [
    { id: 1, name: 'Family', color: 'rose', people: ['ben'], counts: { files: 2, polls: 1, lists: 1, meetings: 0 }, createdAt: '2026-12-01T00:00:00Z' },
    { id: 2, name: 'Work', color: 'blue', people: [], counts: zero, createdAt: '2026-12-02T00:00:00Z' },
  ];
  tags.shared = [{ id: 7, name: 'Trip', owner: 'ben', color: 'teal', counts: { files: 1, polls: 0, lists: 0, meetings: 0 } }];
  tags.abac = [{ name: 'photos', color: 'neutral' }];
  tags.items.set(1, {
    tag: { id: 1, name: 'Family', owner: 'ana', mine: true, color: 'rose', people: ['ben'] },
    files: [
      { key: 'Photos', path: 'Photos', name: 'Photos', folder: true, exists: true, url: '/files/Photos/' },
      { key: 'old/plan.pdf', path: 'old/plan.pdf', name: 'plan.pdf', folder: false, exists: false, url: '/files/old/plan.pdf' },
    ],
    polls: [{ key: 'p1', title: 'Dinner?', url: '/polls?id=p1', exists: true }],
    lists: [{ key: 'l1', title: 'Groceries', url: '/lists?id=l1', exists: true }],
    meetings: [],
  });
  tags.items.set(2, { tag: { id: 2, name: 'Work', owner: 'ana', mine: true, color: 'blue', people: [] }, files: [], polls: [], lists: [], meetings: [] });
  tags.items.set(7, {
    tag: { id: 7, name: 'Trip', owner: 'ben', mine: false, color: 'teal' },
    files: [{ key: 'trip.txt', path: 'trip.txt', name: 'trip.txt', folder: false, exists: true, url: '/files/@ben/trip.txt' }],
    polls: [],
    lists: [],
    meetings: [],
  });
  // Groups ana is in, and her automatic "photo" tag (15).
  tags.groups = [{ id: 'chat:c1', name: 'Family', kind: 'chat', members: 3, token: '@@family' }];
  tags.groupInfo.set('chat:c1', { id: 'chat:c1', kind: 'chat', name: 'Family', members: 3, state: 'ok', people: ['ana', 'ben', 'cleo'] });
  tags.auto = [
    { key: 'photo', kinds: ['file'], history: false, computed: false, on: true, adminOff: false, count: 1, color: 'neutral', tagId: 15 },
    { key: 'video', kinds: ['file'], history: false, computed: false, on: true, adminOff: false, count: 0, color: 'neutral', tagId: null },
  ];
  tags.items.set(15, {
    tag: { id: 15, name: '\u2726photo', owner: 'ana', mine: true, color: 'neutral', auto: 'photo' },
    files: [{ key: 'Camera/IMG_1.jpg', path: 'Camera/IMG_1.jpg', name: 'IMG_1.jpg', folder: false, exists: true, url: '/files/Camera/IMG_1.jpg', origin: { kind: 'chat.conversation', id: 'c1', title: 'Family' } }],
    polls: [],
    lists: [],
    meetings: [],
    removed: [{ kind: 'file', key: 'Old/shot.jpg' }],
  });
  tags.abacItems.set('photos', {
    tag: { name: 'photos', color: 'neutral' },
    files: [
      { key: 'Photos/', path: 'Photos', name: 'Photos', folder: true, exists: true, url: '/files/Photos/' },
      { key: 'Photos/beach.jpg', path: 'Photos/beach.jpg', name: 'beach.jpg', folder: false, exists: true, url: '/files/Photos/beach.jpg' },
    ],
    truncated: false,
  });
}

/** Where the screen navigated, and the hook that moves the rendered screen there. */
export const nav = { to: null as ((url: string) => void) | null, urls: [] as string[] };
export const who = { admin: false, e2ee: false };

/** '@shell' with navigation recorded and ana signed in. */
export function mockShell(real: typeof ShellApi): typeof ShellApi {
  return {
    ...real,
    navigate: (url: string) => {
      nav.urls.push(url);
      nav.to?.(url);
    },
    useMe: (): Me => ({
      user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: who.admin },
      plugins: {},
      flags: who.e2ee ? { e2ee: true } : {},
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

interface Where {
  readonly params: Record<string, string>;
  readonly query: Record<string, string>;
}

function where(url: string): Where {
  const parsed = new URL(url, 'http://aird.test');
  const tagged = /^\/tagged\/(.+)$/.exec(parsed.pathname);
  return { params: tagged?.[1] ? { name: decodeURIComponent(tagged[1]) } : {}, query: Object.fromEntries(parsed.searchParams) };
}

function Routed({ Screen, initial }: Readonly<{ Screen: Screen; initial: string }>) {
  const [at, setAt] = useState(() => where(initial));
  nav.to = (url) => setAt(where(url));
  return <Screen params={at.params} query={at.query} />;
}

/** The screen at `url`, with the dialog and toast hosts. Start the engine first. */
export async function renderScreen(url: string) {
  const Screen = await screenModule();
  return render(
    <>
      <Routed Screen={Screen} initial={url} />
      <DialogHost />
      <Toaster />
    </>,
  );
}
