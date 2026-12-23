// The Planner against the engine and a stand-in /api/next/planner: My tasks
// by day (an end-to-end list's words opened), ticking, moving a task to
// another day by dragging or from its menu, taking one, live updates from
// planner:<me>, filters saved by name; Decisions; New from template; the
// Planner's addresses for old /lists and /polls links; its actions. Lists'
// and Polls' screens are stand-ins here (their own tests cover them).
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionContext } from '@contracts/actions';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { Toaster, toasts } from '@kit/toast';
import type { TaskItem } from '@lib/planner/types';
import type * as ShellApi from '@shell';

const hoisted = vi.hoisted(() => ({
  urls: [] as string[],
  settings: new Map<string, unknown>(),
  listFromLines: vi.fn((_title: string, _lines: readonly { text: string }[], _view?: string) => Promise.resolve('L77')),
  listFromTemplate: vi.fn((_id: string, _title: string) => Promise.resolve('L78')),
  openQuickAdd: vi.fn((_text: string, _listId: string | null) => Promise.resolve(true)),
}));

vi.mock('@shell', async (importOriginal) => {
  const real = await importOriginal<typeof ShellApi>();
  const { useState } = await import('preact/hooks');
  return {
    ...real,
    navigate: (url: string) => hoisted.urls.push(url),
    useTile: () => null,
    useSetting: <T,>(key: string): [T, (value: T) => void] => {
      const [value, setValue] = useState<T>(hoisted.settings.get(key) as T);
      return [
        value,
        (next: T) => {
          hoisted.settings.set(key, next);
          setValue(next);
        },
      ];
    },
    useMe: () => ({ user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false }, plugins: { lists: true }, flags: { planner: true }, mail: { primary: 'ana@example.com', shared: [] }, build: 'test' }),
  };
});

vi.mock('./lists-bridge', async () => {
  const { h } = await import('preact');
  const { signal } = await import('@preact/signals');
  // "sealed:<words>" stands for a sealed value. As in Lists, it reads '' at first and opens a
  // moment later, into a signal (staging: My tasks kept the blank, "Empty line", for good).
  const seen = signal<ReadonlyMap<string, string>>(new Map());
  const opened = (value: unknown) => {
    if (typeof value !== 'string' || !value.startsWith('sealed:')) return value;
    const got = seen.value.get(value);
    if (got !== undefined) return got;
    queueMicrotask(() => {
      seen.value = new Map(seen.peek()).set(value, value.slice('sealed:'.length));
    });
    return '';
  };
  return {
    PLANNER_ACCOUNT: '~planner:',
    openedValues: () => seen.value,
    openLine: (raw: Record<string, unknown>) => ({ ...raw, text: opened(raw['text']) }),
    openList: (raw: Record<string, unknown>) => ({ ...raw, title: opened(raw['title']) }),
    QuickAdd: () => h('form', { 'aria-label': 'Add a task' }),
    ListsRail: () => h('nav', { 'aria-label': 'Your lists' }),
    ListView: ({ id, note }: { id: string; note: string | null }) => h('p', null, `List ${id} ${note ?? ''}`),
    ListDialog: () => null,
    GroupDialog: () => null,
    registerListsIcons: () => undefined,
    useIndex: () => ({ lists: [{ id: 'T1', title: 'Sprint', isTemplate: true, mine: true, itemCount: 4 }], groups: [] }),
    listFromLines: hoisted.listFromLines,
    listFromTemplate: hoisted.listFromTemplate,
    openQuickAdd: hoisted.openQuickAdd,
    plannerRefusal: () => null,
  };
});

const POLLS = [
  { id: 'p1', question: 'Where to eat?', closesAt: '2026-12-20T10:00:00Z', updatedAt: '2026-12-20T10:00:00Z', decided: true, result: { winner: 'o2', decidedAt: '2026-12-20T10:00:00Z' }, options: [{ id: 'o1', label: 'Pizza' }, { id: 'o2', label: 'Tacos' }], othersVoted: 3, myVotes: ['o2'] },
  { id: 'p2', question: 'Team day?', closesAt: '2026-12-30T10:00:00Z', updatedAt: '2026-12-21T10:00:00Z', decided: false, result: null, options: [], othersVoted: 0, myVotes: [] },
];

