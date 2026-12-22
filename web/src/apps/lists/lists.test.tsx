// The Lists screen against the engine and an in-memory Lists server: the rail,
// typing and splitting lines, ticking and indenting, deleting with Undo, a
// list someone else owns, a link to a line alone, and a new list.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEngine, stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { toasts } from '@kit/toast';
import { FakeLists, nav, renderScreen, seedLists, warmUp } from './fixtures';
import manifest from './manifest';
import source from './source';

vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));

let lists: FakeLists;

async function show(initial: Record<string, string>) {
  const server = new FakeJmap();
  lists = new FakeLists();
  seedLists(lists);
  lists.serve(server);
  startTestEngine({ server, sources: [source] });
  await renderScreen(initial);
}

const line = (name: string) => screen.getByDisplayValue<HTMLTextAreaElement>(name);
/** Once nothing waits to be sent and the server's list was asked for after the last change. */
async function settled() {
  await waitFor(() => {
    expect(getEngine().outbox.value).toHaveLength(0);
    expect(lists.queried).toBeGreaterThan(lists.queriedAtSet);
  });
  await new Promise((settle) => setTimeout(settle, 50));
}
/** The text of every line in the outline, top to bottom. */
const lines = () => [...document.querySelectorAll<HTMLTextAreaElement>('.lists-item textarea')].map((field) => field.value);
const sets = (type: string) => lists.sets.filter((call) => call.type === type);

