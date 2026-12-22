// People, contacts and groups as references (shell/person-refs.ts and
// shell/person-peek.tsx): '@' mixes Aird people and contacts, same names are
// told apart, the sign alone shows people mentioned lately; a person's peek
// is their hub (online now, Message, Call, what you share, mail, the next
// meeting together); a contact's offers "Email them a link"; a group's says
// what it is and, to its members, who is in it.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedRef } from '@contracts/refs';
import type { SectionManifest } from '@contracts/section';
import type { Me } from '@contracts/wire.generated';
import { getEngine, stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { RefChip, useRefSearch } from '@kit/ref';
import { RefHost } from '@kit/ref/host';
import { setupFakeRefs, type FakeRefs } from '@kit/ref/testing';
import { configureRefs, refsHttp, type RefsHttp } from '@lib/refs/config';
import { noteUse } from '@lib/refs/frecency';
import { kindDef } from '@lib/refs/registry';
import { contactKind, groupHref, groupKind, groupKindName, PEOPLE_KINDS, personKind, registerPeopleRefs } from './person-refs';
import { groupOption, personOption, personSubtitle, recentIds, searchContacts, searchPeople } from './person-search';
import { ContactPeek, eventStart, forgetHubs, GroupPeek, linkMail, mergeMeetings, PersonPeek, PersonView } from './person-peek';
import { bindRouter, manifests, me } from './state';

const section = (id: string, plugin: string | null = id): SectionManifest => ({ id, title: `${id}.title`, icon: 'file', plugin, nav: { order: 1, path: `/${id}` }, routes: [{ path: `/${id}`, load: () => Promise.resolve({ default: () => null }) }] });

const ME: Me = {
  user: { username: 'ana', displayName: 'Ana Silva', avatarUrl: '', isAdmin: false },
  plugins: { chat: true, mail: true, contacts: true, calendar: true },
  flags: {},
  mail: { primary: 'ana@example.com', shared: [] },
  build: 'test',
};

const signal = () => new AbortController().signal;

let refs: FakeRefs | null = null;
let fake: FakeJmap;

/** Route these refs calls to the fake JMAP server's routes (hub, groups); the rest to setupFakeRefs. */
function refsThroughServer(prefixes: readonly string[]): void {
  const base = refsHttp();
  const engine = getEngine().http;
  const mine = (url: string) => prefixes.some((prefix) => url.startsWith(prefix));
  const http: RefsHttp = {
    get: (url, options) => (mine(url) ? engine.get(url, options) : base.get(url, options)),
    post: (url, body, options) => (mine(url) ? engine.post(url, body, options) : base.post(url, body, options)),
    del: (url, options) => base.del(url, options),
  };
  configureRefs({ http });
}

function people(items: readonly ResolvedRef[] = []): FakeRefs {
  refs = setupFakeRefs({ kinds: PEOPLE_KINDS, items });
  refsThroughServer(['/api/refs/hub/', '/api/refs/groups']);
  return refs;
}

const BEN: ResolvedRef = { kind: 'person', name: 'ben', state: 'ok', canOpen: true, title: 'Ben Brooks', entity: { kind: 'person', id: 'ben', url: '/r/person/ben' } };

beforeEach(() => {
  fake = new FakeJmap();
  startTestEngine({ server: fake });
  manifests.value = [section('chat'), section('mail'), section('contacts'), section('calendar'), section('tags', null)];
  me.value = ME;
  forgetHubs();
  localStorage.clear();
});

afterEach(() => {
  refs?.cleanup();
  refs = null;
  stopEngine();
  delete (globalThis as { AirdChatWS?: unknown }).AirdChatWS;
  delete (globalThis as { __AIRD_CALLS_ENABLED__?: unknown }).__AIRD_CALLS_ENABLED__;
  history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

// ── Suggestions ────────────────────────────────────────────────────────────

describe('people for @', () => {
  it('tells two people with the same name apart by @username and address', async () => {
    people();
    fake.route('GET', '/api/users/search', () => ({
      users: [
        { username: 'sam.k', display_name: 'Sam', email: 'sam.k@example.net' },
        { username: 'sam.r', display_name: 'Sam', email: 'sam.r@example.net' },
        { username: 'samir' },
      ],
    }));
    const found = await searchPeople('sam', 10, signal());
    expect(found.map((option) => [option.title, option.subtitle])).toEqual([
      ['Sam', '@sam.k · sam.k@example.net'],
      ['Sam', '@sam.r · sam.r@example.net'],
      ['samir', '@samir'],
    ]);
    expect(found[0]).toMatchObject({ kind: 'person', id: 'sam.k', name: 'sam.k', avatar: { username: 'sam.k', email: 'sam.k@example.net', avatarUrl: '/api/avatar/sam.k' } });
    expect(personSubtitle('ben')).toBe('@ben');
  });

  it('asks the directory only from two letters; the sign alone shows people mentioned lately, removed ones left out', async () => {
    people([BEN, { kind: 'person', name: 'lakshmi', state: 'gone', canOpen: false, title: 'Lakshmi' }]);
    const asked = vi.fn(() => ({ users: [] }));
    fake.route('GET', '/api/users/search', asked);
    expect(await searchPeople('', 5, signal())).toEqual([]);
    noteUse({ kind: 'person', id: 'lakshmi' }, 'lakshmi');
    noteUse({ kind: 'person', id: 'ben' }, 'ben');
    noteUse({ kind: 'person', id: 'ben' }, 'ben');
    expect(recentIds('person', 5)).toEqual(['ben', 'lakshmi']);
    const recent = await searchPeople('', 5, signal());
    expect(recent.map((option) => [option.id, option.title])).toEqual([['ben', 'Ben Brooks']]);
    expect(await searchPeople('b', 5, signal())).toHaveLength(1);
    expect(await searchPeople('x', 5, signal())).toEqual([]);
    expect(asked).not.toHaveBeenCalled();
  });

  it('puts someone mentioned lately first, with the directory’s details, and keeps them when the directory is down', async () => {
    people([BEN]);
    noteUse({ kind: 'person', id: 'ben' }, 'ben');
    fake.route('GET', '/api/users/search', () => ({ users: [{ username: 'bea', display_name: 'Bea' }, { username: 'ben', display_name: 'Ben Brooks', email: 'ben@example.net' }] }));
    const found = await searchPeople('be', 5, signal());
    expect(found.map((option) => option.id)).toEqual(['ben', 'bea']);
    expect(found[0]?.subtitle).toBe('@ben · ben@example.net');
    fake.route('GET', '/api/users/search', () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- the fake server answers with an error this way
      throw new Response('down', { status: 503 });
    });
    expect((await searchPeople('be', 5, signal())).map((option) => option.id)).toEqual(['ben']);
    forgetUsesFor();
    await expect(searchPeople('be', 5, signal())).rejects.toBeTruthy();
  });

  it('finds contacts in every address book, with their book, and only with Contacts on', async () => {
    people();
    fake.put('ContactCard', [
      { id: 'k1', name: { full: 'Priya Nair' }, emails: { e: { address: 'priya@client.example' } } },
      { id: 'k2', kind: 'group', name: { full: 'Priya’s team' } },
      { id: 'k3', name: { full: '' }, phones: { p: { number: '1' } } },
    ]);
    const found = await searchContacts('priya', 10, signal());
    expect(found).toEqual([{ kind: 'contact', id: 'k1', accountId: fake.accountId, title: 'Priya Nair', subtitle: 'priya@client.example', avatar: { name: 'Priya Nair', email: 'priya@client.example' }, icon: 'contact', personal: true }]);
    expect(await searchContacts('', 10, signal())).toEqual([]);
    me.value = { ...ME, plugins: { ...ME.plugins, contacts: false } };
    expect(await searchContacts('priya', 10, signal())).toEqual([]);
  });

  it('mixes people and contacts under @, a contact who is on Aird shown once', async () => {
    people();
    fake.route('GET', '/api/users/search', () => ({ users: [{ username: 'priya', display_name: 'Priya Nair', email: 'priya@client.example' }] }));
    fake.put('ContactCard', [
      { id: 'k1', name: { full: 'Priya Nair' }, emails: { e: { address: 'priya@client.example' } } },
      { id: 'k2', name: { full: 'Priya Plumber' }, emails: { e: { address: 'plumber@pipes.example' } } },
    ]);
    let state: ReturnType<typeof useRefSearch> | null = null;
    function Probe() {
      state = useRefSearch(['person', 'contact'], 'priya', true);
      return null;
    }
    render(<Probe />);
    await waitFor(() => expect(state?.busy).toBe(false));
    expect(state!.options.map((option) => `${option.kind}:${option.id}`)).toEqual(['person:priya', 'contact:k2']);
  });

  it('gives contacts a minted name and people their username', async () => {
    people();
    expect(await contactKind.name({ kind: 'contact', id: 'k1', accountId: 'a', title: 'Priya' })).toBe('k1-ab12');
    expect(await personKind.name(personOption('ben', 'Ben'))).toBe('ben');
    expect(personKind.href(BEN)).toBe('/r/person/ben');
  });

  it('registers from the shell and wins over a section’s kind of the same name', async () => {
    refs = setupFakeRefs({ kinds: [] });
    const undo = registerPeopleRefs();
    expect(await kindDef('person')).toBe(personKind);
    expect(await kindDef('group')).toBe(groupKind);
    expect(await kindDef('contact')).toBe(contactKind);
    undo();
  });
});

function forgetUsesFor(): void {
  localStorage.clear();
}

describe('groups for @@', () => {
  it('searches /api/refs/groups and names each by its registry name', async () => {
    people();
    fake.route('GET', '/api/refs/groups', ({ url }) => ({
      groups: url.searchParams.get('q') === 'des' ? [
        { id: 'chat:c9', name: 'Design team', kind: 'chat', members: 4, token: '@@design-team' },
        { id: 'tag:7', name: 'Design files', kind: 'tag', members: 1, token: '@@design-files' },
        { id: 'org:3', name: 'Design org', kind: 'org', members: 0, token: '' },
      ] : [],
    }));
    const found = await groupKind.search('des', { limit: 10, signal: signal() });
    expect(found.map((option) => [option.id, option.title, option.subtitle, option.icon, option.name])).toEqual([
      ['chat:c9', 'Design team', 'Chat group · 4 people', 'message', 'design-team'],
      ['tag:7', 'Design files', 'Access tag · 1 person', 'tag', 'design-files'],
      ['org:3', 'Design org', 'Organization group · No one yet', 'building', undefined],
    ]);
    // No registry name yet: the server mints one.
    expect(await groupKind.name(found[2]!)).toBe('org:3-ab12');
    expect(await groupKind.name(found[0]!)).toBe('design-team');
  });

  it('goes to the chat, the tag, or the group’s own page', () => {
    const item = (id: string): ResolvedRef => ({ kind: 'group', name: 'g', state: 'ok', canOpen: true, title: 'G', entity: { kind: 'group', id } });
    expect(groupHref(item('chat:c9'))).toBe('/chat?c=c9');
    expect(groupHref(item('tag:7'))).toBe('/tags?tag=7');
    expect(groupHref(item('org:3'))).toBe('/r/group/g');
    expect(groupKindName('org:3')).toBe('Organization group');
    expect(groupOption({ id: 'chat:x', name: '', kind: 'chat', members: 2, token: '@@x' }).title).toBe('chat:x');
  });
});

// ── A person's peek: the hub ───────────────────────────────────────────────

const HUB = {
  person: { username: 'ben', name: 'Ben Brooks', active: true, email: 'ben@example.net', online: true },
  lists: [{ id: 'L1', slug: 'groceries', title: 'Groceries', url: '/lists?id=L1', done: 1, total: 3 }],
  polls: [{ id: 'P1', slug: 'pizza', title: 'Pizza?', url: '/polls?id=P1', closed: true }],
  meetings: [{ id: 'M1', slug: 'standup', title: 'Standup', url: '/meet/standup', startsAt: new Date(Date.now() + 3_600_000).toISOString(), endsAt: '', state: 'upcoming', live: false }],
};

describe('a person’s peek', () => {
  it('shows the card at once, then online now, Message, Call, what you share and the next meeting', async () => {
    people([BEN]);
    (globalThis as { __AIRD_CALLS_ENABLED__?: boolean }).__AIRD_CALLS_ENABLED__ = true;
    const pending: { answer?: (value: unknown) => void } = {};
    fake.route('GET', '/api/refs/hub/ben', () =>
      new Promise((resolve) => {
        pending.answer = resolve;
      }),
    );
    const { container } = render(<PersonPeek item={BEN} onOpenLarge={() => undefined} compact />);
    expect(screen.getByText('Ben Brooks')).toBeTruthy();
    expect(screen.getByText('@ben')).toBeTruthy();
    expect(container.querySelector('[aria-busy="true"] .kit-skeleton')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Message' })).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Call' })).toBeTruthy();
    act(() => pending.answer?.(HUB));
    expect(await screen.findByText('Online now')).toBeTruthy();
    expect(screen.getByText('ben@example.net')).toBeTruthy();
    const groceries = screen.getByRole('link', { name: /Groceries/ });
    expect(groceries.getAttribute('href')).toBe('/lists?id=L1');
    expect(within(groceries).getByText('1 of 3')).toBeTruthy();
    expect(within(screen.getByRole('link', { name: /Pizza\?/ })).getByText('Closed')).toBeTruthy();
    expect(screen.getByText('Next meeting together')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Standup/ }).getAttribute('href')).toBe('/meet/standup');
  });

  it('follows chat presence live, and says nothing about it to someone who shares no chat', async () => {
    people([BEN]);
    const listeners: ((message: unknown) => void)[] = [];
    (globalThis as { AirdChatWS?: unknown }).AirdChatWS = {
      connect: () => undefined,
      subscribe: (listener: (message: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
    };
    fake.route('GET', '/api/refs/hub/ben', () => ({ ...HUB, person: { username: 'ben', name: 'Ben Brooks', active: true } }));
    render(<PersonPeek item={BEN} onOpenLarge={() => undefined} compact />);
    await screen.findByText('Groceries');
    expect(screen.queryByText('Online now')).toBeNull();
    expect(screen.queryByText('Offline')).toBeNull();
    act(() => listeners.forEach((listener) => listener({ type: 'chat_presence', username: 'ben', online: true })));
    expect(await screen.findByText('Online now')).toBeTruthy();
    act(() => listeners.forEach((listener) => listener({ type: 'chat_presence', username: 'ben', online: false })));
    expect(await screen.findByText('Offline')).toBeTruthy();
  });

  it('has no Message or Call without chat, no Call without calls, and says when there is nothing shared', async () => {
    people([BEN]);
    me.value = { ...ME, plugins: { ...ME.plugins, chat: false } };
    fake.route('GET', '/api/refs/hub/ben', () => ({ person: HUB.person, lists: [], polls: [], meetings: [] }));
    render(<PersonPeek item={BEN} onOpenLarge={() => undefined} compact />);
    expect(await screen.findByText('Nothing shared yet.')).toBeTruthy();
    expect(screen.getByText('Nothing planned together.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Message' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Call' })).toBeNull();
  });

  it('opens the direct chat with Message', async () => {
    people([BEN]);
    const actions = await import('@actions');
    const ran = vi.spyOn(actions, 'runActionById').mockResolvedValue(true);
    fake.route('GET', '/api/refs/hub/ben', () => HUB);
    render(<PersonPeek item={BEN} onOpenLarge={() => undefined} compact />);
    fireEvent.click(await screen.findByRole('button', { name: 'Message' }));
    await waitFor(() => expect(ran).toHaveBeenCalled());
    expect(ran.mock.calls[0]?.[0]).toBe('chat.message-person');
    expect(ran.mock.calls[0]?.[1]).toMatchObject({ selection: [{ kind: 'person', id: 'ben', title: 'Ben Brooks' }] });
  });

  it('shows recent mail between you from the browser’s own mail', async () => {
    people([BEN]);
    fake.route('GET', '/api/refs/hub/ben', () => HUB);
    fake.put('Email', [
      { id: 'e1', subject: 'Trip plans', from: [{ name: 'Ben Brooks', email: 'ben@example.net' }], to: [{ email: 'ana@example.com' }], receivedAt: '2026-12-18T10:00:00Z', mailboxIds: { inbox: true }, keywords: {} },
    ]);
    render(<PersonView item={BEN} onClose={() => undefined} />);
    const mail = await screen.findByRole('link', { name: /Trip plans/ });
    expect(mail.getAttribute('href')).toBe(`/mail?account=${fake.accountId}&email=e1`);
    // The server picks the mail from, to or copied to them (the fake doesn't filter by address).
    const asked = fake.requests.flatMap((request) => request.methodCalls).find(([name]) => name === 'Email/query');
    expect(asked?.[1]).toMatchObject({
      filter: { operator: 'OR', conditions: [{ from: 'ben@example.net' }, { to: 'ben@example.net' }, { cc: 'ben@example.net' }] },
      sort: [{ property: 'receivedAt', isAscending: false }],
    });
  });

  it('a removed account shows greyed in its chip and peek: “Lakshmi (no longer on Aird)”', async () => {
    people([{ kind: 'person', name: 'lakshmi', state: 'gone', canOpen: false, title: 'Lakshmi' }]);
    render(
      <>
        <RefChip token={{ kind: 'person', name: 'lakshmi' }} />
        <RefHost />
      </>,
    );
    const chip = await screen.findByRole('button', { name: /Lakshmi/ });
    await waitFor(() => expect(chip.getAttribute('data-state')).toBe('gone'));
    fireEvent.click(chip);
    expect(await screen.findByText('Lakshmi (no longer on Aird)')).toBeTruthy();
  });
});

describe('your own peek', () => {
  it('is just your card, with no hub to load', async () => {
    people([{ ...BEN, name: 'ana', title: 'Ana Silva', entity: { kind: 'person', id: 'ana', url: '/r/person/ana' } }]);
    const { container } = render(<PersonPeek item={{ ...BEN, name: 'ana', title: 'Ana Silva', entity: { kind: 'person', id: 'ana', url: '/r/person/ana' } }} onOpenLarge={() => undefined} compact />);
    expect(screen.getByText('Ana Silva')).toBeTruthy();
    await waitFor(() => expect(container.querySelector('.contacts-ref-hub')).toBeNull());
    expect(container.querySelector('.kit-skeleton')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Message' })).toBeNull();
  });
});

describe('a person removed since', () => {
  it('greys the card and offers nothing', async () => {
    people([BEN]);
    fake.route('GET', '/api/refs/hub/ben', () => ({ person: { username: 'ben', name: 'Ben Brooks', active: false }, lists: [], polls: [], meetings: [] }));
    const { container } = render(<PersonPeek item={BEN} onOpenLarge={() => undefined} compact />);
    expect(await screen.findByText('Ben Brooks (no longer on Aird)')).toBeTruthy();
    expect(container.querySelector('.kit-person-card[data-muted]')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('meetings together', () => {
  it('puts a running call first, then by time, and shows a calendar copy of an Aird meeting once', () => {
    const at = Date.UTC(2026, 11, 22, 9, 0);
    const merged = mergeMeetings(
      [
        { id: 'M1', slug: 'standup', title: 'Standup', url: '/meet/standup', startsAt: new Date(at).toISOString(), endsAt: '', state: 'upcoming', live: false },
        { id: 'M2', slug: 'now', title: 'Call now', url: '/meet/now', startsAt: '', endsAt: '', state: 'in_call', live: true },
      ],
      [
        { id: 'ev1', account: 'a', title: 'Standup', start: '2026-12-22T09:00:00', timeZone: 'UTC' },
        { id: 'ev2', account: 'a', title: 'Lunch', start: '2026-12-21T12:00:00', timeZone: 'UTC' },
      ],
      at - 86_400_000,
    );
    expect(merged.map((item) => item.key)).toEqual(['m:M2', 'e:a:ev2', 'm:M1']);
    expect(merged[1]?.url).toBe('/calendar?account=a&event=ev2');
    expect(eventStart({ start: '2026-12-22', showWithoutTime: true })).toBe(Date.UTC(2026, 11, 22));
    expect(eventStart({ start: 'garbage' })).toBeNull();
  });
});

// ── A contact ──────────────────────────────────────────────────────────────

const PRIYA = (account: string): ResolvedRef => ({ kind: 'contact', name: 'k1-ab12', state: 'ok', canOpen: true, title: 'Priya Nair', entity: { kind: 'contacts.card', id: 'k1', accountId: account, url: `/contacts?account=${account}&card=k1` } });

describe('a contact’s peek', () => {
  it('shows the card and says mentioning them tells them nothing; “Email them a link” opens Mail’s composer', async () => {
    people();
    fake.put('ContactCard', [{ id: 'k1', name: { full: 'Priya Nair' }, emails: { a: { address: 'priya@client.example', pref: 1 }, b: { address: 'p.nair@home.example', pref: 2 } }, phones: { p: { number: '+91 98 7654' } }, organizations: { o: { name: 'Client Co' } } }]);
    history.replaceState(null, '', '/lists?id=L1');
    render(<ContactPeek item={PRIYA(fake.accountId)} onOpenLarge={() => undefined} compact />);
    expect(await screen.findByText('priya@client.example')).toBeTruthy();
    expect(screen.getByText('p.nair@home.example')).toBeTruthy();
    expect(screen.getByText('+91 98 7654')).toBeTruthy();
    expect(screen.getByText('Client Co')).toBeTruthy();
    expect(screen.getByText(/Not on Aird/)).toBeTruthy();
    const route = vi.fn();
    bindRouter(route);
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Email them a link' }));
      await waitFor(() => expect(route).toHaveBeenCalled());
    } finally {
      bindRouter(null);
    }
    const target = new URL(String(route.mock.calls[0]?.[0]), globalThis.location.href);
    expect(target.pathname).toBe('/mail');
    const mailto = target.searchParams.get('compose') ?? '';
    expect(mailto.startsWith('mailto:priya@client.example?')).toBe(true);
    expect(decodeURIComponent(mailto)).toContain('Ana Silva mentioned you');
    expect(decodeURIComponent(mailto)).toContain(`${globalThis.location.origin}/lists?id=L1`);
  });

  it('writes the link mail with spaces as %20 (mailto reads + as a plus)', () => {
    const mailto = linkMail('a+b@x.example', 'Ana', 'https://aird.example/lists?id=1');
    expect(mailto).toMatch(/^mailto:a%2Bb@x\.example\?subject=Ana%20mentioned%20you&body=/);
    expect(mailto).not.toContain('+');
  });

  it('says so when the card was deleted', async () => {
    people();
    render(<ContactPeek item={PRIYA(fake.accountId)} onOpenLarge={() => undefined} compact />);
    expect(await screen.findByText('Deleted contact')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Email them a link' })).toBeNull();
  });
});

// ── A group ────────────────────────────────────────────────────────────────

const GROUP = (id: string, members = 3): ResolvedRef => ({ kind: 'group', name: 'design-team', state: 'ok', canOpen: true, title: 'Design team', entity: { kind: 'group', id }, live: { members } });

describe('a group’s peek', () => {
  it('shows its kind, how many and, to a member, who; a chat group opens its chat', async () => {
    people();
    fake.route('GET', '/api/next/tags/groups/chat:c9', () => ({ id: 'chat:c9', kind: 'chat', name: 'Design team', members: 3, state: 'ok', people: ['ana', 'ben', 'cleo'] }));
    render(<GroupPeek item={GROUP('chat:c9')} onOpenLarge={() => undefined} compact />);
    expect(screen.getByText('Chat group')).toBeTruthy();
    expect(screen.getByText('3 people')).toBeTruthy();
    const who = await screen.findByRole('list', { name: "Who's in it" });
    expect(within(who).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['ana', 'ben', 'cleo']);
    expect(screen.getByRole('button', { name: 'Open the chat' })).toBeTruthy();
  });

  it('keeps the names from someone who isn’t in it, and says when it’s paused or gone', async () => {
    people();
    fake.route('GET', '/api/next/tags/groups/org:3', () => ({ id: 'org:3', kind: 'org', name: 'Finance', members: 12, state: 'paused' }));
    const { unmount } = render(<GroupPeek item={GROUP('org:3', 12)} onOpenLarge={() => undefined} compact />);
    expect(await screen.findByText(/Paused/)).toBeTruthy();
    expect(screen.getByText('Organization group')).toBeTruthy();
    expect(screen.getByText('12 people')).toBeTruthy();
    expect(screen.queryByRole('list', { name: "Who's in it" })).toBeNull();
    unmount();
    fake.route('GET', '/api/next/tags/groups/tag:7', () => ({ id: 'tag:7', kind: 'tag', name: 'Design files', members: 2, state: 'ok' }));
    render(<GroupPeek item={GROUP('tag:7', 2)} onOpenLarge={() => undefined} compact />);
    expect(await screen.findByText("Only its members see who's in it.")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open the chat' })).toBeNull();
  });

  it('never asks for a group id it doesn’t recognise', async () => {
    people();
    const asked = vi.fn(() => ({}));
    fake.route('GET', '/api/next/tags/groups/../secret', asked);
    render(<GroupPeek item={GROUP('../secret')} onOpenLarge={() => undefined} compact />);
    expect(await screen.findByText(/Couldn't load this/)).toBeTruthy();
    expect(asked).not.toHaveBeenCalled();
  });
});
