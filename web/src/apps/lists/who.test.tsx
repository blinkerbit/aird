// Who changed what in a shared list, against the engine, the in-memory Lists
// server and a stand-in for the activity API (docs/blinks-notifications-api.md):
// the "since you last looked" line, row marks, ghost rows with Restore, Show
// only changes, live washes, seen only while focused, the Activity panel,
// rail counts and the nav badge.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { FakeJmap, fakeSocket, startTestEngine } from '@engine/testing';
import { toasts } from '@kit/toast';
import { resetUnread } from './data/activity';
import { FakeActivity, FakeLists, FakeObserver, fakeChatSocket, itemRecord, nav, renderScreen, seedLists, warmUp } from './fixtures';
import manifest from './manifest';
import source from './source';

const badge = vi.hoisted(() => ({ calls: [] as [string, number][] }));
vi.mock('@shell', async (importOriginal) => {
  const shell = (await import('./fixtures')).mockShell(await importOriginal());
  return {
    ...shell,
    setBadge: (topic: string, count: number) => {
      badge.calls.push([topic, count]);
    },
  };
});

const HOUR = 3_600_000;
const PEOPLE = [
  { username: 'asha', name: 'Asha Rao' },
  { username: 'ravi', name: 'Ravi Kumar' },
  { username: 'ana', name: 'Ana' },
];

let lists: FakeLists;
let act: FakeActivity;
let socket: ReturnType<typeof fakeChatSocket>;

/** Yesterday at 18:40 here. */
function yesterdayEvening(): number {
  const at = new Date();
  at.setDate(at.getDate() - 1);
  at.setHours(18, 40, 0, 0);
  return at.getTime();
}

function reply(extra: Record<string, unknown>): Record<string, unknown> {
  const marks = (extra['marks'] as unknown[] | undefined) ?? [];
  const removed = (extra['removed'] as unknown[] | undefined) ?? [];
  return { listId: 'L1', seenAt: yesterdayEvening(), changes: marks.length + removed.length, marks: [], removed: [], entries: [], people: PEOPLE, ...extra };
}

/** Groceries with three more lines: Milk, Bread, Rye (under Bread), Eggs, Butter, Jam. */
async function show(initial: Record<string, string>, activity?: Record<string, unknown>) {
  const server = new FakeJmap();
  lists = new FakeLists();
  seedLists(lists);
  lists.put('ListItem', 'L1', [itemRecord('L1', 'i4', 'Eggs', 'd'), itemRecord('L1', 'i5', 'Butter', 'e'), itemRecord('L1', 'i6', 'Jam', 'f')]);
  lists.serve(server);
  act = new FakeActivity();
  if (activity) act.replies.set('L1', activity);
  act.serve(server);
  startTestEngine({ server, sources: [source] });
  await renderScreen(initial);
}

const row = (text: string) => screen.getByDisplayValue(text).closest('li') as HTMLLIElement;
const lines = () => [...document.querySelectorAll<HTMLTextAreaElement>('.lists-item textarea')].map((field) => field.value);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const listFrame = (listId = 'L1') => ({ type: 'live_state', topic: 'lists', accountId: listId, changed: { ListItem: `s${Date.now()}` }, at: Date.now() });

