// Polls as references: the kind's suggestions and names, "Give people here
// access?" (only the organizer of a private poll is asked), the peek with its
// results and voting, chips in the question, Copy reference with '%%', groups
// on a poll's people, references typed in the question, and the mention dot.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefOption, ResolvedRef } from '@contracts/refs';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { setupFakeRefs, type FakeRefs } from '@kit/ref/testing';
import { toasts } from '@kit/toast';
import type { FullKindDef } from '@lib/refs/registry';
import { FakePolls, nav, pollRecord, renderScreen, seedPolls, warmUp } from './fixtures';
import manifest from './manifest';
import source from './source';

vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));

let polls: FakePolls;
let refs: FakeRefs | null = null;
let feed: Record<string, unknown>[] = [];
const reads: string[] = [];

function start() {
  const server = new FakeJmap();
  polls = new FakePolls();
  seedPolls(polls);
  polls.serve(server);
  server.route('GET', '/api/next/notifications', () => ({ items: feed, unread: feed.length, next: null }));
  server.route('POST', '/api/next/notifications/read', ({ body }) => {
    const group = String((body as { group?: unknown }).group);
    reads.push(group);
    feed = feed.map((item) => (item['group'] === group ? { ...item, readAt: 1 } : item));
    return { read: 1 };
  });
  server.route('GET', '/api/refs/groups', () => ({ groups: [{ id: 'chat:fam', name: 'Family', kind: 'chat', members: 3, token: '@@family' }] }));
  server.route('GET', '/api/next/tags/groups/chat:fam', () => ({ id: 'chat:fam', kind: 'chat', name: 'Family', members: 3, state: 'ok', people: ['ana', 'ben', 'cy'] }));
  server.route('GET', '/api/users/search', () => ({ users: [] }));
  startTestEngine({ server, sources: [source] });
}

async function pollKind(): Promise<FullKindDef> {
  const loaded = ((await manifest.refs?.()) ?? []) as readonly FullKindDef[];
  const found = loaded.find((def) => def.kind === 'poll');
  if (!found) throw new Error('no poll kind');
  return found;
}

const signal = () => new AbortController().signal;
const updates = (id: string) => polls.sets.flatMap((call) => (call.update?.[id] ? [call.update[id]] : []));
const item = (id: string, title: string): ResolvedRef => ({ kind: 'poll', name: `${id.toLowerCase()}-slug`, state: 'ok', canOpen: true, title, entity: { kind: 'polls.poll', id, url: `/polls?id=${id}` } });

