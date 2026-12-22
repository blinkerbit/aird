// End-to-end lists on the page, with a stand-in for lib/e2ee: sealed records
// show opened, writes go out sealed (with the mentions beside them), a new
// private list claims its id and is sealed from the start, the badge shows,
// and the migration moves lines then the list, resuming where it stopped.
// With the other sections: a list goes into an end-to-end chat as a sealed
// card, chat names show opened, and a list's call gets its title sealed in
// the meeting's own space.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { signal } from '@preact/signals';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEngine, stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { toasts } from '@kit/toast';
import { FakeLists, itemRecord, listRecord, nav, renderScreen, seedLists, warmUp } from './fixtures';
import source from './source';

vi.mock('@shell', async (importOriginal) => {
  const shell = (await import('./fixtures')).mockShell(await importOriginal());
  return { ...shell, useMe: () => ({ ...shell.useMe(), flags: { e2ee: true } }) };
});

// ---- a stand-in for lib/e2ee: "sealing" is reversible base64 bound to space and field

const b64 = (text: string) => btoa(String.fromCodePoint(...new TextEncoder().encode(text))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const unb64 = (text: string) => new TextDecoder().decode(Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.codePointAt(0) ?? 0));
export function fakeSeal(space: string, field: string, text: string): string {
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
const ensured: string[] = [];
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
    ensure: () => {
      ensured.push(id);
      return Promise.resolve(true);
    },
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

function seedSealed(): void {
  const space = 'list:L9';
  lists.put('List', 'me', [listRecord('L9', fakeSeal(space, 'title', 'Secret plans'), { e2e: true, visibility: 'private', notes: fakeSeal(space, 'notes', 'Only us'), itemCount: 2 })]);
  lists.put('ListItem', 'L9', [
    itemRecord('L9', 'k1', fakeSeal(space, 'item:k1:text', 'Buy cake'), 'a', { labels: [fakeSeal(space, 'item:k1:labels', '["party"]')] }),
    itemRecord('L9', 'k2', fakeSeal(space, 'item:k2:text', 'Hide balloons'), 'b'),
  ]);
}

async function show(initial: Record<string, string>, more?: (lists: FakeLists) => void) {
  server = new FakeJmap();
  lists = new FakeLists();
  seedLists(lists);
  seedSealed();
  more?.(lists);
  lists.serve(server);
  server.route('POST', '/api/next/lists/e2ee/claim', () => ({ id: 'claimedAAAA1' }));
  server.route('GET', '/api/next/lists/e2ee/events', () => ({ events: [] }));
  startTestEngine({ server, sources: [source] });
  await renderScreen(initial);
}

const sets = (type: string) => lists.sets.filter((call) => call.type === type);

describe('end-to-end lists', () => {
  beforeAll(warmUp);
  beforeEach(async () => {
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
    searchPut.mockClear();
    keysRequest.mockClear();
    ensured.length = 0;
    handles.clear();
    (await import('./e2ee/sealed')).forgetOpened();
  });
  afterEach(async () => {
    cleanup();
    stopEngine();
    (await import('./data/store')).resetEdits();
  });

  it('shows a sealed list opened, with the badge, and indexes it on the device', async () => {
    await show({ id: 'L9' });
    expect(await screen.findByRole('heading', { level: 2, name: /Secret plans/ })).toBeTruthy();
    expect(await screen.findByDisplayValue('Buy cake')).toBeTruthy();
    expect(screen.getByDisplayValue('Hide balloons')).toBeTruthy();
    expect(screen.getByText('Only us')).toBeTruthy();
    expect(document.querySelector('.e2ee-badge[data-tone="on"]')).toBeTruthy();
    await waitFor(() => expect(searchPut.mock.calls.map(([doc]) => (doc as { kind: string }).kind)).toContain('line'));
  });

  it("tells someone who hasn't turned encryption on to turn it on, in place of the lines", async () => {
    // Staging: cleo, added to an end-to-end list with encryption off, was asked to approve this device.
    fakeLib.e2ee.state.value = 'off';
    try {
      await show({ id: 'L9' });
      expect(await screen.findByText('Turn on end-to-end encryption to open it.')).toBeTruthy();
      expect(screen.getByRole('link', { name: 'Turn on' })).toBeTruthy();
      expect(screen.queryByRole('link', { name: 'Approve this device' })).toBeNull();
      expect(screen.queryByText(/e2e1\./)).toBeNull();
    } finally {
      fakeLib.e2ee.state.value = 'on';
    }
  });

  it('puts the caret in a new line at once, while its sealed create is still on its way', async () => {
    await show({ id: 'L9' });
    const lines = () => [...document.querySelectorAll<HTMLTextAreaElement>('.lists-item textarea')].map((field) => field.value);
    const enterAtEnd = (field: HTMLTextAreaElement) => {
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
      fireEvent.keyDown(field, { key: 'Enter' });
    };
    // One line made here already (as in any list worked on for a while).
    const balloons = await screen.findByDisplayValue<HTMLTextAreaElement>('Hide balloons');
    enterAtEnd(balloons);
    await waitFor(() => expect(sets('ListItem').some((call) => Object.keys(call.create ?? {}).length === 1)).toBe(true));
    await waitFor(() => expect(getEngine().outbox.value).toHaveLength(0));
    await new Promise((settle) => setTimeout(settle, 300));
    const made = sets('ListItem').length;
    const cake = screen.getByDisplayValue<HTMLTextAreaElement>('Buy cake');
    let release = () => undefined as void;
    sealing.gate = new Promise<void>((open) => (release = open));
    try {
      enterAtEnd(cake);
      // Before anything is sealed: the new line shows and has the caret, so the next key goes there.
      await waitFor(() => expect(document.activeElement).not.toBe(cake));
      expect(lines()).toEqual(['Buy cake', '', 'Hide balloons', '']);
      expect(sets('ListItem')).toHaveLength(made);
    } finally {
      release();
      sealing.gate = null;
    }
    await waitFor(() => expect(sets('ListItem').length).toBeGreaterThan(made));
  });

  it('seals what is typed before it goes, with the mentions beside it', async () => {
    await show({ id: 'L9' });
    const field = await screen.findByDisplayValue<HTMLTextAreaElement>('Buy cake');
    fireEvent.input(field, { target: { value: 'Buy cake for @ben' } });
    const { flushText } = await import('./data/store');
    flushText('L9');
    await waitFor(() => expect(sets('ListItem').some((call) => call.update?.['k1'])).toBe(true));
    const sent = sets('ListItem').find((call) => call.update?.['k1'])?.update?.['k1'] ?? {};
    expect(String(sent['text'])).toMatch(/^e2e1\./);
    expect(fakeOpen('list:L9', 'item:k1:text', String(sent['text']))).toBe('Buy cake for @ben');
    expect(sent['mentions']).toEqual(['ben']);
    expect(sent['push']).toMatchObject({ v: 1, space: 'list:L9' });
    // What this device sealed shows at once, without opening it again.
    expect(screen.getByDisplayValue('Buy cake for @ben')).toBeTruthy();
  });

  it('makes a new private list end-to-end from the start', async () => {
    await show({});
    const { createList } = await import('./data/store');
    await createList({ title: 'Birthday', visibility: 'private' }).queued;
    await waitFor(() => expect(sets('List').length).toBeGreaterThan(0));
    const made = sets('List').at(-1)?.create?.['list'] ?? {};
    expect(made['id']).toBe('claimedAAAA1');
    expect(fakeOpen('list:claimedAAAA1', 'title', String(made['title']))).toBe('Birthday');
    expect(ensured).toContain('list:claimedAAAA1');
  });

  it('leaves public lists plain and offers to make them private', async () => {
    await show({});
    const { createList } = await import('./data/store');
    await createList({ title: 'Open plan', visibility: 'public' }).queued;
    await waitFor(() => expect(sets('List').length).toBeGreaterThan(0));
    expect(sets('List').at(-1)?.create?.['list']?.['title']).toBe('Open plan');
    expect(sets('List').at(-1)?.create?.['list']?.['id']).toBeUndefined();
  });

  it('says a public list is not end-to-end, with one tap to make it private', async () => {
    await show({ id: 'L5' }, (more) => more.put('List', 'me', [listRecord('L5', 'Street party', { visibility: 'public' })]));
    expect(await screen.findByRole('heading', { level: 2, name: /Street party/ })).toBeTruthy();
    expect(document.querySelector('.e2ee-badge[data-tone="public"]')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Make private and encrypt/ }));
    await waitFor(() => expect(sets('List').some((call) => call.update?.['L5']?.['visibility'] === 'private')).toBe(true));
  });

  it('migrates lines first, then the list, and resumes without moving a list twice', async () => {
    await show({});
    const migrate = (await import('./e2ee/migrate')).default;
    const progress = vi.fn((_done: number, _total: number | null, _note?: Readonly<Record<string, unknown>>) => Promise.resolve());
    keysRequest.mockImplementation((_method, _path, body) => {
      const sent = body as { lists?: { id: string }[]; items?: { id: string }[] };
      return Promise.resolve({ done: { lists: (sent.lists ?? []).map((entry) => entry.id), items: (sent.items ?? []).map((entry) => entry.id), events: [] }, conflicts: {}, refused: {} });
    });
    await migrate({ signal: new AbortController().signal, saved: null, progress });
    const bodies = keysRequest.mock.calls.map(([, , body]) => body as { lists?: { id: string; title: string }[]; items?: { id: string; text: string }[] });
    const itemsCall = bodies.findIndex((body) => body.items?.some((item) => item.id === 'i1'));
    const listCall = bodies.findIndex((body) => body.lists?.some((entry) => entry.id === 'L1'));
    expect(itemsCall).toBeGreaterThanOrEqual(0);
    expect(listCall).toBeGreaterThan(itemsCall);
    expect(fakeOpen('list:L1', 'item:i1:text', bodies[itemsCall]?.items?.find((item) => item.id === 'i1')?.text ?? '')).toBe('Milk');
    // ben's list and the list already sealed aren't moved here.
    expect(bodies.some((body) => body.lists?.some((entry) => entry.id === 'L2'))).toBe(false);
    const note = progress.mock.calls.at(-1)?.[2] as { moved: string[] } | undefined;
    expect(note?.moved).toContain('L1');
    keysRequest.mockClear();
    await migrate({ signal: new AbortController().signal, saved: note ?? null, progress });
    expect(keysRequest.mock.calls.some(([, , body]) => (body as { lists?: { id: string }[] }).lists?.some((entry) => entry.id === 'L1'))).toBe(false);
    expect(getEngine()).toBeTruthy();
  });

  it('suggests an end-to-end list for $$ by its title opened here, never as stored', async () => {
    await show({});
    const defs = (await import('./refs')).default as readonly { kind: string; search: (text: string, options: { limit: number; signal: AbortSignal }) => Promise<readonly { id: string; title: string }[]> }[];
    const search = defs.find((def) => def.kind === 'list')?.search;
    const { forgetLists } = await import('./refs');
    forgetLists();
    const found = await search?.('secret', { limit: 8, signal: new AbortController().signal });
    expect(found?.map((option) => [option.id, option.title])).toEqual([['L9', 'Secret plans']]);
    const recent = await search?.('', { limit: 8, signal: new AbortController().signal });
    expect(recent?.some((option) => option.title.startsWith('e2e1.'))).toBe(false);
  });

  type Search = (text: string, options: { limit: number; signal: AbortSignal }) => Promise<readonly { id: string; title: string; subtitle?: string }[]>;
  async function refSearch(kind: 'list' | 'line'): Promise<Search> {
    const defs = (await import('./refs')).default as readonly { kind: string; search: Search }[];
    const found = defs.find((def) => def.kind === kind)?.search;
    if (!found) throw new Error(kind);
    (await import('./refs')).forgetLists();
    return found;
  }
  const options = () => ({ limit: 8, signal: new AbortController().signal });

  it('opens several end-to-end lists for $$ at once, each by its own title', async () => {
    await show({}, (more) => more.put('List', 'me', [listRecord('L8', fakeSeal('list:L8', 'title', 'Secret recipes'), { e2e: true, visibility: 'private' })]));
    const search = await refSearch('list');
    // Nothing opened yet (and no screen opening them): both titles open at once, each waited for.
    cleanup();
    (await import('./e2ee/sealed')).forgetOpened();
    const found = await search('secret', options());
    expect(found).toHaveLength(2);
    expect(found.map((option) => [option.id, option.title])).toEqual(
      expect.arrayContaining([
        ['L8', 'Secret recipes'],
        ['L9', 'Secret plans'],
      ]),
    );
  });

  it("finds an end-to-end list's lines after $$slug/, opened here", async () => {
    await show({});
    const search = await refSearch('line');
    const found = await search('l9/cake', options());
    expect(found).toEqual([expect.objectContaining({ kind: 'line', id: 'k1', title: 'Buy cake', subtitle: 'Secret plans' })]);
    const all = await search('l9/', options());
    expect(all.map((option) => option.title)).toEqual(['Buy cake', 'Hide balloons']);
    expect(all.some((option) => option.title.startsWith('e2e1.') || option.subtitle?.startsWith('e2e1.'))).toBe(false);
  });

  it("finds lines anywhere: the server's, then end-to-end ones opened here and from the device's index, each once", async () => {
    await show({});
    server.route('GET', '/api/next/lists/search', () => ({ hits: [{ kind: 'item', listId: 'L1', itemId: 'i9', title: 'Balloons for Ravi', listTitle: 'Groceries' }] }));
    // A line of an older end-to-end list, opened on this device before, and one of L9's (found both ways).
    fakeLib.search.query.mockImplementation(() =>
      Promise.resolve([
        { id: 'line:z1', space: 'list:L42', kind: 'line', title: 'Party 2025', text: 'Balloon pump\nborrowed', at: 1, url: '/lists?id=L42', score: 1 },
        { id: 'line:k2', space: 'list:L9', kind: 'line', title: 'Secret plans', text: 'Hide balloons', at: 2, url: '/lists?id=L9', score: 1 },
      ] as never),
    );
    const search = await refSearch('line');
    const found = await search('balloo', options());
    expect(found.map((option) => [option.id, option.title, option.subtitle])).toEqual([
      ['i9', 'Balloons for Ravi', 'Groceries'],
      ['k2', 'Hide balloons', 'Secret plans'],
      ['z1', 'Balloon pump', 'Party 2025'],
    ]);
    expect(fakeLib.search.query).toHaveBeenCalledWith('balloo', expect.objectContaining({ kinds: ['line'] }));
    fakeLib.search.query.mockImplementation(() => Promise.resolve([]));
  });

  it('never says end-to-end for plain words when the record says so late (the space went end-to-end after it was read)', async () => {
    await show({ id: 'L6' }, (more) => {
      more.put('List', 'me', [listRecord('L6', 'Q3 tasks', { visibility: 'private', organizer: 'ben', mine: false, canEdit: false, participants: ['ana'], itemCount: 1 })]);
      more.put('ListItem', 'L6', [itemRecord('L6', 'q1', 'Ship it', 'a')]);
    });
    expect(await screen.findByRole('heading', { level: 2, name: /Q3 tasks/ })).toBeTruthy();
    // Its space's status (asked once the list shows) says end-to-end; its words are still plain.
    await waitFor(() => expect(handles.get('list:L6')?.status.value.e2e).toBe(true));
    await waitFor(() => expect(document.querySelector('.e2ee-badge[data-tone="waiting"]')).toBeTruthy());
    expect(document.querySelector('.e2ee-badge[data-tone="on"]')).toBeNull();
  });

  it("moves an owner's list that is still plain once its space went end-to-end elsewhere, saying so meanwhile", async () => {
    // Another member's device made the space's first key (the grants worker), so the record says e2e, but
    // the title and lines are as they were before.
    await show({ id: 'L7' }, (more) => {
      more.put('List', 'me', [listRecord('L7', 'Lisbon trip', { e2e: true, visibility: 'private', participants: ['ben'], itemCount: 1 })]);
      more.put('ListItem', 'L7', [itemRecord('L7', 'p1', 'Book flights', 'a')]);
    });
    keysRequest.mockImplementation((_method, _path, body) => {
      const sent = body as { lists?: { id: string }[]; items?: { id: string }[] };
      return Promise.resolve({ done: { lists: (sent.lists ?? []).map((entry) => entry.id), items: (sent.items ?? []).map((entry) => entry.id), events: [] }, conflicts: {}, refused: {} });
    });
    expect(await screen.findByRole('heading', { level: 2, name: /Lisbon trip/ })).toBeTruthy();
    // Not "End-to-end" while the words are still plain on the server.
    expect(document.querySelector('.e2ee-badge[data-tone="on"]')).toBeNull();
    expect(document.querySelector('.e2ee-badge[data-tone="waiting"]')).toBeTruthy();
    await waitFor(() => expect(keysRequest.mock.calls.some(([, , body]) => (body as { lists?: { id: string }[] }).lists?.some((entry) => entry.id === 'L7'))).toBe(true));
    const bodies = keysRequest.mock.calls.map(([, , body]) => body as { lists?: { id: string; title: string }[]; items?: { id: string; text: string }[] });
    const line = bodies.flatMap((body) => body.items ?? []).find((item) => item.id === 'p1');
    expect(fakeOpen('list:L7', 'item:p1:text', line?.text ?? '')).toBe('Book flights');
    const list = bodies.flatMap((body) => body.lists ?? []).find((entry) => entry.id === 'L7');
    expect(fakeOpen('list:L7', 'title', list?.title ?? '')).toBe('Lisbon trip');
  });
});