describe('who changed what', () => {
  beforeAll(warmUp);
  beforeEach(() => {
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
    badge.calls = [];
    FakeObserver.all.length = 0;
    socket = fakeChatSocket();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  });
  afterEach(async () => {
    cleanup();
    stopEngine();
    socket.remove();
    vi.unstubAllGlobals();
    resetUnread();
    (await import('./data/store')).resetEdits();
    (await import('@shell')).closePanel();
  });

  it('shows the since-you-last-looked line, and folds it once every change was on screen', async () => {
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    const now = Date.now();
    await show(
      { id: 'L1' },
      reply({
        marks: [
          { itemId: 'i1', change: 'checked', by: 'asha', at: now - HOUR },
          { itemId: 'i5', change: 'added', by: 'ravi', at: now - 2 * HOUR },
        ],
      }),
    );
    const line = await screen.findByRole('group', { name: 'Changes since you last looked' });
    expect(line.textContent).toMatch(/2 changes since yesterday/);
    expect(within(line).getByRole('img', { name: 'Asha Rao, Ravi Kumar' })).toBeTruthy();
    expect(within(line).getByRole('button', { name: 'Show only changes' })).toBeTruthy();
    // Scrolled past both changed rows: it folds 3 s later.
    await waitFor(() => expect(FakeObserver.all.some((observer) => observer.targets.size === 2)).toBe(true));
    FakeObserver.showAll();
    await sleep(2000);
    expect(screen.queryByRole('group', { name: 'Changes since you last looked' })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Changes since you last looked' })).toBeNull(), { timeout: 3000 });
    // The rows keep their marks while the list stays open.
    expect(row('Milk').dataset['change']).toBe('checked');
  });

  it('shows no line when nothing changed, and folds it at once on Mark as seen', async () => {
    await show({ id: 'L1' }, reply({}));
    await screen.findByDisplayValue('Milk');
    await waitFor(() => expect(act.count('activity:L1')).toBe(1));
    expect(screen.queryByRole('group', { name: 'Changes since you last looked' })).toBeNull();
    cleanup();
    stopEngine();

    await show({ id: 'L1' }, reply({ marks: [{ itemId: 'i2', change: 'edited', by: 'asha', at: Date.now(), before: 'Loaf' }] }));
    const line = await screen.findByRole('group', { name: 'Changes since you last looked' });
    expect(row('Bread').dataset['change']).toBe('edited');
    const seenBefore = act.count('seen:L1');
    fireEvent.click(within(line).getByRole('button', { name: 'Mark as seen' }));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Changes since you last looked' })).toBeNull());
    await waitFor(() => expect(act.count('seen:L1')).toBeGreaterThan(seenBefore));
    // Calm again: no mark, no avatar.
    expect(row('Bread').dataset['change']).toBeUndefined();
    expect(within(row('Bread')).queryByRole('button', { name: /by Asha Rao/ })).toBeNull();
  });

  it('marks each kind of change on its row, with the history and the old text of an edit', async () => {
    const now = Date.now();
    await show(
      { id: 'L1' },
      reply({
        marks: [
          { itemId: 'i1', change: 'checked', by: 'asha', at: now - HOUR },
          { itemId: 'i2', change: 'edited', by: 'asha', at: now - HOUR, before: 'Loaf' },
          { itemId: 'i4', change: 'added', by: 'ravi', at: now - 2 * HOUR },
          { itemId: 'i5', change: 'notes', by: 'ravi', at: now - 2 * HOUR },
          { itemId: 'i6', change: 'unchecked', by: 'asha', at: now - 2 * HOUR },
        ],
        entries: [
          { id: 'a_3', by: 'asha', at: now - HOUR, action: 'check', itemId: 'i1', text: 'Milk' },
          { id: 'a_2', by: 'asha', at: now - HOUR, action: 'edit', itemId: 'i2', text: 'Bread', before: 'Loaf', after: 'Bread' },
          { id: 'a_1', by: 'ravi', at: now - 3 * HOUR, action: 'add', itemId: 'i1', text: 'Milk' },
        ],
      }),
    );
    await screen.findByRole('group', { name: 'Changes since you last looked' });
    expect(row('Milk').dataset['change']).toBe('checked');
    expect(row('Bread').dataset['change']).toBe('edited');
    expect(row('Eggs').dataset['change']).toBe('added');
    expect(row('Butter').dataset['change']).toBe('notes');
    expect(row('Jam').dataset['change']).toBe('unchecked');
    expect(row('Rye').dataset['change']).toBeUndefined();
    // Each in the changer's colour (the same class on every row of one person).
    expect(row('Milk').className).toMatch(/lists-person-\d/);
    const asha = /lists-person-\d/.exec(row('Milk').className)?.[0];
    expect(row('Bread').className).toContain(asha);
    // A word only for new and edited rows.
    expect(within(row('Eggs')).getByText('new')).toBeTruthy();
    expect(within(row('Bread')).getByText('edited')).toBeTruthy();
    expect(within(row('Milk')).queryByText('new')).toBeNull();
    expect(within(row('Butter')).queryByText(/new|edited/)).toBeNull();
    // The avatar says who.
    const checked = within(row('Milk')).getByRole('button', { name: 'Checked by Asha Rao' });
    // Its history, oldest first.
    fireEvent.click(checked);
    const history = await screen.findByRole('tooltip');
    expect(history.textContent).toMatch(/^Ravi added · .+ → Asha checked · .+$/);
    fireEvent.click(checked);
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    // An edit shows the old text struck through.
    fireEvent.click(within(row('Bread')).getByRole('button', { name: 'Edited by Asha Rao' }));
    const edit = await screen.findByRole('tooltip');
    expect(edit.querySelector('s')?.textContent).toBe('Loaf');
    expect(edit.textContent).toContain('Bread');
    // Hovering a row shows its history too.
    fireEvent.click(within(row('Bread')).getByRole('button', { name: 'Edited by Asha Rao' }));
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    fireEvent.pointerEnter(row('Milk'), { pointerType: 'mouse' });
    expect((await screen.findByRole('tooltip')).textContent).toMatch(/Asha checked/);
    fireEvent.pointerLeave(row('Milk'), { pointerType: 'mouse' });
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  });

  it('shows removed items as a ghost row where they were, and Restore makes the item again', async () => {
    await show(
      { id: 'L1' },
      reply({
        removed: [
          {
            itemId: 'i9',
            by: 'ravi',
            at: Date.now() - HOUR,
            text: 'Biscuits',
            item: { text: 'Biscuits', kind: 'checkbox', done: true, depth: 0, order: 'bb', notes: 'the oat ones', labels: ['snacks'] },
          },
        ],
      }),
    );
    const ghost = await screen.findByRole('button', { name: /1 removed by Ravi/ });
    const ghostRow = ghost.closest('li') as HTMLLIElement;
    // Between Bread ('b') and Rye ('c').
    expect(ghostRow.previousElementSibling).toBe(row('Bread'));
    expect(ghostRow.nextElementSibling).toBe(row('Rye'));
    expect(screen.queryByText('Biscuits')).toBeNull();
    fireEvent.click(ghost);
    expect(screen.getByText('Biscuits').tagName).toBe('S');
    fireEvent.click(screen.getByRole('button', { name: 'Restore Biscuits' }));
    await waitFor(() => expect(lists.sets.some((call) => Object.values(call.create ?? {}).some((props) => props['text'] === 'Biscuits'))).toBe(true));
    const made = lists.sets.flatMap((call) => Object.values(call.create ?? {})).find((props) => props['text'] === 'Biscuits');
    expect(made).toMatchObject({ text: 'Biscuits', kind: 'checkbox', done: true, depth: 0, order: 'bb', notes: 'the oat ones', labels: ['snacks'] });
    expect(made?.['id']).not.toBe('i9');
    await screen.findByDisplayValue('Biscuits');
    expect(screen.queryByRole('button', { name: /removed by Ravi/ })).toBeNull();
  });

  it('offers no Restore to someone who may not edit the list', async () => {
    const server = new FakeJmap();
    lists = new FakeLists();
    seedLists(lists);
    lists.serve(server);
    act = new FakeActivity();
    act.replies.set('L2', {
      listId: 'L2',
      seenAt: null,
      changes: 1,
      removed: [{ itemId: 'j9', by: 'ben', at: Date.now(), text: 'Budget', item: { text: 'Budget', kind: 'bullet', depth: 0, order: 'b' } }],
      people: [{ username: 'ben', name: 'Ben' }],
    });
    act.serve(server);
    startTestEngine({ server, sources: [source] });
    await renderScreen({ id: 'L2' });
    expect((await screen.findByRole('group', { name: 'Changes since you last looked' })).textContent).toMatch(/1 change since you were added/);
    fireEvent.click(await screen.findByRole('button', { name: /1 removed by Ben/ }));
    expect(screen.getByText('Budget')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Restore/ })).toBeNull();
  });

  it('shows only the changes, with the rest folded into breaks, and everything again after', async () => {
    const now = Date.now();
    await show(
      { id: 'L1' },
      reply({
        marks: [
          { itemId: 'i1', change: 'checked', by: 'asha', at: now },
          { itemId: 'i5', change: 'added', by: 'ravi', at: now },
        ],
      }),
    );
    const only = await screen.findByRole('button', { name: 'Show only changes' });
    expect(lines()).toEqual(['Milk', 'Bread', 'Rye', 'Eggs', 'Butter', 'Jam']);
    fireEvent.click(only);
    await waitFor(() => expect(lines()).toEqual(['Milk', 'Butter']));
    expect(only.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: '… 3 more' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '… 1 more' })).toBeTruthy();
    // No structure editing on a part of the list.
    expect(screen.queryByRole('button', { name: /Add a line/ })).toBeNull();
    // A break opens on its own.
    fireEvent.click(screen.getByRole('button', { name: '… 3 more' }));
    await waitFor(() => expect(lines()).toEqual(['Milk', 'Bread', 'Rye', 'Eggs', 'Butter']));
    fireEvent.click(only);
    await waitFor(() => expect(lines()).toEqual(['Milk', 'Bread', 'Rye', 'Eggs', 'Butter', 'Jam']));
    expect(screen.queryByRole('button', { name: /more$/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Add a line/ })).toBeTruthy();
  });

  it('washes a row someone else changes while you watch, and not one you change', async () => {
    const now = Date.now();
    const first = reply({ entries: [{ id: 'a_1', by: 'ravi', at: now - HOUR, action: 'add', itemId: 'i2', text: 'Bread' }] });
    await show({ id: 'L1' }, first);
    await screen.findByDisplayValue('Bread');
    await waitFor(() => expect(act.count('activity:L1')).toBe(1));
    await waitFor(() => expect(socket.listening).toBeGreaterThan(0));
    // Asha ticks Bread.
    act.replies.set('L1', { ...first, entries: [{ id: 'a_2', by: 'asha', at: Date.now(), action: 'check', itemId: 'i2', text: 'Bread' }, ...(first['entries'] as unknown[])] });
    socket.push(listFrame());
    await waitFor(() => expect(row('Bread').dataset['wash']).toBeTruthy());
    expect(row('Bread').dataset['live']).toBe('');
    expect(within(row('Bread')).getByText('Asha')).toBeTruthy();
    expect(within(row('Bread')).getByRole('button', { name: 'Just changed by Asha Rao' })).toBeTruthy();
    // Seen goes again about a second later.
    await waitFor(() => expect(act.count('seen:L1')).toBeGreaterThanOrEqual(2));
    // Then the row looks normal: the wash first, the name after 3 s.
    await waitFor(() => expect(row('Bread').dataset['wash']).toBeUndefined(), { timeout: 2000 });
    await waitFor(() => expect(row('Bread').dataset['live']).toBeUndefined(), { timeout: 3000 });
    // Your own change: no wash.
    const asked = act.count('activity:L1');
    const latest = act.replies.get('L1') ?? {};
    act.replies.set('L1', { ...latest, entries: [{ id: 'a_3', by: 'ana', at: Date.now(), action: 'check', itemId: 'i1', text: 'Milk' }, ...(latest['entries'] as unknown[])] });
    socket.push(listFrame());
    await waitFor(() => expect(act.count('activity:L1')).toBe(asked + 1));
    await sleep(100);
    expect(row('Milk').dataset['wash']).toBeUndefined();
    expect(row('Milk').dataset['live']).toBeUndefined();
    // A frame that says it was you is not even fetched for; another list's frames are not ours.
    socket.push({ ...listFrame(), by: 'ana' });
    socket.push(listFrame('L2'));
    await sleep(500);
    expect(act.count('activity:L1')).toBe(asked + 1);
  });

  it('posts seen a second after opening with focus, not without it, and on leaving', async () => {
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    await show({ id: 'L1' }, reply({ marks: [{ itemId: 'i1', change: 'checked', by: 'asha', at: Date.now() }] }));
    await screen.findByDisplayValue('Milk');
    await waitFor(() => expect(act.count('activity:L1')).toBe(1));
    await sleep(1500);
    expect(act.count('seen:L1')).toBe(0);
    // Focus comes back: about a second later.
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    await sleep(400);
    expect(act.count('seen:L1')).toBe(0);
    await waitFor(() => expect(act.count('seen:L1')).toBe(1));
    // The marks were fetched before seen moved on.
    expect(act.calls.indexOf('activity:L1')).toBeLessThan(act.calls.indexOf('seen:L1'));
    expect(row('Milk').dataset['change']).toBe('checked');
    // Leaving the list counts as looking.
    nav.to?.('/lists?id=L2');
    await waitFor(() => expect(act.count('seen:L1')).toBe(2));
    // Leaving without focus doesn't.
    await screen.findByDisplayValue('Agenda');
    focus.mockReturnValue(false);
    nav.to?.('/lists');
    await sleep(200);
    expect(act.count('seen:L2')).toBe(0);
  });

  it('lists the history by person in the Activity panel, and an entry shows its row', async () => {
    const now = Date.now();
    await show(
      { id: 'L1' },
      reply({
        entries: [
          { id: 'a_4', by: 'asha', at: now - 60_000, action: 'check', itemId: 'i1', text: 'Milk' },
          { id: 'a_3', by: 'asha', at: now - 120_000, action: 'check', itemId: 'i4', text: 'Eggs' },
          { id: 'a_2', by: 'asha', at: now - 180_000, action: 'add', itemId: 'i2', text: 'Bread' },
          { id: 'a_1', by: 'ravi', at: now - HOUR, action: 'rename', itemId: null, text: 'Groceries', before: 'Shop', after: 'Groceries' },
          { id: 'a_0', by: 'ravi', at: now - HOUR - 60_000, action: 'move', itemId: 'i5', text: 'Butter' },
        ],
      }),
    );
    await waitFor(() => expect(act.count('activity:L1')).toBe(1));
    const button = screen.getByRole('button', { name: 'Activity' });
    fireEvent.click(button);
    // The panel is a column inside the open list, not a sidebar of the whole app.
    const side = await screen.findByRole('complementary', { name: 'Activity' });
    // The panel may still be waiting for the history (other requests share the page).
    const entries = await within(side).findAllByRole('listitem');
    expect(entries).toHaveLength(2);
    // (The avatars' initials come first.)
    expect(entries[0]?.textContent).toMatch(/Asha · .+ — checked Milk, Eggs; added Bread$/);
    expect(entries[1]?.textContent).toMatch(/Ravi · .+ — renamed the list to Groceries; moved Butter$/);
    fireEvent.click(within(entries[0]!).getByRole('button'));
    await waitFor(() => expect(row('Milk').dataset['wash']).toBeTruthy());
    expect(row('Eggs').dataset['wash']).toBeTruthy();
    expect(row('Butter').dataset['wash']).toBeUndefined();
    // The button shows the panel is open, and closes it.
    await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('true'));
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Activity' })).toBeNull());
  });

  it('counts unseen changes on each list in the rail, with its title in bold', async () => {
    const server = new FakeJmap();
    lists = new FakeLists();
    seedLists(lists);
    lists.serve(server);
    act = new FakeActivity();
    act.unread = { total: 3, lists: [{ id: 'L1', count: 3 }] };
    act.serve(server);
    startTestEngine({ server, sources: [source] });
    await renderScreen({});
    const rail = await screen.findByRole('navigation', { name: 'Your lists' });
    const groceries = await within(rail).findByRole('link', { name: /Groceries/ });
    await waitFor(() => expect(within(groceries).getByRole('img', { name: "3 changes you haven't seen" }).textContent).toBe('3'));
    expect(groceries.dataset['unread']).toBe('');
    const plan = within(rail).getByRole('link', { name: /Team plan/ });
    expect(plan.dataset['unread']).toBeUndefined();
    expect(within(plan).queryByRole('img', { name: /haven't seen/ })).toBeNull();
  });
});

describe('the Lists nav badge', () => {
  beforeEach(() => {
    badge.calls = [];
    socket = fakeChatSocket();
  });
  afterEach(() => {
    cleanup();
    stopEngine();
    socket.remove();
    resetUnread();
  });

  it('is on the nav, and runs on every page', () => {
    expect(manifest.nav?.badge).toBe('lists');
    expect(manifest.alwaysOn).toBeTypeOf('function');
    expect(manifest.liveTopics).toContain('notifications');
    // The engine follows 'notifications' for the account the page part watches, so the frames come.
    expect(source.topics?.('~unread')).toEqual(['notifications']);
    expect(source.topics?.('me')).toEqual(['lists']);
    expect(source.topics?.('L1')).toEqual(['lists']);
    expect(source.fromLive?.({ type: 'live_state', topic: 'notifications', accountId: 'me', changed: { ListUnread: 's' }, at: 1 })).toBeNull();
  });

  it('counts unseen changes on start and after ListUnread frames, debounced', async () => {
    const server = new FakeJmap();
    act = new FakeActivity();
    act.unread = { total: 4, lists: [{ id: 'L1', count: 3 }, { id: 'L2', count: 1 }] };
    act.serve(server);
    const engineSocket = fakeSocket();
    startTestEngine({ server, sources: [source], transport: engineSocket.transport });
    const { default: AlwaysOn } = await import('./AlwaysOn');
    render(<AlwaysOn />);
    await waitFor(() => expect(badge.calls).toContainEqual(['lists', 4]));
    // The engine asks the server for the topic on every page.
    await waitFor(() => expect(engineSocket.sent.some((frame) => frame.type === 'live_subscribe' && (frame['topics'] as string[]).includes('notifications'))).toBe(true));
    expect(act.count('unread')).toBe(1);
    act.unread = { total: 6, lists: [{ id: 'L1', count: 6 }] };
    const frame = { type: 'live_state', topic: 'notifications', accountId: 'me', changed: { ListUnread: 'u2' }, at: Date.now() };
    socket.push(frame);
    socket.push({ ...frame, changed: { ListUnread: 'u3' } });
    // Other notification frames don't ask.
    socket.push({ ...frame, changed: { Notification: 'n1' } });
    await sleep(200);
    expect(act.count('unread')).toBe(1);
    await waitFor(() => expect(badge.calls).toContainEqual(['lists', 6]));
    await sleep(700);
    expect(act.count('unread')).toBe(2);
    // Back after a lost socket: ask again.
    socket.push({ type: 'chat_ws_close' });
    socket.push({ type: 'chat_ws_open' });
    await waitFor(() => expect(act.count('unread')).toBe(3));
    // Gone with the page part (Preact runs effect cleanups after paint).
    cleanup();
    await waitFor(() => expect(badge.calls[badge.calls.length - 1]).toEqual(['lists', 0]));
  });
});
