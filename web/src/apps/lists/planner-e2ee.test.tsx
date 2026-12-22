// The Planner's parts of an end-to-end list, with a stand-in for lib/e2ee:
// comments are sealed under an id claimed first and show opened; a task's
// words go to the calendars as its calendar title (unless the list hides
// them), while the text itself goes sealed; typed words still set the
// task's fields.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { signal } from '@preact/signals';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEngine, stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { toasts } from '@kit/toast';
import { FakeLists, itemRecord, listRecord, nav, renderScreen, seedLists, warmUp } from './fixtures';
import source from './source';

vi.mock('@shell', async (importOriginal) => {
  const shell = (await import('./fixtures')).mockShell(await importOriginal());
  return { ...shell, useMe: () => ({ ...shell.useMe(), flags: { e2ee: true, planner: true } }) };
});

// ---- a stand-in for lib/e2ee: "sealing" is reversible base64 bound to space and field

const b64 = (text: string) => btoa(String.fromCodePoint(...new TextEncoder().encode(text))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const unb64 = (text: string) => new TextDecoder().decode(Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.codePointAt(0) ?? 0));
function fakeSeal(space: string, field: string, text: string): string {
  const body = b64([space, field, text, 'padding-padding'].join('|'));
  return `e2e1.1.AAAAAAAAAAAAAAAA.${body}`;
}
function fakeOpen(space: string, field: string, sealed: string): string {
  const [where, name, text] = unb64(sealed.split('.')[3] ?? '').split('|');
  if (where !== space || name !== field) throw new Error('wrong field');
  return text ?? '';
}

const searchPut = vi.fn((_doc: unknown) => Promise.resolve());
const keysRequest = vi.fn((_method: string, _path: string, _body?: unknown): Promise<unknown> => Promise.resolve({ done: { lists: [], items: [], events: [] }, conflicts: {}, refused: {} }));
const fakeLib = {
  e2ee: { state: signal('on') },
  space: (id: string) => spaceOf(id),
  search: { put: searchPut, remove: vi.fn(() => Promise.resolve()), removeSpace: vi.fn(() => Promise.resolve()), query: vi.fn(() => Promise.resolve([])) },
  keysRequest,
  signMessage: () => ({ dev: 'D'.repeat(22), sig: 'S'.repeat(86) }),
};
/** Sealing waits for this (a slow device: a test holds it closed). */
const sealing: { gate: Promise<void> | null } = { gate: null };
/** One handle per space, like lib/e2ee. Its status is unknown until refresh() asks the server (keys kept here open fields without asking). */
const handles = new Map<string, ReturnType<typeof makeSpace>>();
function spaceOf(id: string): ReturnType<typeof makeSpace> {
  const found = handles.get(id) ?? makeSpace(id);
  handles.set(id, found);
  return found;
}
function makeSpace(id: string) {
  const status = signal({ e2e: false, ready: false, waiting: [] as string[], epoch: 0 });
  return {
    id,
    status,
    refresh: () => {
      status.value = { e2e: true, ready: true, waiting: [], epoch: 1 };
      return Promise.resolve();
    },
    ensure: () => Promise.resolve(true),
    seal: async (field: string, text: string) => {
      await sealing.gate;
      return fakeSeal(id, field, text);
    },
    open: (field: string, sealed: string) => Promise.resolve(fakeOpen(id, field, sealed)),
    sealJSON: (field: string, value: unknown) => Promise.resolve(fakeSeal(id, field, JSON.stringify(value))),
    openJSON: (field: string, sealed: string) => Promise.resolve(JSON.parse(fakeOpen(id, field, sealed)) as unknown),
    sealPush: (n: { title: string; body: string }) => Promise.resolve({ v: 1, space: id, e: 1, iv: 'iv', ct: b64(`${n.title}|${n.body}`) }),
  };
}
vi.mock('@kit/e2ee/lib', () => ({ loadE2EE: () => Promise.resolve(fakeLib), settle: (work: () => unknown) => Promise.resolve().then(work), forgetE2EE: () => undefined }));
vi.mock('@lib/e2ee', () => ({ space: fakeLib.space, keysRequest: (method: string, path: string, body?: unknown) => keysRequest(method, path, body) }));

