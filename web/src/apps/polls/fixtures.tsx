// Tests only: a small in-memory stand-in for aird/next/polls (the engine
// routes get, query, changes, queryChanges and set), the '@shell'
// stand-ins and the screen rendered with the dialog and toast hosts. Test
// files make the FakeJmap (only *.test.tsx files may import '@engine/testing')
// and hand it to FakePolls.serve().
import { configure, render } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import { DialogHost } from '@kit/dialog';
import { Toaster } from '@kit/toast';
import type * as ShellApi from '@shell';

configure({ asyncUtilTimeout: 4000 });
vi.setConfig({ testTimeout: 15_000 });

type Rec = Record<string, unknown> & { id: string };

export interface RouteHost {
  route(method: string, path: string, handler: (request: { readonly url: URL; readonly body: unknown }) => unknown): void;
}

export interface SetCall {
  readonly create?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly update?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly destroy?: readonly string[];
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

export function pollRecord(id: string, question: string, labels: readonly string[], extra: Record<string, unknown> = {}): Rec {
  return {
    id,
    slug: `${id}-slug`,
    question,
    organizer: 'ana',
    mine: true,
    visibility: 'public',
    multi: false,
    options: labels.map((label, index) => ({ id: `${id}-o${index + 1}`, label, others: 0 })),
    othersVoted: 0,
    myVotes: [],
    people: [],
    tags: [],
    tagIds: [],
    closesAt: null,
    createdAt: '2026-12-10T09:00:00Z',
    updatedAt: '2026-12-10T09:00:00Z',
    canEdit: true,
    canShare: true,
    ...extra,
  };
}

/** A ranked vote (the Planner) is stored as the reader's ranking, as the server does; taking it back clears it. */
function rankedVote(before: Rec, patch: Readonly<Record<string, unknown>>): Record<string, unknown> {
  if (Array.isArray(patch['ranking'])) return { myRanking: patch['ranking'], myVotes: patch['ranking'] };
  const takenBack = before['kind'] === 'ranked' && Array.isArray(patch['myVotes']) && !(patch['myVotes'] as unknown[]).length;
  return takenBack ? { myRanking: [] } : {};
}

export class FakePolls {
  readonly records = new Map<string, Rec>();
  /** Every set request, in order. */
  readonly sets: SetCall[] = [];
  #state = 1;
  readonly #log: { readonly state: number; readonly ids: readonly string[] }[] = [];
  #next = 1;

  put(records: readonly Rec[]): void {
    for (const record of records) this.records.set(record.id, { ...record });
    this.#bump(records.map((record) => record.id));
  }

  #bump(ids: readonly string[]): void {
    if (!ids.length) return;
    this.#state += 1;
    this.#log.push({ state: this.#state, ids });
  }

