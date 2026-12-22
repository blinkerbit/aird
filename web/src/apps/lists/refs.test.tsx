// Lists and lines as references: the kinds' suggestions, names and access
// questions; the peeks (progress, ticking a line there); chips in lines and
// notes; groups on a list's and a line's people; Undo and Duplicate keeping
// references quietly; the mention dots; and "Add to list" for an email or a
// chat message.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefOption, ResolvedRef } from '@contracts/refs';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { setupFakeRefs, type FakeRefs } from '@kit/ref/testing';
import { Toaster, toasts } from '@kit/toast';
import type { FullKindDef } from '@lib/refs/registry';
import { fakeChatSocket, FakeLists, itemRecord, listRecord, nav, renderScreen, seedLists, warmUp } from './fixtures';
import manifest from './manifest';
import source from './source';

vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));

let lists: FakeLists;
let server: FakeJmap;
let refs: FakeRefs | null = null;
const reads: string[] = [];
let feed: Record<string, unknown>[] = [];
const groupsFound = [{ id: 'chat:fam', name: 'Family', kind: 'chat', members: 3, token: '@@family' }];

function start() {
  server = new FakeJmap();
  lists = new FakeLists();
  seedLists(lists);
  lists.serve(server);
  server.route('GET', '/api/next/notifications', () => ({ items: feed, unread: feed.length, next: null }));
  server.route('POST', '/api/next/notifications/read', ({ body }) => {
    const group = String((body as { group?: unknown }).group);
    reads.push(group);
    feed = feed.map((item) => (item['group'] === group ? { ...item, readAt: 1 } : item));
    return { read: 1 };
  });
  server.route('GET', '/api/refs/groups', () => ({ groups: groupsFound }));
  server.route('GET', '/api/next/tags/groups/chat:fam', () => ({ id: 'chat:fam', kind: 'chat', name: 'Family', members: 3, state: 'ok', people: ['ana', 'ben', 'cy'] }));
  server.route('GET', '/api/users/search', () => ({ users: [{ username: 'dee', display_name: 'Dee' }] }));
  startTestEngine({ server, sources: [source] });
}

async function kinds(): Promise<readonly FullKindDef[]> {
  const loaded: readonly unknown[] = (await manifest.refs?.()) ?? [];
  return loaded as readonly FullKindDef[];
}

async function kind(name: 'list' | 'line'): Promise<FullKindDef> {
  const found = (await kinds()).find((def) => def.kind === name);
  if (!found) throw new Error(`no ${name} kind`);
  return found;
}

const signal = () => new AbortController().signal;
const sets = (type: string) => lists.sets.filter((call) => call.type === type);
const created = (type = 'ListItem') => sets(type).flatMap((call) => Object.values(call.create ?? {}));
const updates = (type: string, id: string) => sets(type).flatMap((call) => (call.update?.[id] ? [call.update[id]] : []));

function resolved(kindName: 'list' | 'line', name: string, entity: { kind: 'lists.list' | 'lists.item'; id: string; url: string }, title: string): ResolvedRef {
  return { kind: kindName, name, state: 'ok', canOpen: true, title, entity };
}