describe('end-to-end lists with the other sections', () => {
  beforeAll(warmUp);
  beforeEach(async () => {
    toasts.value = [];
    (await import('./e2ee/sealed')).forgetOpened();
  });
  afterEach(() => {
    cleanup();
    stopEngine();
  });

  it('adds a list to an end-to-end chat as a sealed card, the chat named as opened', async () => {
    await show({});
    const posted: { path: string; body: unknown }[] = [];
    server.route('GET', '/api/chat/conversations', () => ({ conversations: [{ id: 'c1', title: fakeSeal('chat:c1', 'title', 'Family'), e2ee: 'e2e' }] }));
    server.route('POST', '/api/chat/conversations/c1/cards', ({ body }) => {
      posted.push({ path: 'cards', body });
      return {};
    });
    server.route('POST', '/api/chat/conversations/c1/refs', ({ body }) => {
      posted.push({ path: 'refs', body });
      return { ref: {} };
    });
    const { ChatShare } = await import('./ui/ChatShare');
    const closed = vi.fn();
    render(<ChatShare open listId="L9" title="Secret plans" onClose={closed} />);
    expect(await screen.findByRole('option', { name: 'Family' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(closed).toHaveBeenCalled());
    // The card first (sealed, signed), then the link: the server posts no second card.
    expect(posted.map((entry) => entry.path)).toEqual(['cards', 'refs']);
    const card = posted[0]?.body as { kind: string; id: string; e2e: { v: number; e: number; iv: string; ct: string; dev: string; sig: string }; push: { space: string } };
    expect(card).toMatchObject({ kind: 'list', id: 'L9', e2e: { v: 2, e: 1, dev: 'D'.repeat(22) }, push: { space: 'chat:c1' } });
    const payload = JSON.parse(fakeOpen('chat:c1', 'msg', `e2e1.${card.e2e.e}.${card.e2e.iv}.${card.e2e.ct}`)) as unknown;
    expect(payload).toEqual({ text: '', mentions: [], card: { kind: 'list', id: 'L9', title: 'Secret plans' } });
  });

  it('names an end-to-end group as opened, or "A group" when it can\'t', async () => {
    const { chatName } = await import('./e2ee/chat');
    const { isLocked } = await import('./e2ee/sealed');
    const name = fakeSeal('chat:c1', 'title', 'Family');
    expect(chatName('c1', 'a group', name)).toBe('A group');
    await waitFor(() => expect(chatName('c1', 'a group', name)).toBe('Family'));
    expect(chatName('c2', 'Cy')).toBe('Cy');
    // A name sealed for another chat doesn't open there.
    const other = fakeSeal('chat:c9', 'title', 'Other');
    expect(chatName('c3', 'a group', other)).toBe('A group');
    await waitFor(() => expect(isLocked(other)).toBe(true));
    expect(chatName('c3', 'a group', other)).toBe('A group');
  });

  it("seals a list call's title in the meeting's own space", async () => {
    await show({});
    const patched: unknown[] = [];
    server.route('PATCH', '/api/meet/M1', ({ body }) => {
      patched.push(body);
      return { id: 'M1' };
    });
    const { finishMeeting } = await import('./e2ee/write');
    await finishMeeting('M1', 'Plan the party', 'Secret plans');
    const sent = patched[0] as { title: string; push: { space: string } };
    expect(fakeOpen('meet:M1', 'title', sent.title)).toBe('Plan the party');
    expect(sent.push.space).toBe('meet:M1');
  });
});
