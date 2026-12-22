// The calendar's to-dos with the Planner on (docs/planner-api.md §5, §6),
// against the engine, FakeJmap and a stand-in /api/next/planner: the to-do
// row under the all-day lane, the month cells and the tasks view; the list
// copies Stalwart keeps are hidden so nothing shows twice; ticking in place
// (and a refusal putting it back); dragging to another day; overdue tasks on
// today; sealed titles; the menu's Block time and Open task; the "To-dos"
// switch; and a live frame fetching them again.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { toasts } from '@kit/toast';
import type * as SealedApi from '@lib/planner/sealed';
import type { TaskItem, TaskListInfo } from '@lib/planner/types';
import { meFlags, nav, renderScreen, seedCalendar, warmUp } from './fixtures';
import calendarSource from './source';

vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));

/** Sealed words this device opens (by task id); others stay closed ("🔒"), as without keys. */
const openable = vi.hoisted(() => new Map<string, string>());
vi.mock('@lib/planner/sealed', async (importOriginal) => {
  const real = await importOriginal<typeof SealedApi>();
  return { ...real, openTaskText: (task: { id: string }) => Promise.resolve(openable.get(task.id) ?? real.LOCKED_TEXT) };
});

const SEALED_TEXT = 'e2e1.1.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBB';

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
    assignees: [],
    allMustFinish: false,
    blockedBy: [],
    commentCount: 0,
    subtasks: null,
    ...extra,
  };
}

const LISTS: Record<string, TaskListInfo> = {
  L1: { id: 'L1', title: 'Work', e2e: false, role: 'owner', organizer: 'ana' },
  L2: { id: 'L2', title: SEALED_TEXT, e2e: true, role: 'editor', organizer: 'ben' },
};

/**
 * Wed 16 Dec 2026 is today. t1 Call the vendor (Thu, ben has it), t2 Pay rent
 * (Mon: overdue, so on today), t3 Water plants (Fri 17:00, done), the sealed
 * task abcdefghijklmnop on Fri whose copy (the seeded e4) says "Send the
 * invoice", and a sealed task with no copy on Thu.
 */
function seedTasks(): TaskItem[] {
  return [
    task('t1', 'Call the vendor\nask about the price', { dueDate: '2026-12-17', dueAt: '2026-12-17T09:00:00Z', assignees: [{ user: 'ben', doneAt: null }] }),
    task('t2', 'Pay rent', { dueDate: '2026-12-14', dueAt: '2026-12-14T09:00:00Z' }),
    task('t3', 'Water plants', { dueAt: '2026-12-18T17:00:00Z', done: true, status: 'done' }),
    task('abcdefghijklmnop', SEALED_TEXT, { listId: 'L2', dueDate: '2026-12-18', dueAt: '2026-12-18T09:00:00Z' }),
    task('zzzzzzzzzzzzzzzz', SEALED_TEXT, { listId: 'L2', dueDate: '2026-12-17', dueAt: '2026-12-17T09:00:00Z' }),
  ];
}

interface Planner {
  tasks: TaskItem[];
  reads: URL[];
  changes: { id: string; body: Record<string, unknown> }[];
  refuse: boolean;
}