vi.mock('./polls-bridge', async () => {
  const { h } = await import('preact');
  return {
    usePolls: () => ({ polls: POLLS, pending: [], status: 'ready', stale: false, refresh: () => undefined }),
    isClosed: (poll: { closesAt: string | null }, now = Date.now()) => poll.closesAt !== null && Date.parse(poll.closesAt) <= now,
    winnerOf: (poll: { result: { winner?: string } | null; options: { id: string }[] }) => poll.options.find((option) => option.id === poll.result?.winner) ?? null,
    optionText: (option: { label: string }) => option.label,
    PollsRail: () => h('nav', { 'aria-label': 'Polls' }),
    PollView: ({ id }: { id: string }) => h('p', null, `Poll ${id}`),
    PollDialog: () => null,
  };
});

const NOW = new Date('2026-12-22T10:00:00Z');

function task(id: string, text: string, extra: Partial<TaskItem> = {}): TaskItem {
  return {
    id,
    listId: 'L1',
    kind: 'checkbox',
    text,
    done: false,
    depth: 0,
    order: 'a',
    labels: [],
    notes: '',
    dueAt: null,
    remindAt: null,
    members: [],
    createdAt: '2026-12-01T09:00:00Z',
    updatedAt: '2026-12-01T09:00:00Z',
    status: 'todo',
    priority: 'none',
    startAt: null,
    dueDate: null,
    repeat: null,
    assignees: [{ user: 'ana', doneAt: null }],
    allMustFinish: false,
    blockedBy: [],
    commentCount: 0,
    subtasks: null,
    ...extra,
  };
}

let tasks: TaskItem[];
let reads: number;
let changes: { id: string; body: Record<string, unknown> }[];
let filtersPut: unknown[];
let server: FakeJmap;

