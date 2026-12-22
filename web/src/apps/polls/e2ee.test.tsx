// End-to-end polls on the page, with a stand-in for lib/e2ee: a sealed poll
// shows opened with its badge, a new private poll claims its id and goes out
// sealed (question and each option under its own field), and the migration
// seals the person's private polls in place. With the other sections: a
// mention carries a sealed push, a poll goes into an end-to-end chat as a
// sealed card, and an end-to-end group's name shows opened.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { signal } from '@preact/signals';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { toasts } from '@kit/toast';
import { FakePolls, nav, pollRecord, renderScreen, seedPolls, warmUp } from './fixtures';
import source from './source';

vi.mock('@shell', async (importOriginal) => {
  const shell = (await import('./fixtures')).mockShell(await importOriginal());
  return { ...shell, useMe: () => ({ ...shell.useMe(), flags: { e2ee: true } }) };
});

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

const moved = (_method: string, _path: string, body?: unknown): Promise<unknown> => Promise.resolve({ done: ((body as { polls?: { id: string }[] }).polls ?? []).map((poll) => poll.id), conflicts: {}, refused: {} });
const keysRequest = vi.fn(moved);
const fakeLib = {
  e2ee: { state: signal('on') },
  space: (id: string) => ({
    id,
    status: signal({ e2e: true, ready: true, waiting: [], epoch: 1 }),
    ensure: () => Promise.resolve(true),
    seal: (field: string, text: string) => Promise.resolve(fakeSeal(id, field, text)),
    open: (field: string, sealed: string) => Promise.resolve(fakeOpen(id, field, sealed)),
    sealJSON: (field: string, value: unknown) => Promise.resolve(fakeSeal(id, field, JSON.stringify(value))),
    sealPush: (n: { title: string; body: string }) => Promise.resolve({ v: 1, space: id, e: 1, iv: 'iv', ct: b64([n.title, n.body].join('|')) }),
  }),
  signMessage: () => ({ dev: 'D'.repeat(22), sig: 'S'.repeat(86) }),
  search: { put: vi.fn(() => Promise.resolve()), remove: vi.fn(() => Promise.resolve()) },
  keysRequest,
};
vi.mock('@kit/e2ee/lib', () => ({ loadE2EE: () => Promise.resolve(fakeLib), settle: (work: () => unknown) => Promise.resolve().then(work), forgetE2EE: () => undefined }));
vi.mock('@lib/e2ee', () => ({ space: fakeLib.space, keysRequest: (method: string, path: string, body?: unknown) => keysRequest(method, path, body) }));

let polls: FakePolls;

async function show(initial: Record<string, string>, more?: (polls: FakePolls) => void) {
  const server = new FakeJmap();
  polls = new FakePolls();
  seedPolls(polls);
  more?.(polls);
  const space = 'poll:P9';
  polls.put([
    pollRecord('P9', fakeSeal(space, 'question', 'Surprise for Dee?'), [], {
      e2e: true,
      visibility: 'private',
      options: [
        { id: 'P9-a', label: fakeSeal(space, 'option:P9-a', 'Cake'), others: 1 },
        { id: 'P9-b', label: fakeSeal(space, 'option:P9-b', 'Flowers'), others: 0 },
      ],
    }),
    pollRecord('P8', 'Team lunch?', ['Dosa', 'Thali'], { visibility: 'private' }),
  ]);
  polls.serve(server);
  server.route('POST', '/api/next/polls/e2ee/claim', () => ({ id: 'claimedPOLL1' }));
  startTestEngine({ server, sources: [source] });
  await renderScreen(initial);
}