function servePlanner(server: FakeJmap, planner: Planner): void {
  server.route('GET', '/api/next/planner/tasks', ({ url }) => {
    planner.reads.push(url);
    return { items: planner.tasks, lists: LISTS, cursor: null };
  });
  for (const item of planner.tasks) {
    server.route('POST', `/api/next/planner/tasks/${item.id}`, ({ body }) => {
      const change = body as Record<string, unknown>;
      planner.changes.push({ id: item.id, body: change });
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- the fake server answers with an error this way
      if (planner.refuse) throw new Response(JSON.stringify({ error: 'not_allowed' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      const at = planner.tasks.findIndex((one) => one.id === item.id);
      const before = planner.tasks[at] ?? item;
      const done = typeof change['done'] === 'boolean' ? change['done'] : before.done;
      const next: TaskItem = { ...before, ...(change as Partial<TaskItem>), done, status: done ? 'done' : 'todo' };
      planner.tasks[at] = next;
      return next;
    });
  }
}

// '@shell' loads lazily: a static import here would load it before the screen's
// own import and leave the screen with the unmocked module.
async function setSetting(key: string, value: unknown): Promise<void> {
  await (await import('@shell')).setSetting(key, value);
}

let planner: Planner;

async function show(initial: Record<string, string>) {
  const server = new FakeJmap();
  seedCalendar(server);
  planner = { tasks: seedTasks(), reads: [], changes: [], refuse: false };
  servePlanner(server, planner);
  startTestEngine({ server, sources: [calendarSource] });
  const view = await renderScreen(initial);
  return { server, view };
}

const box = (title: string) => screen.findByRole('checkbox', { name: `Mark ${title} done` });
/** A to-do's chip (its name starts with what it shows: its time, if any, then its title). */
const todoMain = (title: string) => screen.findByRole('button', { name: new RegExp(`^(?:[^,]+, )?${title}, due`) });

/** A pretend /ws/chat (chat-ws.js): frames the test plays to the page. */
function fakeSocket() {
  const listeners = new Set<(message: unknown) => void>();
  (globalThis as { AirdChatWS?: unknown }).AirdChatWS = {
    connect: () => undefined,
    reconnect: () => undefined,
    wake: () => undefined,
    whenOpen: () => Promise.resolve(true),
    send: () => true,
    isOpen: () => true,
    subscribe: (listener: (message: unknown) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { push: (frame: unknown) => listeners.forEach((listener) => listener(frame)) };
}

beforeAll(warmUp, 30_000);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-16T08:00:00Z') });
  meFlags['planner'] = true;
  nav.to = null;
  nav.urls = [];
  toasts.value = [];
  await setSetting('calendar.zone', 'UTC');
});

afterEach(async () => {
  // Unmount first: the screen reads the engine (and the settings put back below) as it renders.
  cleanup();
  stopEngine();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete meFlags['planner'];
  delete (globalThis as { AirdChatWS?: unknown }).AirdChatWS;
  await setSetting('calendar.zone', undefined);
  await setSetting('calendar.todos', undefined);
});

describe('to-dos in the week', () => {
  it('shows to-dos under the all-day lane, overdue ones on today, and hides the list copies', async () => {
    const { view } = await show({ view: 'week', date: '2026-12-16' });
    const vendor = await box('Call the vendor');
    expect(vendor.getAttribute('aria-checked')).toBe('false');
    const lane = screen.getByRole('group', { name: 'To-dos' });
    const cells = [...lane.querySelectorAll<HTMLElement>('.cal-todo-cell')];
    expect(cells).toHaveLength(7);
    const today = lane.querySelector<HTMLElement>('.cal-todo-cell[data-today]');
    // Pay rent was due on Monday: it shows on today, marked overdue.
    expect(within(today!).getByRole('checkbox', { name: 'Mark Pay rent done' })).toBeTruthy();
    expect((await todoMain('Pay rent')).getAttribute('aria-label')).toContain('overdue');
    expect(today!.querySelector('.cal-todo')?.hasAttribute('data-overdue')).toBe(true);
    // Done: a filled box.
    const plants = screen.getByRole('checkbox', { name: 'Mark Water plants not done' });
    expect(plants.getAttribute('aria-checked')).toBe('true');
    // The assignee's picture, the first line only.
    expect((await todoMain('Call the vendor')).getAttribute('aria-label')).toContain('assigned to ben');
    expect(screen.queryByText(/ask about the price/)).toBeNull();
    // A sealed task reads by its copy's title; one without a copy says "Task".
    expect(await box('Send the invoice')).toBeTruthy();
    expect(await box('Task')).toBeTruthy();
    // Stalwart's copy of a list item isn't drawn too.
    expect(view.container.querySelector('.cal-ev[data-copy="list"]')).toBeNull();
    // Asked for the days on screen, in the display zone.
    const asked = planner.reads[0]!;
    expect(asked.searchParams.get('scope')).toBe('calendar');
    expect(asked.searchParams.get('from')).toMatch(/^2026-12-1[34]$/);
    expect(asked.searchParams.get('zone')).toBe('UTC');
    expect(asked.searchParams.get('includeDone')).toBe('1');
  });

  it('opens a sealed title on this device when no calendar copy names it (titles hidden from calendars)', async () => {
    openable.set('zzzzzzzzzzzzzzzz', 'Book the hall\nthe big one');
    try {
      await show({ view: 'week', date: '2026-12-16' });
      expect(await box('Book the hall')).toBeTruthy();
      expect(screen.queryByText(/the big one/)).toBeNull();
      expect(screen.queryByRole('checkbox', { name: 'Mark Task done' })).toBeNull();
    } finally {
      openable.clear();
    }
  });

  it('ticks in place, and a refused tick goes back', async () => {
    await show({ view: 'week', date: '2026-12-16' });
    const vendor = await box('Call the vendor');
    fireEvent.click(vendor);
    // Shown before the server answers.
    expect(screen.getByRole('checkbox', { name: 'Mark Call the vendor not done' }).getAttribute('aria-checked')).toBe('true');
    await waitFor(() => expect(planner.changes).toEqual([{ id: 't1', body: { done: true } }]));
    await waitFor(() => expect(toasts.value.map((item) => item.message)).toContain('Task done.'));

    planner.refuse = true;
    fireEvent.click(await box('Pay rent'));
    await waitFor(() => expect(toasts.value.map((item) => item.message)).toContain("You can't change this task."));
    expect((await box('Pay rent')).getAttribute('aria-checked')).toBe('false');
  });

  it('drags a to-do to another day, keeping a time when it has one', async () => {
    await show({ view: 'week', date: '2026-12-16' });
    await box('Call the vendor');
    const lane = screen.getByRole('group', { name: 'To-dos' });
    const cells = [...lane.querySelectorAll<HTMLElement>('.cal-todo-cell')];
    cells.forEach((cell, index) => {
      vi.spyOn(cell, 'getBoundingClientRect').mockReturnValue({ left: index * 100, right: index * 100 + 100, top: 0, bottom: 30, width: 100, height: 30, x: index * 100, y: 0, toJSON: () => ({}) });
    });
    const thursday = cells.findIndex((cell) => within(cell).queryByRole('checkbox', { name: 'Mark Call the vendor done' }));
    const main = await todoMain('Call the vendor');
    fireEvent.pointerDown(main, { button: 0, pointerType: 'mouse', clientX: thursday * 100 + 50, clientY: 10 });
    fireEvent.pointerMove(globalThis as unknown as Window, { clientX: thursday * 100 + 250, clientY: 12 });
    expect(cells[thursday + 2]?.hasAttribute('data-drop')).toBe(true);
    fireEvent.pointerUp(globalThis as unknown as Window, { clientX: thursday * 100 + 250, clientY: 12 });
    // A day-only task moves its date (and its 09:00 with it).
    await waitFor(() => expect(planner.changes).toEqual([{ id: 't1', body: { dueDate: '2026-12-19', dueAt: '2026-12-19T09:00:00.000Z' } }]));
    await waitFor(() => expect(toasts.value.map((item) => item.message)).toContain('Task moved.'));

    const friday = cells.findIndex((cell) => within(cell).queryByRole('checkbox', { name: 'Mark Water plants not done' }));
    const plants = await todoMain('Water plants');
    fireEvent.pointerDown(plants, { button: 0, pointerType: 'mouse', clientX: friday * 100 + 50, clientY: 10 });
    fireEvent.pointerMove(globalThis as unknown as Window, { clientX: friday * 100 - 150, clientY: 10 });
    fireEvent.pointerUp(globalThis as unknown as Window, { clientX: friday * 100 - 150, clientY: 10 });
    // A task with a time keeps it.
    await waitFor(() => expect(planner.changes.at(-1)).toEqual({ id: 't3', body: { dueAt: '2026-12-16T17:00:00.000Z' } }));
  });

  it('blocks time for a to-do in the editor, and opens the task', async () => {
    await show({ view: 'week', date: '2026-12-16' });
    fireEvent.click(await todoMain('Call the vendor'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Block time' }));
    const editor = await screen.findByRole('dialog', { name: 'New event' });
    expect(within(editor).getByRole<HTMLInputElement>('textbox', { name: 'Title' }).value).toBe('Call the vendor');
    expect(within(editor).getByDisplayValue(/\/lists\?note=t1$/)).toBeTruthy();
    fireEvent.click(within(editor).getByRole('button', { name: 'Cancel' }));

    fireEvent.click(await todoMain('Call the vendor'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Open task' }));
    // Without the Planner's section here, Lists opens it.
    await waitFor(() => expect(nav.urls.at(-1)).toBe('/lists?note=t1'));
  });

  it('moves a to-do from its menu, for keyboards and phones', async () => {
    await show({ view: 'week', date: '2026-12-16' });
    fireEvent.click(await todoMain('Pay rent'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Due tomorrow' }));
    await waitFor(() => expect(planner.changes).toEqual([{ id: 't2', body: { dueDate: '2026-12-17', dueAt: '2026-12-17T09:00:00.000Z' } }]));
  });

  it('fetches again when the server says a task changed', async () => {
    const socket = fakeSocket();
    await show({ view: 'week', date: '2026-12-16' });
    await box('Call the vendor');
    const before = planner.reads.length;
    planner.tasks[0] = { ...planner.tasks[0]!, text: 'Call the supplier' };
    socket.push({ type: 'live_state', topic: 'planner:ana', changed: { Task: '7' }, at: 1 });
    expect(await box('Call the supplier')).toBeTruthy();
    expect(planner.reads.length).toBeGreaterThan(before);
  });

  it('hides them with the To-dos switch', async () => {
    await show({ view: 'week', date: '2026-12-16' });
    await box('Call the vendor');
    const toggle = screen.getByRole('checkbox', { name: 'To-dos' });
    expect((toggle as HTMLInputElement).checked).toBe(true);
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.queryByRole('group', { name: 'To-dos' })).toBeNull());
  });
});

describe('to-dos in the month and the tasks view', () => {
  it('lists them in the month cells and drags one to another day', async () => {
    await show({ view: 'month', date: '2026-12-16' });
    const vendor = await todoMain('Call the vendor');
    const cell = vendor.closest<HTMLElement>('[data-cell]')!;
    const target = document.querySelector<HTMLElement>(`[data-cell="${Number(cell.dataset.cell) + 7}"]`)!;
    vi.spyOn(document, 'elementFromPoint').mockReturnValue(target);
    fireEvent.pointerDown(vendor, { button: 0, pointerType: 'mouse', clientX: 10, clientY: 10 });
    fireEvent.pointerMove(globalThis as unknown as Window, { clientX: 10, clientY: 200 });
    fireEvent.pointerUp(globalThis as unknown as Window, { clientX: 10, clientY: 200 });
    await waitFor(() => expect(planner.changes).toEqual([{ id: 't1', body: { dueDate: '2026-12-24', dueAt: '2026-12-24T09:00:00.000Z' } }]));
  });

  it('uses the same to-dos in the tasks view, with their lists', async () => {
    await show({ view: 'tasks', date: '2026-12-16' });
    const row = (await todoMain('Call the vendor')).closest<HTMLElement>('.cal-todo')!;
    expect(row.getAttribute('data-variant')).toBe('row');
    expect(within(row).getByText('Work')).toBeTruthy();
    // Overdue: on today's heading, first.
    const agenda = document.querySelector<HTMLElement>('.cal-agenda')!;
    const days = within(agenda).getAllByRole('heading', { level: 2 });
    expect(days[0]?.textContent).toMatch(/16 December|December 16/);
    expect(within(days[0]!.closest('section')!).getByRole('checkbox', { name: 'Mark Pay rent done' })).toBeTruthy();
  });

  it('stays as before with the Planner off', async () => {
    delete meFlags['planner'];
    const { view } = await show({ view: 'week', date: '2026-12-16' });
    await screen.findByRole('button', { name: /^Design review,/ });
    expect(screen.queryByRole('group', { name: 'To-dos' })).toBeNull();
    expect(view.container.querySelector('.cal-ev[data-copy="list"]')).toBeTruthy();
    expect(planner.reads).toHaveLength(0);
  });
});