/** The page's chat socket as the live listeners see it. */
function fakeSocket() {
  const listeners = new Set<(message: unknown) => void>();
  (globalThis as { AirdChatWS?: unknown }).AirdChatWS = {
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
  return { push: (frame: Record<string, unknown>) => [...listeners].forEach((listener) => listener(frame)) };
}

function serve() {
  server = new FakeJmap();
  server.route('GET', '/api/next/planner/tasks', () => {
    reads += 1;
    return { items: tasks, lists: { L1: { id: 'L1', title: 'sealed:Home', e2e: true, role: 'owner', organizer: 'ana' }, L2: { id: 'L2', title: 'Work', e2e: false, role: 'commenter', organizer: 'ben' } }, cursor: null };
  });
  server.route('GET', '/api/next/planner/filters', () => ({ filters: [] }));
  server.route('PUT', '/api/next/planner/filters', ({ body }) => {
    filtersPut.push(body);
    return { ok: true };
  });
  for (const id of ['t1', 't2', 't3', 't4', 't5']) {
    server.route('POST', `/api/next/planner/tasks/${id}`, ({ body }) => {
      const change = body as Record<string, unknown>;
      changes.push({ id, body: change });
      const before = tasks.find((entry) => entry.id === id);
      // A repeating task ticked comes back open a week on, as the server rolls it.
      if (before?.repeat && change['done'] === true) return { ...before, done: false, dueAt: '2026-12-29T09:00:00Z' };
      return { ...before, ...change };
    });
  }
  startTestEngine({ server, sources: [] });
}

async function showMyTasks() {
  const { MyTasks } = await import('./ui/MyTasks');
  render(
    <>
      <MyTasks me="ana" />
      <DialogHost />
      <Toaster />
    </>,
  );
  return screen.findByRole('region', { name: 'My tasks' });
}

const groupOf = (name: string | RegExp) => screen.getByRole('region', { name });

describe('My tasks', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(NOW);
    hoisted.urls.length = 0;
    hoisted.settings.clear();
    toasts.value = [];
    reads = 0;
    changes = [];
    filtersPut = [];
    tasks = [
      task('t1', 'sealed:Buy cake', { dueAt: '2026-12-22T09:00:00Z', dueDate: '2026-12-22', labels: ['party'], priority: 'high' }),
      task('t2', 'Send invoice', { listId: 'L2', dueAt: '2026-12-19T16:00:00Z' }),
      task('t3', 'Book venue', { assignees: [], dueAt: '2026-12-24T09:00:00Z', dueDate: '2026-12-24' }),
      task('t4', 'Read the brief'),
    ];
    serve();
  });
  afterEach(() => {
    cleanup();
    stopEngine();
    vi.useRealTimers();
    delete (globalThis as { AirdChatWS?: unknown }).AirdChatWS;
  });

  it('groups your tasks by day, overdue first, with an end-to-end list’s words opened', async () => {
    await showMyTasks();
    await screen.findByText('Buy cake');
    expect(screen.queryByText('sealed:Buy cake')).toBeNull();
    expect(within(groupOf('Overdue')).getByText('Send invoice')).toBeTruthy();
    expect(within(groupOf('Today')).getByText('Buy cake')).toBeTruthy();
    expect(within(groupOf('Today')).getByText('in Home')).toBeTruthy();
    expect(within(groupOf('No date')).getByText('Read the brief')).toBeTruthy();
    const order = [...document.querySelectorAll('.planner-group')].map((group) => group.getAttribute('data-key'));
    expect(order[0]).toBe('overdue');
    expect(order.at(-1)).toBe('none');
  });

  it('ticks a task at once and sends it', async () => {
    await showMyTasks();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Mark “Buy cake” done' }));
    await waitFor(() => expect(changes).toEqual([{ id: 't1', body: { done: true } }]));
    expect(await screen.findByText('Done.')).toBeTruthy();
  });

  it('says where a repeating task went when it is ticked', async () => {
    tasks = [...tasks, task('t5', 'Water plants', { repeat: 'FREQ=WEEKLY;BYDAY=TU', dueAt: '2026-12-22T09:00:00Z' })];
    await showMyTasks();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Mark “Water plants” done' }));
    await waitFor(() => expect(changes).toEqual([{ id: 't5', body: { done: true } }]));
    expect(await screen.findByText(/^Done\. It repeats: next \D*29\b/)).toBeTruthy();
    expect(screen.queryByText('Done.')).toBeNull();
  });

  it('moves a task to another day by dragging it there, keeping it day-only', async () => {
    await showMyTasks();
    const row = (await screen.findByText('Buy cake')).closest('li')!;
    const data = new Map<string, string>();
    const dataTransfer = { setData: (type: string, value: string) => data.set(type, value), getData: (type: string) => data.get(type) ?? '' };
    fireEvent.dragStart(row, { dataTransfer });
    // While dragging, the empty days show, to drop on.
    const wednesday = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('.planner-group[data-key="day:2026-12-23"]');
      if (!found) throw new Error('no drop target');
      return found;
    });
    fireEvent.dragOver(wednesday, { dataTransfer });
    expect(wednesday.hasAttribute('data-over')).toBe(true);
    fireEvent.drop(wednesday, { dataTransfer });
    await waitFor(() => expect(changes).toHaveLength(1));
    expect(changes[0]?.body).toMatchObject({ dueDate: '2026-12-23' });
    expect(typeof changes[0]?.body['dueAt']).toBe('string');
    expect(await screen.findByRole('button', { name: 'Undo' })).toBeTruthy();
  });

  it('moves a task from its menu, and takes one nobody has', async () => {
    await showMyTasks();
    fireEvent.click(await screen.findByRole('button', { name: 'Move “Read the brief”' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Tomorrow' }));
    await waitFor(() => expect(changes.some((entry) => entry.id === 't4')).toBe(true));
    expect(changes.find((entry) => entry.id === 't4')?.body).toMatchObject({ dueDate: '2026-12-23' });
    const venue = screen.getByText('Book venue').closest('li')!;
    fireEvent.click(within(venue).getByRole('button', { name: 'Take it' }));
    await waitFor(() => expect(changes.some((entry) => entry.id === 't3' && entry.body['take'] === true)).toBe(true));
  });

  it('reads again when planner:<me> says tasks changed', async () => {
    const socket = fakeSocket();
    await showMyTasks();
    await screen.findByText('Buy cake');
    const before = reads;
    tasks = [...tasks, task('t5', 'New from ben', { dueAt: '2026-12-22T15:00:00Z' })];
    socket.push({ type: 'live_state', topic: 'planner:ana', accountId: 'L1', changed: { tasks: 't5' } });
    expect(await screen.findByText('New from ben', {}, { timeout: 4000 })).toBeTruthy();
    expect(reads).toBeGreaterThan(before);
    // Another person's topic changes nothing here.
    const after = reads;
    socket.push({ type: 'live_state', topic: 'planner:ben', accountId: 'L1', changed: { tasks: '' } });
    await new Promise((settle) => setTimeout(settle, 600));
    expect(reads).toBe(after);
  });

  it('filters by priority and saves the filter by name', async () => {
    await showMyTasks();
    await screen.findByText('Buy cake');
    fireEvent.change(screen.getByRole('combobox', { name: 'Priority' }), { target: { value: 'high' } });
    await waitFor(() => expect(screen.queryByText('Send invoice')).toBeNull());
    expect(screen.getByText('Buy cake')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save filter' }));
    const name = await screen.findByRole('textbox', { name: 'Name of the filter' });
    fireEvent.input(name, { target: { value: 'Hot' } });
    fireEvent.keyDown(name, { key: 'Enter' });
    fireEvent.submit(name.closest('form') ?? name);
    await waitFor(() => expect(filtersPut).toHaveLength(1));
    expect(filtersPut[0]).toMatchObject({ filters: [{ name: 'Hot', query: { priority: ['high'] } }] });
  });
});

describe('Decisions, templates, addresses and actions', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(NOW);
    hoisted.urls.length = 0;
    hoisted.listFromLines.mockClear();
    hoisted.listFromTemplate.mockClear();
    hoisted.openQuickAdd.mockClear();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('shows closed polls with what was decided', async () => {
    const { Decisions } = await import('./ui/Decisions');
    render(<Decisions />);
    const decided = screen.getByRole('button', { name: /Where to eat\?/ });
    expect(within(decided).getByText('Decided: Tacos')).toBeTruthy();
    expect(screen.queryByText('Team day?')).toBeNull();
    fireEvent.click(decided);
    expect(hoisted.urls).toEqual(['/planner?poll=p1']);
  });

  it('makes a list from a built-in template, and from one of yours', async () => {
    const { newFromTemplate } = await import('./ui/NewFromTemplate');
    render(
      <>
        <DialogHost />
        <Toaster />
      </>,
    );
    let done = newFromTemplate();
    fireEvent.click(await screen.findByRole('button', { name: /Team meeting/ }));
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Name of the new list' }).value).toBe('Team meeting');
    // The picked one shows as picked (staging: it never did) once the form has drawn again.
    fireEvent.input(screen.getByRole('textbox', { name: 'Name of the new list' }), { target: { value: 'Team meeting' } });
    expect(screen.getByRole('button', { name: /^Team meeting/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /^Trip/ }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Use “Team meeting”' }));
    await done;
    const [title, lines, view] = hoisted.listFromLines.mock.calls[0] ?? [];
    expect(title).toBe('Team meeting');
    expect(lines?.map((line) => line.text)).toContain('Send the follow-ups');
    expect(view).toBe('outline');
    expect(hoisted.urls).toEqual(['/planner?list=L77']);

    done = newFromTemplate();
    fireEvent.click(await screen.findByRole('button', { name: /Sprint/ }));
    fireEvent.input(screen.getByRole('textbox', { name: 'Name of the new list' }), { target: { value: 'Sprint 12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use “Sprint”' }));
    await done;
    expect(hoisted.listFromTemplate).toHaveBeenCalledWith('T1', 'Sprint 12', undefined);
    expect(hoisted.urls.at(-1)).toBe('/planner?list=L78');
  });

  it('has five built-in templates, each with its words in the catalogue', async () => {
    const { TEMPLATES } = await import('./templates');
    const { t } = await import('@shell');
    expect(TEMPLATES).toHaveLength(5);
    for (const template of TEMPLATES) {
      expect(t(template.title)).not.toBe(template.title);
      for (const line of template.lines) expect(t(line.text)).not.toBe(line.text);
    }
  });

  it('opens old /lists and /polls links in the Planner', async () => {
    const { plannerUrl } = await import('./manifest');
    expect(plannerUrl('lists', '?id=L1&note=i2')).toBe('/planner?list=L1&note=i2');
    expect(plannerUrl('lists', '?note=i2')).toBe('/planner?note=i2');
    expect(plannerUrl('lists', '', '#L3')).toBe('/planner?list=L3');
    expect(plannerUrl('lists', '?new=1')).toBe('/planner?newList=1&view=lists');
    expect(plannerUrl('lists')).toBe('/planner?view=lists');
    expect(plannerUrl('polls', '?id=p1')).toBe('/planner?poll=p1');
    expect(plannerUrl('polls')).toBe('/planner?view=polls');
    const { default: manifest } = await import('./manifest');
    const [lists] = manifest.legacyUrls ?? [];
    expect(lists?.match.test('/lists?id=L1')).toBe(true);
    expect(lists?.match.test('/lists/L1/preview')).toBe(false);
  });

  it('reads what the address asks for, and which rail to show', async () => {
    const { placeOf, railTab } = await import('./PlannerScreen');
    expect(placeOf({ list: 'L1', note: 'i2' })).toMatchObject({ here: 'list', list: 'L1', note: 'i2' });
    expect(placeOf({ view: 'decisions' }).here).toBe('decisions');
    expect(placeOf({}).here).toBeNull();
    expect(railTab(placeOf({ poll: 'p1' }), 'lists')).toBe('polls');
    expect(railTab(placeOf({}), 'polls')).toBe('polls');
    expect(railTab(placeOf({ list: 'L1' }), 'polls')).toBe('lists');
  });

  it('adds a task from words given (a chat message, a poll outcome) and opens a task by its id', async () => {
    const { default: actions, addTaskInput } = await import('./actions');
    const ctx = (selection: ActionContext['selection']) => ({ selection }) as unknown as ActionContext;
    expect(addTaskInput(ctx([{ kind: 'chat.message', id: 'm1', title: ' Call the vendor fri ' }]))).toEqual({ text: 'Call the vendor fri', listId: null });
    expect(addTaskInput(ctx([{ kind: 'lists.list', id: 'L2' }, { kind: 'lists.item', id: '', title: 'Tacos it is' }]))).toEqual({ text: 'Tacos it is', listId: 'L2' });
    const add = actions.find((action) => action.id === 'planner.add-task');
    await add?.run(ctx([{ kind: 'lists.item', id: '', title: 'Book the room' }]));
    expect(hoisted.openQuickAdd).toHaveBeenCalledWith('Book the room', null);
    const open = actions.find((action) => action.id === 'planner.open-task');
    await open?.run(ctx([{ kind: 'lists.item', id: 'i9', title: 'Ship it' }]));
    // The Lists address: the Planner takes it while its flag is on, Lists shows it otherwise.
    expect(hoisted.urls).toEqual(['/lists?note=i9']);
  });

  it('shows My tasks beside the rail, and a list or a poll when one is asked for', async () => {
    serve();
    const { default: PlannerScreen } = await import('./PlannerScreen');
    const view = render(<PlannerScreen params={{}} query={{}} />);
    expect(await screen.findByRole('link', { name: 'My tasks' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Decisions' })).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Your lists' })).toBeTruthy();
    expect(await screen.findByRole('region', { name: 'My tasks' })).toBeTruthy();
    view.rerender(<PlannerScreen params={{}} query={{ poll: 'p1' }} />);
    expect(await screen.findByText('Poll p1')).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Polls' })).toBeTruthy();
    view.rerender(<PlannerScreen params={{}} query={{ list: 'L1', note: 'i2' }} />);
    expect(await screen.findByText('List L1 i2')).toBeTruthy();
    stopEngine();
  });
});
