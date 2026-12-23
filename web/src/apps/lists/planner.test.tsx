// The Planner's parts of a list (the planner flag on), against the engine and
// the in-memory Lists server: a task line read as it is typed (chips, Enter
// sets the fields, Undo puts the words back, ✕ keeps words), the chips beside
// a task ("2 of 5", "2 of 3", Take it), the Board (drag a card, arrow keys),
// what each person may do in the list's settings, comments, and Save as
// template. With the flag off none of it shows.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEngine, stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { toasts } from '@kit/toast';
import { addDays, localTimeZone, todayIn, toISODate } from '@lib/time';
import { FakeLists, itemRecord, listRecord, nav, renderScreen, seedLists, testFlags, testPlugins, warmUp } from './fixtures';
import source from './source';

vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));

const NOW = new Date('2026-12-22T10:00:00Z');

let lists: FakeLists;
let server: FakeJmap;

async function show(initial: Record<string, string>, more?: (lists: FakeLists) => void) {
  server = new FakeJmap();
  lists = new FakeLists();
  seedLists(lists);
  more?.(lists);
  lists.serve(server);
  startTestEngine({ server, sources: [source] });
  await renderScreen(initial);
}

const sets = (type: string) => lists.sets.filter((call) => call.type === type);
const updates = (type: string, id: string) => sets(type).flatMap((call) => (call.update?.[id] ? [call.update[id]] : []));
async function settled() {
  await waitFor(() => expect(getEngine().outbox.value).toHaveLength(0));
}

/** A DataTransfer stand-in (happy-dom's drag events carry none). */
function transfer() {
  const data = new Map<string, string>();
  return { setData: (type: string, value: string) => data.set(type, value), getData: (type: string) => data.get(type) ?? '', effectAllowed: 'all', dropEffect: 'move' };
}