describe('end-to-end polls', () => {
  beforeAll(warmUp);
  beforeEach(async () => {
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
    keysRequest.mockClear();
    keysRequest.mockImplementation(moved);
    (await import('./e2ee/sealed')).forgetOpened();
    (await import('./e2ee/ui')).forgetTried();
  });
  afterEach(() => {
    cleanup();
    stopEngine();
  });

  it('shows a sealed poll opened, with the badge', async () => {
    await show({ id: 'P9' });
    expect(await screen.findByRole('heading', { level: 2, name: /Surprise for Dee\?/ })).toBeTruthy();
    expect(await screen.findByRole('button', { name: /Cake/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Flowers/ })).toBeTruthy();
    expect(document.querySelector('.e2ee-badge[data-tone="on"]')).toBeTruthy();
  });

  it('makes a new private poll end-to-end, each label under its option', async () => {
    await show({});
    const { createPoll } = await import('./data/store');
    await createPoll({ question: 'Where to, @ben?', options: [{ id: 'opt-1111', label: 'Goa' }, { id: 'opt-2222', label: 'Ooty' }], visibility: 'private' }).queued;
    await waitFor(() => expect(polls.sets.some((call) => call.create?.['poll'])).toBe(true));
    const made = polls.sets.find((call) => call.create?.['poll'])?.create?.['poll'] ?? {};
    expect(made['id']).toBe('claimedPOLL1');
    expect(fakeOpen('poll:claimedPOLL1', 'question', String(made['question']))).toBe('Where to, @ben?');
    const options = made['options'] as { id: string; label: string }[];
    expect(fakeOpen('poll:claimedPOLL1', 'option:opt-2222', options[1]?.label ?? '')).toBe('Ooty');
    expect(made['mentions']).toEqual(['ben']);
    // The people it names get a notification whose words only they can read.
    expect(made['push']).toMatchObject({ v: 1, space: 'poll:claimedPOLL1' });
  });

  it("seals a time poll's labels but keeps its slots plain (the Planner)", async () => {
    await show({});
    const { createPoll } = await import('./data/store');
    const slot = { startsAt: '2027-01-05T10:00:00.000Z', endsAt: '2027-01-05T11:00:00.000Z' };
    await createPoll({ question: 'Call?', kind: 'time', options: [{ id: 'opt-3333', label: '', ...slot }, { id: 'opt-4444', label: 'Room 2', startsAt: '2027-01-06T10:00:00.000Z', endsAt: '2027-01-06T11:00:00.000Z' }], visibility: 'private' }).queued;
    await waitFor(() => expect(polls.sets.some((call) => call.create?.['poll'])).toBe(true));
    const made = polls.sets.find((call) => call.create?.['poll'])?.create?.['poll'] ?? {};
    const options = made['options'] as { id: string; label: string; startsAt: string; endsAt: string }[];
    expect(options[0]).toMatchObject({ id: 'opt-3333', ...slot });
    expect(fakeOpen('poll:claimedPOLL1', 'option:opt-4444', options[1]?.label ?? '')).toBe('Room 2');
    expect(options[1]?.startsAt).toBe('2027-01-06T10:00:00.000Z');
    expect(made['kind']).toBe('time');
  });

  it('keeps public polls plain', async () => {
    await show({});
    const { createPoll } = await import('./data/store');
    await createPoll({ question: 'Office party?', options: [{ id: 'opt-3333', label: 'Yes' }, { id: 'opt-4444', label: 'No' }], visibility: 'public' }).queued;
    await waitFor(() => expect(polls.sets.some((call) => call.create?.['poll'])).toBe(true));
    expect(polls.sets.find((call) => call.create?.['poll'])?.create?.['poll']?.['question']).toBe('Office party?');
  });

  it('migrates private polls in place, and skips sealed and public ones', async () => {
    await show({});
    const migrate = (await import('./e2ee/migrate')).default;
    const progress = vi.fn((_done: number, _total: number | null, _note?: Readonly<Record<string, unknown>>) => Promise.resolve());
    await migrate({ signal: new AbortController().signal, saved: null, progress });
    const sent = keysRequest.mock.calls.flatMap(([, , body]) => (body as { polls: { id: string; question: string; options: { id: string; label: string }[] }[] }).polls);
    expect(sent.map((poll) => poll.id)).toEqual(['P8']);
    expect(fakeOpen('poll:P8', 'question', sent[0]?.question ?? '')).toBe('Team lunch?');
    expect(sent[0]?.options.map((option) => option.id)).toEqual(['P8-o1', 'P8-o2']);
    expect(progress).toHaveBeenCalledWith(1, null, { done: 1 });
  });

  // Another member's device made the space's first key once everyone was on (the grants worker), so the
  // record says e2e, but the question and options are as they were: readable on the server.
  const stillPlain = (more: FakePolls) =>
    more.put([pollRecord('P7', 'Lunch on Friday?', ['Dosa', 'Thali'], { e2e: true, visibility: 'private', people: ['ben'], updatedAt: '2026-12-11T10:00:00Z' })]);
  const sentFor = (id: string) =>
    keysRequest.mock.calls.flatMap(([, , body]) => (body as { polls: { id: string; ifMatch: string; question: string; options: { id: string; label: string }[] }[] }).polls).find((poll) => poll.id === id);

  it("seals an organizer's poll that is still plain once its space went end-to-end elsewhere, saying so meanwhile", async () => {
    await show({ id: 'P7' }, stillPlain);
    expect(await screen.findByRole('heading', { level: 2, name: /Lunch on Friday\?/ })).toBeTruthy();
    // Not "End-to-end" while its words are still readable on the server: "Turning on end-to-end".
    await waitFor(() => expect(document.querySelector('.e2ee-badge[data-tone="waiting"]')).toBeTruthy());
    expect(document.querySelector('.e2ee-badge[data-tone="on"]')).toBeNull();
    await waitFor(() => expect(sentFor('P7')).toBeTruthy());
    const sent = sentFor('P7');
    expect(sent?.ifMatch).toBe('2026-12-11T10:00:00Z');
    expect(fakeOpen('poll:P7', 'question', sent?.question ?? '')).toBe('Lunch on Friday?');
    expect(sent?.options.map((option) => fakeOpen('poll:P7', `option:${option.id}`, option.label))).toEqual(['Dosa', 'Thali']);
  });

  it("goes again with the server's finer time for the same second, never past a real change", async () => {
    await show({}, stillPlain);
    // The record's updatedAt is to the second; the server compares the time it stored.
    let stored = '2026-12-11T10:00:00.123456+00:00';
    keysRequest.mockImplementation((_method, _path, body) => {
      const sent = (body as { polls: { id: string; ifMatch: string }[] }).polls;
      const fits = sent.filter((poll) => poll.ifMatch === stored).map((poll) => poll.id);
      const conflicts = Object.fromEntries(sent.filter((poll) => poll.ifMatch !== stored).map((poll) => [poll.id, stored]));
      return Promise.resolve({ done: fits, conflicts, refused: {} });
    });
    const { movePoll } = await import('./e2ee/migrate');
    expect(await movePoll('P7')).toBe(true);
    expect(keysRequest.mock.calls.map(([, , body]) => (body as { polls: { ifMatch: string }[] }).polls[0]?.ifMatch)).toEqual(['2026-12-11T10:00:00Z', stored]);
    // Changed since it was read (another second): left for the next time it is opened.
    keysRequest.mockClear();
    stored = '2026-12-11T10:00:07.000001+00:00';
    expect(await movePoll('P7')).toBe(false);
    expect(keysRequest).toHaveBeenCalledTimes(1);
  });

  it("leaves someone else's poll that is still plain to its organizer, and never calls it end-to-end", async () => {
    await show({ id: 'P7' }, (more) =>
      more.put([pollRecord('P7', 'Lunch on Friday?', ['Dosa', 'Thali'], { e2e: true, visibility: 'private', mine: false, organizer: 'ben', canEdit: false })]),
    );
    expect(await screen.findByRole('heading', { level: 2, name: /Lunch on Friday\?/ })).toBeTruthy();
    await waitFor(() => expect(document.querySelector('.e2ee-badge[data-tone="waiting"]')).toBeTruthy());
    expect(document.querySelector('.e2ee-badge[data-tone="on"]')).toBeNull();
    await new Promise((settle) => setTimeout(settle, 50));
    expect(keysRequest).not.toHaveBeenCalled();
  });

  it('never says end-to-end for plain words when the record says so late (the space went end-to-end after it was read)', async () => {
    // A poll made in a chat: read before a member's device made its space's key, so its record still says plain.
    await show({ id: 'P5' }, (more) =>
      more.put([pollRecord('P5', 'Which fruit for the picnic?', ['Salak', 'Tamarillo'], { visibility: 'private', mine: false, organizer: 'ben', canEdit: false })]),
    );
    expect(await screen.findByRole('heading', { level: 2, name: /Which fruit for the picnic\?/ })).toBeTruthy();
    await waitFor(() => expect(document.querySelector('.e2ee-badge[data-tone="waiting"]')).toBeTruthy());
    expect(document.querySelector('.e2ee-badge[data-tone="on"]')).toBeNull();
  });

  it("seals the organizer's poll when its record says plain but its space is end-to-end", async () => {
    await show({ id: 'P5' }, (more) => more.put([pollRecord('P5', 'Which fruit for the picnic?', ['Salak', 'Tamarillo'], { visibility: 'private' })]));
    await waitFor(() => expect(fakeOpen('poll:P5', 'question', sentFor('P5')?.question ?? '')).toBe('Which fruit for the picnic?'));
  });

  it("opens an end-to-end poll in a reference's peek, and its organizer opening it there seals it", async () => {
    await show({}, stillPlain);
    const { PollRefPeek } = await import('./ui/PollRefPeek');
    const peek = (id: string) => render(<PollRefPeek item={{ token: { kind: 'poll', name: `${id}-slug` }, state: 'ok', entity: { kind: 'polls.poll', id, title: '' } } as never} onOpenLarge={() => undefined} />);
    peek('P9');
    // The options show opened, never as stored.
    expect(await screen.findByRole('button', { name: /Cake/ })).toBeTruthy();
    expect(document.body.textContent).not.toContain('e2e1.');
    cleanup();
    peek('P7');
    expect(await screen.findByRole('button', { name: /Dosa/ })).toBeTruthy();
    await waitFor(() => expect(fakeOpen('poll:P7', 'question', sentFor('P7')?.question ?? '')).toBe('Lunch on Friday?'));
  });

  it('suggests end-to-end polls for %% by their questions opened here, never as stored', async () => {
    await show({}, (more) => more.put([pollRecord('P6', fakeSeal('poll:P6', 'question', 'Dinner at Dee?'), [], { e2e: true, visibility: 'private' })]));
    const { forgetPolls, searchPolls } = await import('./refs');
    forgetPolls();
    // Nothing opened yet (and no screen opening them): both questions open at once, each waited for.
    cleanup();
    (await import('./e2ee/sealed')).forgetOpened();
    const found = await searchPolls('dee', 8);
    expect(found).toHaveLength(2);
    expect(found.map((option) => [option.id, option.title])).toEqual(
      expect.arrayContaining([
        ['P6', 'Dinner at Dee?'],
        ['P9', 'Surprise for Dee?'],
      ]),
    );
    const recent = await searchPolls('', 8);
    expect(recent.some((option) => option.title.startsWith('e2e1.'))).toBe(false);
  });
});