  #sorted(): Rec[] {
    return [...this.records.values()].sort((a, b) => text(b['updatedAt']).localeCompare(text(a['updatedAt'])) || a.id.localeCompare(b.id));
  }

  #changed(since: string): string[] | null {
    const from = Number(since);
    if (!Number.isFinite(from) || from > this.#state) return null;
    return [...new Set(this.#log.filter((entry) => entry.state > from).flatMap((entry) => entry.ids))];
  }

  serve(server: RouteHost): void {
    const body = (raw: unknown) => (typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {});
    const state = () => String(this.#state);
    server.route('POST', '/api/next/polls/get', ({ body: raw }) => {
      const ids = Array.isArray(body(raw)['ids']) ? (body(raw)['ids'] as string[]) : [...this.records.keys()];
      return { list: ids.flatMap((id) => (this.records.has(id) ? [this.records.get(id)] : [])), notFound: ids.filter((id) => !this.records.has(id)), state: state() };
    });
    server.route('POST', '/api/next/polls/query', ({ body: raw }) => {
      const request = body(raw);
      const rows = this.#sorted();
      const position = Number(request['position'] ?? 0);
      const page = rows.slice(position, position + Number(request['limit'] ?? rows.length));
      return {
        ids: page.map((row) => row.id),
        position,
        total: rows.length,
        queryState: state(),
        canCalculateChanges: true,
        ...(request['withRecords'] ? { records: { list: page, notFound: [], state: state() } } : {}),
      };
    });
    server.route('POST', '/api/next/polls/changes', ({ body: raw }) => {
      const since = text(body(raw)['sinceState']);
      const changed = this.#changed(since);
      if (!changed) return { cannotCalculateChanges: true, newState: state() };
      return { oldState: since, newState: state(), created: [], updated: changed.filter((id) => this.records.has(id)), destroyed: changed.filter((id) => !this.records.has(id)) };
    });
    server.route('POST', '/api/next/polls/queryChanges', ({ body: raw }) => {
      const changed = this.#changed(text(body(raw)['sinceQueryState']));
      if (!changed) return { cannotCalculateChanges: true, newQueryState: state() };
      const moved = new Set(changed);
      const rows = this.#sorted();
      return { newQueryState: state(), total: rows.length, removed: changed, added: rows.flatMap((row, index) => (moved.has(row.id) ? [{ id: row.id, index }] : [])) };
    });
    server.route('POST', '/api/next/polls/set', ({ body: raw }) => this.#set(body(raw)));
  }

  #set(request: SetCall) {
    this.sets.push(request);
    const oldState = String(this.#state);
    const created: Record<string, Rec> = {};
    const updated: Record<string, Rec | null> = {};
    const destroyed: string[] = [];
    const touched: string[] = [];
    for (const [cid, props] of Object.entries(request.create ?? {})) {
      const id = `P${100 + this.#next++}`;
      const options = Array.isArray(props['options']) ? (props['options'] as { id: string; label: string }[]) : [];
      const record = pollRecord(id, text(props['question']), [], { ...props, options: options.map((option) => ({ ...option, others: 0 })), updatedAt: '2026-12-10T10:00:00Z' });
      this.records.set(id, record);
      created[cid] = record;
      touched.push(id);
    }
    for (const [id, patch] of Object.entries(request.update ?? {})) {
      const before = this.records.get(id);
      if (!before) continue;
      this.records.set(id, { ...before, ...patch, ...rankedVote(before, patch), updatedAt: '2026-12-10T09:30:00Z' });
      // A ranked vote answers with the record, as the server does for every update.
      updated[id] = 'ranking' in patch ? (this.records.get(id) ?? null) : null;
      touched.push(id);
    }
    for (const id of request.destroy ?? []) {
      if (this.records.delete(id)) {
        destroyed.push(id);
        touched.push(id);
      }
    }
    this.#bump(touched);
    return { oldState, newState: String(this.#state), created, updated, destroyed, notCreated: {}, notUpdated: {}, notDestroyed: {} };
  }
}

/**
 * ana's polls: "Lunch on Friday?" (P1, hers, single choice, 3 others voted),
 * "Offsite dates" (P2, ben's, multiple choice, she hasn't voted) and
 * "Team name" (P3, ben's, closed).
 */
export function seedPolls(polls: FakePolls): void {
  polls.put([
    pollRecord('P1', 'Lunch on Friday?', ['Dosa', 'Pizza', 'Thali'], {
      options: [
        { id: 'P1-o1', label: 'Dosa', others: 2 },
        { id: 'P1-o2', label: 'Pizza', others: 1 },
        { id: 'P1-o3', label: 'Thali', others: 0 },
      ],
      othersVoted: 3,
      myVotes: ['P1-o1'],
      updatedAt: '2026-12-10T09:00:00Z',
    }),
    pollRecord('P2', 'Offsite dates', ['March', 'April', 'May'], { organizer: 'ben', mine: false, canEdit: false, multi: true, updatedAt: '2026-12-09T09:00:00Z' }),
    pollRecord('P3', 'Team name', ['Otters', 'Owls'], { organizer: 'ben', mine: false, canEdit: false, closesAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' }),
  ]);
}

/** Where the screen navigated, and the hook that moves the rendered screen there. */
export const nav = { to: null as ((url: string) => void) | null, urls: [] as string[] };

/** ana's flags (tests switch the Planner on here; put them back afterwards). */
export const meFlags: Record<string, boolean> = {};

/** '@shell' with navigation recorded and ana signed in. */
export function mockShell(real: typeof ShellApi): typeof ShellApi {
  return {
    ...real,
    navigate: (url: string) => {
      nav.urls.push(url);
      nav.to?.(url);
    },
    useMe: (): Me => ({
      user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false },
      plugins: { polls: true },
      flags: { ...meFlags },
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
  return render(
    <>
      <Routed Screen={Screen} initial={initial} />
      <DialogHost />
      <Toaster />
    </>,
  );
}