describe('lists with the Planner', () => {
  beforeAll(warmUp);
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(NOW);
    testFlags['planner'] = true;
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
  });
  afterEach(async () => {
    cleanup();
    stopEngine();
    delete testFlags['planner'];
    for (const name of Object.keys(testPlugins)) delete testPlugins[name];
    vi.useRealTimers();
    (await import('./data/store')).resetEdits();
    (await import('./ui/outline/capture')).resetKept();
  });

  it('shows what a task line says as it is typed; Enter sets it, Undo puts the words back', async () => {
    await show({ id: 'L1' });
    const milk = await screen.findByDisplayValue<HTMLTextAreaElement>('Milk');
    milk.focus();
    fireEvent.focus(milk);
    fireEvent.input(milk, { target: { value: 'Milk tomorrow !high #dairy' } });
    const chips = await screen.findByRole('group', { name: 'Read from the words' });
    expect([...chips.querySelectorAll('.lists-capture-chip')].map((chip) => chip.getAttribute('data-kind'))).toEqual(['due', 'priority', 'label']);
    await settled();
    milk.setSelectionRange(milk.value.length, milk.value.length);
    fireEvent.keyDown(milk, { key: 'Enter' });
    const tomorrow = toISODate(addDays(todayIn(localTimeZone()), 1));
    await waitFor(() => expect(updates('ListItem', 'i1').some((patch) => patch['priority'] === 'high')).toBe(true));
    const set = updates('ListItem', 'i1').find((patch) => patch['priority'] === 'high');
    // A day without a time: dueDate with it (sending dueAt alone would clear it).
    expect(set).toMatchObject({ text: 'Milk', dueDate: tomorrow, labels: ['dairy'] });
    expect(typeof set?.['dueAt']).toBe('string');
    const undo = await screen.findByRole('button', { name: 'Undo' });
    fireEvent.click(undo);
    await waitFor(() => expect(updates('ListItem', 'i1').some((patch) => patch['text'] === 'Milk tomorrow !high #dairy')).toBe(true));
    expect(updates('ListItem', 'i1').find((patch) => patch['text'] === 'Milk tomorrow !high #dairy')).toMatchObject({ dueAt: null, dueDate: null, priority: 'none', labels: [] });
  });

  it('keeps words as words after ✕ on their chip', async () => {
    await show({ id: 'L1' });
    const milk = await screen.findByDisplayValue<HTMLTextAreaElement>('Milk');
    milk.focus();
    fireEvent.focus(milk);
    fireEvent.input(milk, { target: { value: 'Milk tomorrow' } });
    const chips = await screen.findByRole('group', { name: 'Read from the words' });
    fireEvent.click(within(chips).getByRole('button', { name: /^Keep “.+” as words$/ }));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Read from the words' })).toBeNull());
    await settled();
    milk.setSelectionRange(milk.value.length, milk.value.length);
    fireEvent.keyDown(milk, { key: 'Enter' });
    await waitFor(() => expect(sets('ListItem').some((call) => Object.keys(call.create ?? {}).length === 1)).toBe(true));
    expect(updates('ListItem', 'i1').some((patch) => 'dueAt' in patch)).toBe(false);
    expect(lists.get('ListItem', 'L1', 'i1')?.['text']).toBe('Milk tomorrow');
  });

  it('shows sub-tasks done, people finished, and Take it on a task nobody has', async () => {
    await show({ id: 'L1' }, (store) =>
      store.put('ListItem', 'L1', [
        itemRecord('L1', 'i1', 'Milk', 'a', { allMustFinish: true, assignees: [{ user: 'ana', doneAt: null }, { user: 'ben', doneAt: '2026-12-21T09:00:00Z' }, { user: 'cleo', doneAt: '2026-12-21T10:00:00Z' }] }),
        itemRecord('L1', 'i3', 'Rye', 'c', { depth: 1, done: true }),
        itemRecord('L1', 'i4', 'Oats', 'd', { depth: 1 }),
        itemRecord('L1', 'i5', 'Eggs', 'e'),
      ]),
    );
    const milk = (await screen.findByDisplayValue('Milk')).closest('li')!;
    expect(within(milk).getByRole('button', { name: '2 of 3 people finished their part' })).toBeTruthy();
    const bread = screen.getByDisplayValue('Bread').closest('li')!;
    // Bread's lines under it: one of two done.
    expect(within(bread).getByTitle('1 of 2 sub-tasks done').textContent).toContain('1 of 2');
    const eggs = screen.getByDisplayValue('Eggs').closest('li')!;
    fireEvent.click(within(eggs).getByRole('button', { name: 'Take “Eggs”' }));
    await waitFor(() => expect(updates('ListItem', 'i5').some((patch) => patch['take'] === true)).toBe(true));
    // My part of an everyone-must-finish task: its box ticks my part only.
    fireEvent.click(within(milk).getByRole('checkbox'));
    await waitFor(() => expect(updates('ListItem', 'i1').some((patch) => patch['finish'] === true)).toBe(true));
    expect(updates('ListItem', 'i1').find((patch) => patch['finish'] === true)).not.toHaveProperty('done');
  });

  it('moves a card to another column on the Board, by dragging or with the arrow keys', async () => {
    await show({ id: 'L1' });
    await screen.findByDisplayValue('Milk');
    fireEvent.click(screen.getByRole('tab', { name: /Board/ }));
    const board = await screen.findByRole('region', { name: 'Board' });
    const milk = within(board).getByRole('listitem', { name: 'Milk, To do' });
    const doing = within(board).getByRole('region', { name: /^Doing/ });
    const dataTransfer = transfer();
    fireEvent.dragStart(milk, { dataTransfer });
    fireEvent.dragOver(doing, { dataTransfer });
    expect(doing.hasAttribute('data-over')).toBe(true);
    fireEvent.drop(doing, { dataTransfer });
    await waitFor(() => expect(updates('ListItem', 'i1').some((patch) => patch['status'] === 'doing')).toBe(true));
    await waitFor(() => expect(within(board).getByRole('region', { name: /^Doing, 1 task/ })).toBeTruthy());
    const bread = within(board).getByRole('listitem', { name: 'Bread, To do' });
    fireEvent.keyDown(bread, { key: 'ArrowRight' });
    await waitFor(() => expect(updates('ListItem', 'i2').some((patch) => patch['status'] === 'doing')).toBe(true));
  });

  it('sets what each person may do in the list settings', async () => {
    await show({ id: 'L1' }, (store) => store.put('List', 'me', [listRecord('L1', 'Groceries', { groupId: 'G1', participants: ['ben', 'cleo'], itemCount: 3 })]));
    await screen.findByDisplayValue('Milk');
    fireEvent.click(screen.getByRole('button', { name: 'More for this list' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'List settings' }));
    const roles = await screen.findByRole('list', { name: 'What people may do' });
    const ben = within(roles).getByRole('combobox', { name: 'What ben may do' });
    fireEvent.change(ben, { target: { value: 'commenter' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(updates('List', 'L1').some((patch) => patch['roles'])).toBe(true));
    expect(updates('List', 'L1').find((patch) => patch['roles'])?.['roles']).toMatchObject({ ben: 'commenter' });
  });

  it("shows a line's comments in its details and adds one", async () => {
    const posted: unknown[] = [];
    await show({ id: 'L1' }, () => undefined);
    server.route('GET', '/api/next/lists/L1/items/i1/comments', () => ({ comments: [{ id: 'c1', author: 'ben', body: 'Get oat milk', createdAt: '2026-12-21T09:00:00Z', editedAt: null }] }));
    server.route('POST', '/api/next/lists/L1/items/i1/comments', ({ body }) => {
      posted.push(body);
      return { id: 'c2', author: 'ana', body: (body as { body: string }).body, createdAt: '2026-12-22T10:00:00Z', editedAt: null };
    });
    const row = (await screen.findByDisplayValue('Milk')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Line actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Details/ }));
    const comments = await screen.findByRole('region', { name: 'Comments' });
    expect(await within(comments).findByText('Get oat milk')).toBeTruthy();
    fireEvent.input(within(comments).getByRole('textbox', { name: 'Add a comment' }), { target: { value: 'On it' } });
    fireEvent.click(within(comments).getByRole('button', { name: 'Comment' }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ body: 'On it' });
    expect(await within(comments).findByText('On it')).toBeTruthy();
  });

  it('offers Send to chat in a task’s menu when the person has Chat (the direct_messages plugin)', async () => {
    const menuOf = async () => {
      const row = (await screen.findByDisplayValue('Milk')).closest('li')!;
      fireEvent.click(within(row).getByRole('button', { name: 'Line actions' }));
      return within(await screen.findByRole('menu')).queryAllByRole('menuitem').map((item) => item.textContent ?? '');
    };
    await show({ id: 'L1' });
    expect(await menuOf()).not.toContain('Send to chat');
    cleanup();
    stopEngine();
    testPlugins['direct_messages'] = true;
    await show({ id: 'L1' });
    expect(await menuOf()).toContain('Send to chat');
  });

  it('saves a list as a template, copied on the server', async () => {
    await show({ id: 'L1' });
    await screen.findByDisplayValue('Milk');
    fireEvent.click(screen.getByRole('button', { name: 'More for this list' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Save as template' }));
    await waitFor(() => expect(sets('List').some((call) => Object.keys(call.create ?? {}).length === 1)).toBe(true));
    const [made] = sets('List').flatMap((call) => Object.values(call.create ?? {}));
    expect(made).toMatchObject({ copyOf: 'L1', isTemplate: true, visibility: 'private', title: 'Groceries' });
  });

  it("says in words why the server refused a task change", async () => {
    const { EngineError } = await import('@engine');
    const { refusal } = await import('./data/store');
    expect(refusal(new EngineError({ code: 'jmap', items: { i1: { type: 'invalidProperties', description: 'repeat_needs_due' } } }))).toBe('A repeating task needs a due date first.');
    expect(refusal(new EngineError({ code: 'jmap', items: { i1: { type: 'invalidProperties', description: 'bad_dependency: i2' } } }))).toBe("A task can't wait on itself, or on one that waits on it.");
    expect(refusal(new EngineError({ code: 'forbidden', status: 403, reason: 'not_allowed' }))).toBe("You can't make that change on this list.");
  });

  it('adds one task when Add is pressed, though the press also submits the form', async () => {
    // Staging: Enter in My tasks' add box (or a press on Add) made the task twice.
    server = new FakeJmap();
    lists = new FakeLists();
    seedLists(lists);
    lists.serve(server);
    startTestEngine({ server, sources: [source] });
    const { QuickAdd } = await import('./ui/QuickAdd');
    render(<QuickAdd listId="L1" />);
    const field = await screen.findByRole('textbox', { name: 'New task' });
    fireEvent.input(field, { target: { value: 'Post the letters' } });
    const add = screen.getByRole('button', { name: 'Add' });
    await waitFor(() => expect(add.hasAttribute('disabled')).toBe(false));
    // What a browser does: the click, then the form's submit.
    fireEvent.click(add);
    fireEvent.submit(add.closest('form') as HTMLFormElement);
    await waitFor(() => expect(sets('ListItem').length).toBeGreaterThan(0));
    await settled();
    const made = sets('ListItem').flatMap((call) => Object.values(call.create ?? {}));
    expect(made.filter((item) => item['text'] === 'Post the letters')).toHaveLength(1);
  });

  it('gives a task added from My tasks to whoever adds it when the words name nobody', async () => {
    // Staging: under "Assigned to me" a task added with no @person left the view.
    server = new FakeJmap();
    lists = new FakeLists();
    seedLists(lists);
    lists.serve(server);
    startTestEngine({ server, sources: [source] });
    const { QuickAdd } = await import('./ui/QuickAdd');
    render(<QuickAdd listId="L1" assignTo="ana" />);
    const field = await screen.findByRole('textbox', { name: 'New task' });
    fireEvent.input(field, { target: { value: 'Post the letters' } });
    const add = screen.getByRole('button', { name: 'Add' });
    await waitFor(() => expect(add.hasAttribute('disabled')).toBe(false));
    fireEvent.click(add);
    await waitFor(() => expect(sets('ListItem').length).toBeGreaterThan(0));
    await settled();
    const made = sets('ListItem').flatMap((call) => Object.values(call.create ?? {}));
    expect(made.find((item) => item['text'] === 'Post the letters')?.['assignees']).toEqual(['ana']);
  });

  it('keeps lists as they were with the flag off', async () => {
    delete testFlags['planner'];
    await show({ id: 'L1' });
    const milk = await screen.findByDisplayValue<HTMLTextAreaElement>('Milk');
    expect(screen.queryByRole('tab', { name: /Board/ })).toBeNull();
    milk.focus();
    fireEvent.focus(milk);
    fireEvent.input(milk, { target: { value: 'Milk tomorrow' } });
    await settled();
    expect(screen.queryByRole('group', { name: 'Read from the words' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Take “Rye”' })).toBeNull();
  });
});