describe('end-to-end polls with the other sections', () => {
  beforeAll(warmUp);
  beforeEach(async () => {
    toasts.value = [];
    (await import('./e2ee/sealed')).forgetOpened();
  });
  afterEach(() => {
    cleanup();
    stopEngine();
  });

  it('adds a poll to an end-to-end chat as a sealed card', async () => {
    const server = new FakeJmap();
    polls = new FakePolls();
    seedPolls(polls);
    polls.serve(server);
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
    startTestEngine({ server, sources: [source] });
    const { ChatShare } = await import('./ui/ChatShare');
    const closed = vi.fn();
    render(<ChatShare open pollId="P9" question="Surprise for Dee?" onClose={closed} />);
    expect(await screen.findByRole('option', { name: 'Family' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(closed).toHaveBeenCalled());
    expect(posted.map((entry) => entry.path)).toEqual(['cards', 'refs']);
    const card = posted[0]?.body as { e2e: { e: number; iv: string; ct: string } };
    expect(JSON.parse(fakeOpen('chat:c1', 'msg', `e2e1.${card.e2e.e}.${card.e2e.iv}.${card.e2e.ct}`))).toEqual({ text: '', mentions: [], card: { kind: 'poll', id: 'P9', title: 'Surprise for Dee?' } });
  });

  it("labels an end-to-end group's chip with its opened name", async () => {
    const { chatLabel } = await import('./ui/chats');
    const chat = { conversationId: 'c1', title: 'a group', sealedTitle: fakeSeal('chat:c1', 'title', 'Family'), kind: 'group' as const, members: 3, follow: false, people: [], canChange: true, mine: true };
    expect(chatLabel(chat)).toBe('A group chat');
    await waitFor(() => expect(chatLabel(chat)).toBe('Family group chat'));
  });
});