let lists: FakeLists;
let server: FakeJmap;
const SPACE = 'list:L9';

async function show(initial: Record<string, string>, hideTitles = false) {
  server = new FakeJmap();
  lists = new FakeLists();
  seedLists(lists);
  lists.put('List', 'me', [listRecord('L9', fakeSeal(SPACE, 'title', 'Party'), { e2e: true, visibility: 'private', participants: ['ben'], itemCount: 2, hideCalendarTitles: hideTitles })]);
  lists.put('ListItem', 'L9', [itemRecord('L9', 'k1', fakeSeal(SPACE, 'item:k1:text', 'Buy cake'), 'a'), itemRecord('L9', 'k2', fakeSeal(SPACE, 'item:k2:text', 'Hide balloons'), 'b')]);
  lists.serve(server);
  server.route('POST', '/api/next/lists/e2ee/claim', () => ({ id: 'claimedAAAA1' }));
  server.route('GET', '/api/next/lists/e2ee/events', () => ({ events: [] }));
  startTestEngine({ server, sources: [source] });
  await renderScreen(initial);
}

const sets = (type: string) => lists.sets.filter((call) => call.type === type);
const updates = (id: string) => sets('ListItem').flatMap((call) => (call.update?.[id] ? [call.update[id]] : []));

describe('end-to-end lists with the Planner', () => {
  beforeAll(warmUp);
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-12-22T10:00:00Z'));
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
    handles.clear();
    (await import('./e2ee/sealed')).forgetOpened();
  });
  afterEach(async () => {
    cleanup();
    stopEngine();
    vi.useRealTimers();
    (await import('./data/store')).resetEdits();
    (await import('./ui/outline/capture')).resetKept();
  });

  it('shows sealed comments opened and seals a new one under a claimed id', async () => {
    const posted: Record<string, unknown>[] = [];
    await show({ id: 'L9' });
    server.route('GET', '/api/next/lists/L9/items/k1/comments', () => ({ comments: [{ id: 'c1', author: 'ben', body: fakeSeal(SPACE, 'comment:c1', 'Chocolate please'), createdAt: '2026-12-21T09:00:00Z', editedAt: null }] }));
    server.route('POST', '/api/next/lists/L9/items/k1/comments', ({ body }) => {
      const sent = body as Record<string, unknown>;
      posted.push(sent);
      return { id: sent['id'], author: 'ana', body: sent['body'], createdAt: '2026-12-22T10:00:00Z', editedAt: null };
    });
    const row = (await screen.findByDisplayValue('Buy cake')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Line actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Details/ }));
    const comments = await screen.findByRole('region', { name: 'Comments' });
    expect(await within(comments).findByText('Chocolate please')).toBeTruthy();
    fireEvent.input(within(comments).getByRole('textbox', { name: 'Add a comment' }), { target: { value: 'With candles' } });
    fireEvent.click(within(comments).getByRole('button', { name: 'Comment' }));
    await waitFor(() => expect(posted).toHaveLength(1));
    const [sent] = posted;
    expect(sent?.['id']).toBe('claimedAAAA1');
    expect(sent?.['body']).toBe(fakeSeal(SPACE, 'comment:claimedAAAA1', 'With candles'));
    expect(JSON.stringify(sent)).not.toContain('With candles');
    expect(await within(comments).findByText('With candles')).toBeTruthy();
  });

  it("sends a task's words for the calendars beside its sealed text, and sets its fields from them", async () => {
    await show({ id: 'L9' });
    const cake = await screen.findByDisplayValue<HTMLTextAreaElement>('Buy cake');
    cake.focus();
    fireEvent.focus(cake);
    fireEvent.input(cake, { target: { value: 'Buy cake fri !urgent' } });
    expect(await screen.findByRole('group', { name: 'Read from the words' })).toBeTruthy();
    await waitFor(() => expect(getEngine().outbox.value).toHaveLength(0));
    cake.setSelectionRange(cake.value.length, cake.value.length);
    fireEvent.keyDown(cake, { key: 'Enter' });
    await waitFor(() => expect(updates('k1').some((patch) => patch['priority'] === 'urgent')).toBe(true));
    const set = updates('k1').find((patch) => patch['priority'] === 'urgent');
    expect(set?.['text']).toBe(fakeSeal(SPACE, 'item:k1:text', 'Buy cake'));
    expect(set?.['calendarTitle']).toBe('Buy cake');
    expect(typeof set?.['dueDate']).toBe('string');
  });

  it('sends the calendar titles of open tasks with a due date once a list moves to end-to-end', async () => {
    await show({ id: 'L9' });
    lists.put('List', 'me', [listRecord('L8', 'Chores', { e2e: true, visibility: 'private', participants: ['ben'], itemCount: 3 })]);
    lists.put('ListItem', 'L8', [
      itemRecord('L8', 'p1', 'Pay rent\nby transfer', 'a', { dueAt: '2026-12-24T09:00:00Z' }),
      itemRecord('L8', 'p2', 'Water plants', 'b'),
      itemRecord('L8', 'p3', 'Old bill', 'c', { dueAt: '2026-12-20T09:00:00Z', done: true }),
    ]);
    // How many line changes had landed when the list's own title moved (it is matched on the list's updatedAt).
    let changedFirst = -1;
    keysRequest.mockImplementation(async (_method, _path, body) => {
      const sent = body as { items?: { id: string }[]; lists?: { id: string }[] };
      if (sent.lists) {
        await new Promise((done) => setTimeout(done, 50));
        changedFirst = sets('ListItem').length;
      }
      return { done: { lists: (sent.lists ?? []).map((one) => one.id), items: (sent.items ?? []).map((one) => one.id), events: [] }, conflicts: {}, refused: {} };
    });
    const { moveList } = await import('./e2ee/migrate');
    // Staging: the move sent only sealed words, so every entry said "Aird task" until the task changed.
    expect(await moveList('L8')).toBe(true);
    await waitFor(() => expect(updates('p1')).toEqual([{ calendarTitle: 'Pay rent' }]));
    // Staging, on a phone: sent before the title moved, they made that move fail (the list had changed).
    expect(changedFirst).toBe(0);
    expect(updates('p2')).toEqual([]);
    expect(updates('p3')).toEqual([]);
    keysRequest.mockImplementation(() => Promise.resolve({ done: { lists: [], items: [], events: [] }, conflicts: {}, refused: {} }));
  });

  it('sends no calendar title when the list hides task titles from calendars', async () => {
    await show({ id: 'L9' }, true);
    const cake = await screen.findByDisplayValue<HTMLTextAreaElement>('Buy cake');
    cake.focus();
    fireEvent.focus(cake);
    fireEvent.input(cake, { target: { value: 'Buy cake fri' } });
    await screen.findByRole('group', { name: 'Read from the words' });
    await waitFor(() => expect(getEngine().outbox.value).toHaveLength(0));
    cake.setSelectionRange(cake.value.length, cake.value.length);
    fireEvent.keyDown(cake, { key: 'Enter' });
    await waitFor(() => expect(updates('k1').some((patch) => typeof patch['dueAt'] === 'string')).toBe(true));
    expect(updates('k1').some((patch) => 'calendarTitle' in patch)).toBe(false);
    expect(screen.getByText(/calendar/i, { selector: '.lists-e2ee-calendar, .lists-e2ee-calendar *' })).toBeTruthy();
  });
});