describe('polls as references', () => {
  beforeAll(warmUp);
  beforeEach(() => {
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
    feed = [];
    reads.length = 0;
  });
  afterEach(async () => {
    cleanup();
    refs?.cleanup();
    refs = null;
    stopEngine();
    (await import('./data/mentions')).resetMentions();
    (await import('./refs')).forgetPolls();
  });

  it('registers the poll kind, which suggests recent polls for %% alone, then by question or short name', async () => {
    start();
    const poll = await pollKind();
    expect(poll.label).toBe('core.refs.kind.poll');
    const recent = await poll.search('', { limit: 8, signal: signal() });
    expect(recent.map((option) => option.title)).toEqual(['Lunch on Friday?', 'Offsite dates', 'Team name']);
    expect(recent[0]).toMatchObject({ kind: 'poll', id: 'P1', name: 'p1-slug', subtitle: '%%P1-slug' });
    expect(recent[2]?.subtitle).toContain('closed');
    expect((await poll.search('offsite', { limit: 8, signal: signal() })).map((option) => option.id)).toEqual(['P2']);
    expect((await poll.search('p3', { limit: 8, signal: signal() })).map((option) => option.id)).toEqual(['P3']);
    expect(await poll.name(recent[0] as RefOption)).toBe('p1-slug');
    expect(poll.href(item('P1', 'Lunch'))).toBe('/polls?id=P1');
    // A poll without a short name can't be written as a reference.
    polls.put([pollRecord('P9', 'No name', ['A', 'B'], { slug: '' })]);
    (await import('./refs')).forgetPolls();
    expect(await poll.search('no name', { limit: 8, signal: signal() })).toHaveLength(0);
  });

  it('asks to give access only for a private poll of yours, and adds the people to it', async () => {
    start();
    polls.put([
      pollRecord('P5', 'Dinner?', ['Yes', 'No'], { visibility: 'private', people: ['ben'] }),
      pollRecord('P6', "Ben's", ['Yes', 'No'], { visibility: 'private', organizer: 'ben', mine: false, canEdit: false, canShare: false, people: ['ana'] }),
    ]);
    const poll = await pollKind();
    const option = (id: string): RefOption => ({ kind: 'poll', id, title: id });
    expect(await poll.needsAccess?.(option('P5'), ['ben', 'cy'])).toEqual(['cy']);
    expect(await poll.needsAccess?.(option('P6'), ['cy'])).toEqual([]);
    // Public: everyone can open it already.
    expect(await poll.needsAccess?.(option('P1'), ['cy'])).toEqual([]);
    await poll.share?.(option('P5'), ['cy']);
    expect(updates('P5').at(-1)).toEqual({ people: ['ben', 'cy'] });
  });

  it('peeks at a poll: its results, and a vote right there', async () => {
    start();
    const { PollRefPeek } = await import('./ui/PollRefPeek');
    render(<PollRefPeek item={item('P2', 'Offsite dates')} onOpenLarge={() => undefined} />);
    const april = await screen.findByRole('button', { name: /^April/ });
    expect(screen.getByText('Pick any')).toBeTruthy();
    fireEvent.click(april);
    await waitFor(() => expect(updates('P2').some((patch) => Array.isArray(patch['myVotes']) && (patch['myVotes'] as string[]).includes('P2-o2'))).toBe(true), { timeout: 4000 });
    expect(april.getAttribute('aria-pressed')).toBe('true');
  });

  it("can't vote in a closed poll's peek, and says when a poll is gone", async () => {
    start();
    const { PollRefPeek } = await import('./ui/PollRefPeek');
    const view = render(<PollRefPeek item={item('P3', 'Team name')} onOpenLarge={() => undefined} />);
    const otters = await screen.findByRole('button', { name: /^Otters/ });
    expect(otters.hasAttribute('disabled')).toBe(true);
    view.unmount();
    render(<PollRefPeek item={item('NOPE', 'Gone')} onOpenLarge={() => undefined} />);
    expect(await screen.findByText(/deleted|no longer/i)).toBeTruthy();
  });

  it('shows references in the question as chips, and copies its own reference with %%', async () => {
    start();
    refs = setupFakeRefs({ items: [{ kind: 'list', name: 'trip', state: 'ok', canOpen: true, title: 'Trip', entity: { kind: 'lists.list', id: 'L9', url: '/lists?id=L9' } }] });
    polls.put([pollRecord('P1', 'Which day for $$trip?', ['Sat', 'Sun'])]);
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await renderScreen({ id: 'P1' });
    const heading = await screen.findByRole('heading', { level: 2 });
    expect(await within(heading).findByRole('button', { name: /Trip/ })).toBeTruthy();
    expect(heading.textContent).not.toContain('$$trip');
    fireEvent.click(screen.getByRole('button', { name: 'More for this poll' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy reference' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('%%p1-slug'));
  });

  it('adds a group to a private poll’s people, with exceptions', async () => {
    start();
    polls.put([pollRecord('P5', 'Dinner?', ['Yes', 'No'], { visibility: 'private', people: [] })]);
    await renderScreen({ id: 'P5' });
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const people = await screen.findByRole('combobox', { name: 'People' });
    fireEvent.input(people, { target: { value: 'fam' } });
    fireEvent.click(await screen.findByRole('option', { name: /Family/ }));
    expect(await screen.findByText('Add Family as:')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Everyone in Family, now and later' }));
    expect(await screen.findByRole('combobox', { name: 'Except' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save poll' }));
    await waitFor(() => expect(updates('P5').some((patch) => Array.isArray(patch['groups']))).toBe(true));
    expect(updates('P5').find((patch) => patch['groups'])).toMatchObject({ groups: ['chat:fam'], except: [] });
  });

  it('puts the people in a group one by one with “Just the people now”', async () => {
    start();
    polls.put([pollRecord('P5', 'Dinner?', ['Yes', 'No'], { visibility: 'private', people: [] })]);
    await renderScreen({ id: 'P5' });
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const people = await screen.findByRole('combobox', { name: 'People' });
    fireEvent.input(people, { target: { value: 'fam' } });
    fireEvent.click(await screen.findByRole('option', { name: /Family/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Just the 2 people now' }));
    await waitFor(() => expect(screen.queryByText('Add Family as:')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Save poll' }));
    await waitFor(() => expect(updates('P5').some((patch) => Array.isArray(patch['people']))).toBe(true));
    const saved = updates('P5').find((patch) => patch['people']);
    expect(saved?.['people']).toEqual(['ben', 'cy']);
    expect(saved).not.toHaveProperty('groups');
  });

  it('suggests references while typing the question', async () => {
    start();
    refs = setupFakeRefs({ kinds: [await pollKind()] });
    await renderScreen({ new: '1' });
    const question = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: /Question/ });
    question.focus();
    fireEvent.input(question, { target: { value: 'Like %%lun' } });
    question.setSelectionRange(10, 10);
    fireEvent.keyUp(question, { key: 'n' });
    expect(await screen.findByRole('option', { name: /Lunch on Friday/ })).toBeTruthy();
  });

  it('dots a poll someone mentioned you in, and reads the mention when it opens', async () => {
    feed = [{ id: 'n1', kind: 'mention', group: 'mention:polls.poll:P2', url: '/polls?id=P2', readAt: null }];
    start();
    await renderScreen({});
    const rail = await screen.findByRole('navigation', { name: 'Your polls' });
    const offsite = await within(rail).findByRole('link', { name: /Offsite dates/ });
    expect(await within(offsite).findByRole('img', { name: 'Someone mentioned you in this poll' })).toBeTruthy();
    expect(within(within(rail).getByRole('link', { name: /Lunch on Friday/ })).queryByRole('img', { name: 'Someone mentioned you in this poll' })).toBeNull();
    nav.to?.('/polls?id=P2');
    const heading = await screen.findByRole('heading', { level: 2, name: /Offsite dates/ });
    await waitFor(() => expect(reads).toEqual(['mention:polls.poll:P2']));
    expect(within(heading).getByRole('img', { name: 'Someone mentioned you in this poll' })).toBeTruthy();
    const { pollMentions } = await import('./data/mentions');
    expect(pollMentions.value.has('P2')).toBe(false);
  });
});