describe('lists screen', () => {
  beforeAll(warmUp);
  beforeEach(() => {
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
  });
  afterEach(async () => {
    // Unmount first: the screen reads the engine as it renders.
    cleanup();
    stopEngine();
    // Loaded here: importing it up top would run the '@shell' mock before the fixtures load.
    (await import('./data/store')).resetEdits();
  });

  it('has its route, and lists your lists by group', async () => {
    expect(manifest.routes[0]?.path).toBe('/lists');
    await show({});
    expect(screen.getByRole('heading', { level: 1, name: 'Lists' })).toBeTruthy();
    const rail = await screen.findByRole('navigation', { name: 'Your lists' });
    expect(await within(rail).findByRole('link', { name: /Groceries/ })).toBeTruthy();
    expect(within(rail).getByRole('link', { name: /Team plan/ })).toBeTruthy();
    expect(await within(rail).findByRole('button', { name: /^Home/ })).toBeTruthy();
    expect(screen.getByText('Pick a list')).toBeTruthy();
  });

  it('splits a line with Enter and saves what is typed into the new one', async () => {
    await show({ id: 'L1' });
    const milk = await screen.findByDisplayValue<HTMLTextAreaElement>('Milk');
    milk.focus();
    milk.setSelectionRange(4, 4);
    fireEvent.keyDown(milk, { key: 'Enter' });
    await waitFor(() => expect(sets('ListItem').some((call) => Object.keys(call.create ?? {}).length === 1)).toBe(true));
    const [created] = sets('ListItem').flatMap((call) => Object.entries(call.create ?? {}));
    const [id, props] = created ?? ['', {}];
    expect(props).toMatchObject({ id, text: '', kind: 'checkbox', depth: 0 });
    // Between Milk ('a') and Bread ('b').
    expect(String(props['order']) > 'a' && String(props['order']) < 'b').toBe(true);
    await waitFor(() => expect(document.activeElement).not.toBe(milk));
    const fresh = document.activeElement as HTMLTextAreaElement;
    fireEvent.input(fresh, { target: { value: 'Eggs' } });
    await waitFor(() => expect(lists.get('ListItem', 'L1', id)?.['text']).toBe('Eggs'));
    const typed = sets('ListItem').find((call) => call.update?.[id]);
    expect(typeof typed?.update?.[id]?.['editedAt']).toBe('number');
    expect(typeof typed?.sentAt).toBe('number');
  });

  it("keeps a new line and its caret while the server's list catches up", async () => {
    await show({ id: 'L1' });
    const milk = await screen.findByDisplayValue<HTMLTextAreaElement>('Milk');
    const before = lines();
    lists.lag();
    milk.focus();
    milk.setSelectionRange(4, 4);
    fireEvent.keyDown(milk, { key: 'Enter' });
    await waitFor(() => expect(document.activeElement).not.toBe(milk));
    const fresh = document.activeElement as HTMLTextAreaElement;
    // The server took it and the engine stopped counting it as waiting, but the list's query doesn't have it yet.
    await settled();
    expect(fresh.isConnected).toBe(true);
    expect(document.activeElement).toBe(fresh);
    expect(lines()).toEqual([before[0], '', ...before.slice(1)]);
    // Caught up (another new line makes the engine ask again): still the same line, once.
    lists.catchUp();
    fireEvent.input(fresh, { target: { value: 'Eggs' } });
    await waitFor(() => expect(lists.all('ListItem', 'L1').some((item) => item['text'] === 'Eggs')).toBe(true));
    fresh.setSelectionRange(4, 4);
    fireEvent.keyDown(fresh, { key: 'Enter' });
    await waitFor(() => expect(lines()).toHaveLength(before.length + 2));
    await settled();
    expect(fresh.isConnected).toBe(true);
    expect(lines()).toEqual([before[0], 'Eggs', '', ...before.slice(1)]);
  });

  it('takes a new line away again when the caret leaves it empty, and keeps one with words in it', async () => {
    await show({ id: 'L1' });
    const milk = await screen.findByDisplayValue<HTMLTextAreaElement>('Milk');
    const before = lines();
    const enterAtEnd = async (field: HTMLTextAreaElement) => {
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
      fireEvent.keyDown(field, { key: 'Enter' });
      await waitFor(() => expect(document.activeElement).not.toBe(field));
      return document.activeElement as HTMLTextAreaElement;
    };
    const destroyed = () => sets('ListItem').flatMap((call) => call.destroy ?? []);
    // Enter at the end of a line, then the caret goes elsewhere: no blank line is left behind.
    const blank = await enterAtEnd(milk);
    await waitFor(() => expect(lines()).toEqual([before[0], '', ...before.slice(1)]));
    blank.blur();
    await waitFor(() => expect(lines()).toEqual(before));
    await settled();
    expect(destroyed()).toHaveLength(1);
    expect(lists.all('ListItem', 'L1').map((item) => item['text'])).toEqual(['Milk', 'Bread', 'Rye']);
    // Quietly: nothing to undo.
    expect(toasts.value).toHaveLength(0);
    // A new line with words in it stays when the caret leaves it.
    const eggs = await enterAtEnd(line('Milk'));
    fireEvent.input(eggs, { target: { value: 'Eggs' } });
    eggs.blur();
    await waitFor(() => expect(lists.all('ListItem', 'L1').some((item) => item['text'] === 'Eggs')).toBe(true));
    await settled();
    expect(destroyed()).toHaveLength(1);
    expect(lines()).toEqual([before[0], 'Eggs', ...before.slice(1)]);
  });

  it('ends a list with Enter on its new empty last line, leaving no blank line', async () => {
    await show({ id: 'L1' });
    const rye = await screen.findByDisplayValue<HTMLTextAreaElement>('Rye');
    const before = lines();
    rye.focus();
    rye.setSelectionRange(3, 3);
    fireEvent.keyDown(rye, { key: 'Enter' });
    await waitFor(() => expect(lines()).toEqual([...before, '']));
    await waitFor(() => expect(document.activeElement).not.toBe(rye));
    const blank = document.activeElement as HTMLTextAreaElement;
    // Enter in it: out a level (it was under Bread), then, on the list's last line, the list ends.
    fireEvent.keyDown(blank, { key: 'Enter' });
    await waitFor(() => expect(lists.all('ListItem', 'L1').find((item) => item['text'] === '')?.['depth']).toBe(0));
    blank.focus();
    fireEvent.keyDown(blank, { key: 'Enter' });
    await waitFor(() => expect(lines()).toEqual(before));
    await settled();
    expect(lists.all('ListItem', 'L1')).toHaveLength(3);
    expect(document.activeElement?.tagName).not.toBe('TEXTAREA');
  });

  it('ticks a line and indents another with its children', async () => {
    await show({ id: 'L1' });
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Mark done: Milk' }));
    await waitFor(() => expect(lists.get('ListItem', 'L1', 'i1')?.['done']).toBe(true));
    const bread = line('Bread');
    bread.focus();
    fireEvent.keyDown(bread, { key: 'Tab' });
    await waitFor(() => expect(lists.get('ListItem', 'L1', 'i2')?.['depth']).toBe(1));
    expect(lists.get('ListItem', 'L1', 'i3')?.['depth']).toBe(2);
  });

  it('deletes a line with its children, and Undo brings them back', async () => {
    await show({ id: 'L1' });
    const row = (await screen.findByDisplayValue('Bread')).closest('li');
    fireEvent.click(within(row!).getByRole('button', { name: 'Line actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Delete with its lines/ }));
    await waitFor(() => expect(lists.get('ListItem', 'L1', 'i2')).toBeUndefined());
    expect(lists.get('ListItem', 'L1', 'i3')).toBeUndefined();
    await waitFor(() => expect(screen.queryByDisplayValue('Bread')).toBeNull());
    fireEvent.click(await screen.findByRole('button', { name: /Undo/ }));
    await waitFor(() => expect(lists.get('ListItem', 'L1', 'i2')?.['text']).toBe('Bread'));
    expect(lists.get('ListItem', 'L1', 'i3')).toMatchObject({ text: 'Rye', depth: 1, order: 'c' });
    expect(await screen.findByDisplayValue('Rye')).toBeTruthy();
  });

  it("shows someone else's read-only list without editing", async () => {
    await show({ id: 'L2' });
    const agenda = await screen.findByDisplayValue('Agenda');
    expect((agenda as HTMLTextAreaElement).readOnly).toBe(true);
    expect(screen.getByText('From ben')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Add a line/ })).toBeNull();
  });

  it('finds the list of a line linked alone', async () => {
    await show({ note: 'i3' });
    await waitFor(() => expect(nav.urls).toContain('/lists?id=L1&note=i3'));
    expect(await screen.findByDisplayValue('Rye')).toBeTruthy();
  });

  it('makes a new list and opens it', async () => {
    await show({});
    await screen.findByRole('link', { name: /Groceries/ });
    fireEvent.click(screen.getAllByRole('button', { name: 'New list' })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'New list' });
    fireEvent.input(within(dialog).getByRole('textbox', { name: /Name/ }), { target: { value: 'Trip' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create list' }));
    await waitFor(() => expect(nav.urls.some((url) => /^\/lists\?id=L1\d\d$/.test(url))).toBe(true));
    const made = sets('List').flatMap((call) => Object.values(call.create ?? {}));
    expect(made[0]).toMatchObject({ title: 'Trip', kind: 'todo', visibility: 'private' });
  });
});