describe('lists as references', () => {
  beforeAll(warmUp);
  beforeEach(() => {
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
    reads.length = 0;
    feed = [];
  });
  afterEach(async () => {
    cleanup();
    refs?.cleanup();
    refs = null;
    stopEngine();
    (await import('./data/store')).resetEdits();
    (await import('./data/mentions')).resetMentions();
    (await import('./refs')).forgetLists();
  });

  it('registers the list and line kinds from the manifest', async () => {
    const found = await kinds();
    expect(found.map((def) => def.kind)).toEqual(['list', 'line']);
    expect(found.every((def) => def.label.startsWith('core.refs.kind.'))).toBe(true);
    expect(found.every((def) => typeof def.share === 'function' && typeof def.needsAccess === 'function')).toBe(true);
  });

  it('suggests recent lists for $$ alone, then by title or short name', async () => {
    start();
    const list = await kind('list');
    const recent = await list.search('', { limit: 8, signal: signal() });
    expect(recent.map((option) => option.title)).toEqual(['Groceries', 'Team plan']);
    expect(recent[0]).toMatchObject({ kind: 'list', id: 'L1', name: 'l1', icon: 'list-checks' });
    expect((await list.search('team', { limit: 8, signal: signal() })).map((option) => option.id)).toEqual(['L2']);
    expect((await list.search('l2', { limit: 8, signal: signal() })).map((option) => option.id)).toEqual(['L2']);
    // A known slug is the name: no call to mint one.
    expect(await list.name(recent[0] as RefOption)).toBe('l1');
    expect(list.href(resolved('list', 'l1', { kind: 'lists.list', id: 'L1', url: '/lists?id=L1' }, 'Groceries'))).toBe('/lists?id=L1');
  });

  it("suggests a list's lines after $$slug/", async () => {
    start();
    const line = await kind('line');
    const found = await line.search('l1/r', { limit: 8, signal: signal() });
    expect(found.map((option) => option.title)).toEqual(['Bread', 'Rye']);
    expect(found[0]).toMatchObject({ kind: 'line', id: 'i2', subtitle: 'Groceries' });
    expect(await line.search('nope/milk', { limit: 8, signal: signal() })).toEqual([]);
  });

  it('asks to give access only to people who can’t open it, and only when you may pass the list on', async () => {
    start();
    lists.put('List', 'me', [listRecord('L1', 'Groceries', { participants: ['ben'], slug: 'l1' }), listRecord('L2', 'Team plan', { organizer: 'ben', mine: false, mayShare: false })]);
    const list = await kind('list');
    const option: RefOption = { kind: 'list', id: 'L1', title: 'Groceries' };
    expect(await list.needsAccess?.(option, ['ben', 'cy', 'ana'])).toEqual(['cy']);
    // ben's list that ana may not pass on: nobody is asked about.
    expect(await list.needsAccess?.({ kind: 'list', id: 'L2', title: 'Team plan' }, ['cy'])).toEqual([]);
    // A public list: everyone can open it.
    lists.put('List', 'me', [listRecord('L3', 'Open', { visibility: 'public' })]);
    expect(await list.needsAccess?.({ kind: 'list', id: 'L3', title: 'Open' }, ['cy'])).toEqual([]);
    // Members of a group on the list (you can see them) already have it; people excepted don't.
    lists.put('List', 'me', [listRecord('L4', 'Fam', { groups: [{ id: 'chat:fam', kind: 'chat', name: 'Family', members: 3, state: 'ok', people: ['ben', 'cy', 'dee'] }], except: ['dee'] })]);
    expect(await list.needsAccess?.({ kind: 'list', id: 'L4', title: 'Fam' }, ['cy', 'dee'])).toEqual(['dee']);
    await list.share?.(option, ['cy']);
    expect(updates('List', 'L1').at(-1)).toMatchObject({ addPeople: ['cy'] });
    // A line's list is found through the line.
    const line = await kind('line');
    expect(await line.needsAccess?.({ kind: 'line', id: 'i1', title: 'Milk' }, ['zed'])).toEqual(['zed']);
  });

  it("peeks at a list: progress, its first lines, and a line ticked right there", async () => {
    start();
    lists.put('ListItem', 'L1', [itemRecord('L1', 'i1', 'Milk', 'a', { done: true })]);
    const { ListPeek } = await import('./ui/refs/peek');
    render(<ListPeek item={resolved('list', 'l1', { kind: 'lists.list', id: 'L1', url: '/lists?id=L1' }, 'Groceries')} onOpenLarge={() => undefined} />);
    expect(await screen.findByText('1 of 3 done')).toBeTruthy();
    expect(screen.getByRole('progressbar', { name: '1 of 3 done' })).toBeTruthy();
    const bread = screen.getByRole('checkbox', { name: 'Mark done: Bread' });
    fireEvent.click(bread);
    await waitFor(() => expect(lists.get('ListItem', 'L1', 'i2')?.['done']).toBe(true));
    expect(await screen.findByText('2 of 3 done')).toBeTruthy();
  });

  it("can't tick a read-only list's line in its peek, and says when a list is gone", async () => {
    start();
    const { ListPeek } = await import('./ui/refs/peek');
    const view = render(<ListPeek item={resolved('list', 'l2', { kind: 'lists.list', id: 'L2', url: '/lists?id=L2' }, 'Team plan')} onOpenLarge={() => undefined} />);
    expect(await screen.findByText('Agenda')).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByText('From ben')).toBeTruthy();
    view.unmount();
    render(<ListPeek item={resolved('list', 'x', { kind: 'lists.list', id: 'NOPE', url: '/lists?id=NOPE' }, 'Gone')} onOpenLarge={() => undefined} />);
    expect(await screen.findByText('It was deleted, or it is no longer shared with you.')).toBeTruthy();
  });

  it('peeks at a line: the line, its list, its people and notes', async () => {
    start();
    lists.put('ListItem', 'L1', [itemRecord('L1', 'i1', 'Milk', 'a', { notes: 'Oat, 2 l', members: ['ben'], groups: [{ id: 'chat:fam', kind: 'chat', name: 'Family', members: 3, state: 'ok' }] })]);
    const { LinePeek } = await import('./ui/refs/peek');
    render(<LinePeek item={resolved('line', 'l1/milk-ab12', { kind: 'lists.item', id: 'i1', url: '/lists?id=L1&note=i1' }, 'Milk')} onOpenLarge={() => undefined} />);
    expect(await screen.findByText('In Groceries')).toBeTruthy();
    expect(screen.getByText('ben, @@Family')).toBeTruthy();
    expect(screen.getByText('Oat, 2 l')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Mark done: Milk' }));
    await waitFor(() => expect(lists.get('ListItem', 'L1', 'i1')?.['done']).toBe(true));
  });

  it('shows references in a line as chips, and as typed while the line is being edited', async () => {
    start();
    refs = setupFakeRefs({ items: [{ kind: 'list', name: 'trip', state: 'ok', canOpen: true, title: 'Trip', entity: { kind: 'lists.list', id: 'L9', url: '/lists?id=L9' } }] });
    lists.put('ListItem', 'L1', [itemRecord('L1', 'i1', 'Pack for $$trip', 'a')]);
    await renderScreen({ id: 'L1' });
    const field = await screen.findByDisplayValue<HTMLTextAreaElement>('Pack for $$trip');
    const row = field.closest('li')!;
    expect(field.hasAttribute('data-chips')).toBe(true);
    const chip = await within(row).findByRole('button', { name: /Trip/ });
    expect(chip.hasAttribute('data-ref-chip')).toBe(true);
    // A press on the text but not the chip puts the caret in the line: the raw token shows.
    fireEvent.click(row.querySelector('.lists-text-shown')!);
    await waitFor(() => expect(document.activeElement).toBe(field));
    await waitFor(() => expect(field.hasAttribute('data-chips')).toBe(false));
    expect(row.querySelector('.lists-text-shown')).toBeNull();
    field.blur();
    await waitFor(() => expect(field.hasAttribute('data-chips')).toBe(true));
  });

  it('suggests lists while typing $$ in a line', async () => {
    start();
    refs = setupFakeRefs({ kinds: await kinds() });
    await renderScreen({ id: 'L1' });
    const milk = await screen.findByDisplayValue<HTMLTextAreaElement>('Milk');
    milk.focus();
    fireEvent.input(milk, { target: { value: 'Milk $$gro', selectionStart: 10, selectionEnd: 10 } });
    milk.setSelectionRange(10, 10);
    fireEvent.keyUp(milk, { key: 'o' });
    expect(await screen.findByRole('option', { name: /Groceries/ })).toBeTruthy();
  });

  it('explains the signs from ⓘ by "Add a line"; a sign pressed there goes into the line being written', async () => {
    start();
    refs = setupFakeRefs({ kinds: await kinds() });
    await renderScreen({ id: 'L1' });
    const milk = await screen.findByDisplayValue<HTMLTextAreaElement>('Milk');
    milk.focus();
    milk.setSelectionRange(4, 4);
    fireEvent.click(screen.getByRole('button', { name: 'Signs and references' }));
    expect(await screen.findByRole('dialog', { name: 'Point at anything' })).toBeTruthy();
    expect(screen.getByText(/put on the line if you can add people|A list, and how much of it is done/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Type $$ for List' }));
    await waitFor(() => expect(milk.value).toBe('Milk $$'));
  });

  it('puts a deleted line back quietly on Undo, and duplicates a line quietly', async () => {
    start();
    lists.put('ListItem', 'L1', [itemRecord('L1', 'i1', 'Ask @ben', 'a', { groups: [{ id: 'chat:fam', kind: 'chat', name: 'Family', members: 3, state: 'ok' }], except: ['cy'] })]);
    await renderScreen({ id: 'L1' });
    const row = (await screen.findByDisplayValue('Ask @ben')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Line actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Duplicate' }));
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]).toMatchObject({ quiet: true, text: 'Ask @ben', done: false });
    expect(created()[0]).not.toHaveProperty('members');
    const again = (await screen.findAllByDisplayValue('Ask @ben'))[0]!.closest('li')!;
    fireEvent.click(within(again).getByRole('button', { name: 'Line actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    fireEvent.click(await screen.findByRole('button', { name: /Undo/ }));
    await waitFor(() => expect(created()).toHaveLength(2));
    expect(created()[1]).toMatchObject({ quiet: true });
  });

  it('keeps the groups and exceptions of a line put back by Undo', async () => {
    const { recreate } = await import('./data/store');
    const { toItem } = await import('./data/model');
    const item = toItem(itemRecord('L1', 'i1', 'Ask', 'a', { groups: [{ id: 'chat:fam', kind: 'chat', name: 'Family', members: 3, state: 'ok' }], except: ['cy'] }), 'L1');
    expect(recreate(item)).toMatchObject({ quiet: true, groups: ['chat:fam'], except: ['cy'] });
    expect(toItem({ id: 'x', groups: [{ id: '' }, 'odd', { id: 'g', state: 'weird', members: -2 }] }, 'L1').groups).toEqual([{ id: 'g', kind: '', name: '', members: 0, state: 'ok' }]);
  });

  it('duplicates a list: the copy is yours and private, and its lines come along', async () => {
    start();
    await renderScreen({ id: 'L1' });
    fireEvent.click(await screen.findByRole('button', { name: 'More for this list' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Duplicate list' }));
    await waitFor(() => expect(created('List')).toHaveLength(1));
    expect(created('List')[0]).toMatchObject({ title: 'Groceries (copy)', copyOf: 'L1', visibility: 'private' });
    await waitFor(() => expect(nav.urls.some((url) => url.startsWith('/lists?id=L1'))).toBe(true));
  });

  it('adds a group to a list’s people as the group, or as the people in it now', async () => {
    start();
    await renderScreen({ id: 'L1' });
    fireEvent.click(await screen.findByRole('button', { name: 'More for this list' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'List settings' }));
    const people = await screen.findByRole('combobox', { name: 'People' });
    fireEvent.input(people, { target: { value: 'fam' } });
    fireEvent.click(await screen.findByRole('option', { name: /Family/ }));
    expect(await screen.findByText('Add Family as:')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Everyone in Family, now and later' }));
    await waitFor(() => expect(screen.queryByText('Add Family as:')).toBeNull());
    // With a group on, exceptions can be named.
    expect(screen.getByRole('combobox', { name: 'Except' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(updates('List', 'L1').some((patch) => Array.isArray(patch['groups']))).toBe(true));
    expect(updates('List', 'L1').find((patch) => patch['groups'])).toMatchObject({ groups: ['chat:fam'], except: [] });
  });

  it('puts the people in a group one by one with “Just the people now”', async () => {
    start();
    await renderScreen({ id: 'L1' });
    fireEvent.click(await screen.findByRole('button', { name: 'More for this list' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'List settings' }));
    const people = await screen.findByRole('combobox', { name: 'People' });
    fireEvent.input(people, { target: { value: 'fam' } });
    fireEvent.click(await screen.findByRole('option', { name: /Family/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Just the 2 people now' }));
    await waitFor(() => expect(screen.queryByText('Add Family as:')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(updates('List', 'L1').some((patch) => Array.isArray(patch['participants']))).toBe(true));
    const saved = updates('List', 'L1').find((patch) => patch['participants']);
    expect(saved?.['participants']).toEqual(['ben', 'cy']);
    expect(saved).not.toHaveProperty('groups');
  });

  it("puts a group on a line's people from its details", async () => {
    start();
    await renderScreen({ id: 'L1' });
    const row = (await screen.findByDisplayValue('Milk')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Line actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Details/ }));
    const people = await screen.findByRole('combobox', { name: 'People on this line' });
    fireEvent.input(people, { target: { value: 'fam' } });
    fireEvent.click(await screen.findByRole('option', { name: /Family/ }));
    await waitFor(() => expect(updates('ListItem', 'i1').some((patch) => Array.isArray(patch['groups']))).toBe(true));
    expect(updates('ListItem', 'i1').find((patch) => patch['groups'])).toMatchObject({ groups: ['chat:fam'], except: [] });
  });

  it("dots a list and its line someone mentioned you in, and reads the mention when the list opens", async () => {
    const socket = fakeChatSocket();
    try {
      feed = [{ id: 'n1', kind: 'mention', group: 'mention:lists.item:i2', url: '/lists?id=L1&note=i2', readAt: null }];
      start();
      await renderScreen({});
      const rail = await screen.findByRole('navigation', { name: 'Your lists' });
      const groceries = await within(rail).findByRole('link', { name: /Groceries/ });
      await waitFor(() => expect(groceries.hasAttribute('data-mentioned')).toBe(true));
      expect(within(rail).getByRole('link', { name: /Team plan/ }).hasAttribute('data-mentioned')).toBe(false);
      nav.to?.('/lists?id=L1');
      const bread = (await screen.findByDisplayValue('Bread')).closest('li')!;
      await waitFor(() => expect(bread.hasAttribute('data-mentioned')).toBe(true));
      expect(within(bread).getByRole('img', { name: 'You were mentioned here' })).toBeTruthy();
      await waitFor(() => expect(reads).toEqual(['mention:lists.item:i2']));
      // Read: the list's dot goes (the rail may be hidden behind the open list on a narrow screen).
      const { lineMentions } = await import('./data/mentions');
      await waitFor(() => expect(lineMentions.value.some((mention) => mention.listId === 'L1')).toBe(false));
      // The line keeps its dot while the list stays open.
      expect(bread.hasAttribute('data-mentioned')).toBe(true);
      // A new mention arrives live: the mentions are asked for again.
      feed = [...feed, { id: 'n2', kind: 'mention', group: 'mention:lists.item:j1', url: '/lists?id=L2&note=j1', readAt: null }];
      socket.push({ type: 'live_state', topic: 'notifications', changed: { Notification: 's2' } });
      await waitFor(() => expect(lineMentions.value.map((mention) => mention.listId)).toEqual(['L2']));
      // Frames about other things don't ask.
    } finally {
      socket.remove();
    }
  });

  it('offers Add to list for one email or one chat message', async () => {
    // Loaded here: a static import would load '@shell' before its mock is ready for the screen.
    const { default: actions, canAddToList } = await import('./actions');
    const action = actions.find((entry) => entry.id === 'lists.addTo');
    expect(action).toBeTruthy();
    const ctx = (selection: { kind: string; id: string }[]) => ({ selection, section: 'mail', route: '/mail' }) as unknown as Parameters<typeof canAddToList>[0];
    expect(canAddToList(ctx([{ kind: 'mail.email', id: 'm1' }]))).toBe(true);
    expect(canAddToList(ctx([{ kind: 'chat.message', id: 'c1' }]))).toBe(true);
    expect(canAddToList(ctx([{ kind: 'mail.email', id: 'm1' }, { kind: 'mail.email', id: 'm2' }]))).toBe(false);
    expect(canAddToList(ctx([{ kind: 'calendar.event', id: 'e1' }]))).toBe(false);
    expect(canAddToList(ctx([]))).toBe(false);
  });

  it('adds an email to a list as its reference, with a due time that reminds you', async () => {
    start();
    refs = setupFakeRefs({ kinds: await kinds() });
    render(
      <>
        <DialogHost />
        <Toaster />
      </>,
    );
    const { addToList } = await import('./ui/AddToList');
    const done = addToList({ kind: 'mail.email', id: 'm1', accountId: 'a1', title: 'Invoice' });
    const dialog = await screen.findByRole('dialog', { name: 'Add to a list' });
    // Only lists you can add lines to.
    expect(await within(dialog).findByRole('button', { name: /Groceries/ })).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: /Team plan/ })).toBeNull();
    const box = within(dialog).getByRole('textbox', { name: 'The line' });
    expect((box as HTMLTextAreaElement).value).toBe('>>m1-ab12');
    fireEvent.click(within(dialog).getByRole('button', { name: /Groceries/ }));
    expect(within(dialog).getByRole('button', { name: /Groceries/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(dialog).getByRole('switch', { name: /Remind me/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    const added = await done;
    expect(added?.listId).toBe('L1');
    await waitFor(() => expect(created()).toHaveLength(1));
    const line = created()[0]!;
    expect(line).toMatchObject({ text: '>>m1-ab12', kind: 'checkbox', depth: 0 });
    // At the end of the list (after Rye's 'c').
    expect(String(line['order']) > 'c').toBe(true);
    expect(typeof line['dueAt']).toBe('string');
    expect(line['remindAt']).toBe(line['dueAt']);
    expect(Date.parse(String(line['dueAt']))).toBeGreaterThan(Date.now());
    expect(refs.calls.some((call) => call.url === '/api/refs/names' && (call.body as { kind?: string }).kind === 'mail')).toBe(true);
  });

  it("names your own mailbox's email without its account, as '>>' does", async () => {
    start();
    refs = setupFakeRefs({ kinds: await kinds() });
    const { lineSource } = await import('./ui/AddToList');
    const own = server.accountId;
    await lineSource({ kind: 'mail.email', id: 'm1', accountId: own, title: 'Invoice' });
    await lineSource({ kind: 'mail.email', id: 'm2', accountId: 'shared-box', title: 'Rota' });
    const asked = refs.calls.filter((call) => call.url === '/api/refs/names').map((call) => call.body as { id?: string; accountId?: string });
    expect(asked.find((body) => body.id === 'm1')?.accountId).toBeUndefined();
    expect(asked.find((body) => body.id === 'm2')?.accountId).toBe('shared-box');
  });

  it('adds a chat message as its link, and needs a list picked first', async () => {
    start();
    refs = setupFakeRefs({ kinds: await kinds() });
    render(<DialogHost />);
    const { addToList } = await import('./ui/AddToList');
    const done = addToList({ kind: 'chat.message', id: 'c1', title: 'Bring the tent', url: '/chat?c=k1&m=c1' });
    const dialog = await screen.findByRole('dialog', { name: 'Add to a list' });
    const box = within(dialog).getByRole<HTMLTextAreaElement>('textbox', { name: 'The line' });
    expect(box.value).toBe(`Bring the tent ${globalThis.location.origin}/chat?c=k1&m=c1`);
    expect(within(dialog).getByRole('button', { name: 'Add' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(await within(dialog).findByRole('button', { name: /Groceries/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    await done;
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]).toMatchObject({ text: box.value });
    expect(created()[0]).not.toHaveProperty('dueAt');
  });
});
