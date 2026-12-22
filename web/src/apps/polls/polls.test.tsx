// The Polls screen against the engine and an in-memory Polls server: the
// rail and its filters, voting (one choice, several, taking it back), a
// closed poll, someone else's poll, a new poll and an edit that keeps option
// ids, and the old /polls#id links.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { toasts } from '@kit/toast';
import { FakePolls, nav, pollRecord, renderScreen, seedPolls, warmUp } from './fixtures';
import manifest from './manifest';
import source from './source';

vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));

let polls: FakePolls;

async function show(initial: Record<string, string>) {
  const server = new FakeJmap();
  polls = new FakePolls();
  seedPolls(polls);
  polls.serve(server);
  startTestEngine({ server, sources: [source] });
  await renderScreen(initial);
}

const option = (name: RegExp) => screen.findByRole('button', { name });
const votesSent = () => polls.sets.flatMap((call) => Object.values(call.update ?? {}).map((patch) => patch['myVotes']));

describe('polls screen', () => {
  beforeAll(warmUp);
  beforeEach(() => {
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
  });
  afterEach(() => {
    // Unmount first: the screen reads the engine as it renders.
    cleanup();
    stopEngine();
  });

  it('lists your polls and filters the ones waiting for your vote', async () => {
    expect(manifest.routes[0]?.path).toBe('/polls');
    const legacy = manifest.legacyUrls?.[0];
    const match = legacy?.match.exec('/polls#P2');
    expect(match && legacy?.to(match)).toBe('/polls?id=P2');
    await show({});
    expect(screen.getByRole('heading', { level: 1, name: 'Polls' })).toBeTruthy();
    const rail = await screen.findByRole('navigation', { name: 'Your polls' });
    expect(await within(rail).findByRole('link', { name: /Lunch on Friday/ })).toBeTruthy();
    expect(within(rail).getByRole('link', { name: /Team name/ }).textContent).toContain('Closed');
    fireEvent.click(within(rail).getByRole('button', { name: 'To vote (1)' }));
    await waitFor(() => expect(within(rail).queryByRole('link', { name: /Lunch on Friday/ })).toBeNull());
    expect(within(rail).getByRole('link', { name: /Offsite dates/ })).toBeTruthy();
    expect(screen.getByText('Pick a poll')).toBeTruthy();
  });

  it('moves a single vote at once and takes it back', async () => {
    await show({ id: 'P1' });
    expect(await screen.findByRole('heading', { level: 2, name: 'Lunch on Friday?' })).toBeTruthy();
    const dosa = await option(/^Dosa: 3 votes, 75%/);
    expect(dosa.getAttribute('aria-pressed')).toBe('true');
    const ballot = screen.getByRole('region', { name: 'Options' });
    expect(within(ballot).getByText(/4 people voted/)).toBeTruthy();

    fireEvent.click(await option(/^Pizza/));
    // Shown before the server answers.
    expect((await option(/^Pizza: 2 votes, 50%/)).getAttribute('aria-pressed')).toBe('true');
    expect((await option(/^Dosa: 2 votes, 50%/)).getAttribute('aria-pressed')).toBe('false');
    await waitFor(() => expect(votesSent()).toEqual([['P1-o2']]));

    fireEvent.click(screen.getByRole('button', { name: 'Take back my vote' }));
    await waitFor(() => expect(votesSent()).toEqual([['P1-o2'], []]));
    expect(await within(ballot).findByText(/3 people voted/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeTruthy();
  });

  it('sends several picks together, and someone else’s poll has no Edit', async () => {
    await show({ id: 'P2' });
    expect(await screen.findByText('Pick as many options as you like.')).toBeTruthy();
    expect(screen.getByText('Asked by ben')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    fireEvent.click(await option(/^March/));
    fireEvent.click(await option(/^May/));
    expect((await option(/^May: 1 vote, 100%/)).getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => expect(votesSent()).toEqual([['P2-o1', 'P2-o3']]));
  });

  it('shows a closed poll without voting', async () => {
    await show({ id: 'P3' });
    const otters = await option(/^Otters/);
    expect((otters as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/Pick one option/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Take back my vote' })).toBeNull();
  });

  it('creates a poll from a pasted list, then opens it', async () => {
    await show({ new: '1' });
    const dialog = await screen.findByRole('dialog', { name: 'New poll' });
    fireEvent.input(within(dialog).getByLabelText(/^Question/), { target: { value: 'Movie night?' } });
    const first = within(dialog).getByRole('textbox', { name: 'Option 1' });
    const pasted = new Event('paste', { bubbles: true, cancelable: true });
    Object.assign(pasted, { clipboardData: { getData: () => '- Dune\n- Heat\n- Up' } });
    fireEvent(first, pasted);
    expect(within(dialog).getByRole('textbox', { name: 'Option 3' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create poll' }));
    await waitFor(() => expect(nav.urls.at(-1)).toMatch(/^\/polls\?id=P10\d$/));
    const created = Object.values(polls.sets[0]?.create ?? {})[0];
    expect(created?.['question']).toBe('Movie night?');
    expect((created?.['options'] as { label: string }[]).map((entry) => entry.label)).toEqual(['Dune', 'Heat', 'Up']);
  });

  it('edits options keeping the ids of the ones it keeps', async () => {
    await show({ id: 'P1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit poll' });
    expect(within(dialog).getByText(/4 people have voted/)).toBeTruthy();
    fireEvent.input(within(dialog).getByRole('textbox', { name: 'Option 1' }), { target: { value: 'Masala dosa' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove option 3' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save poll' }));
    await waitFor(() => expect(polls.sets).toHaveLength(1));
    expect(polls.sets[0]?.update?.['P1']).toEqual({
      options: [
        { id: 'P1-o1', label: 'Masala dosa' },
        { id: 'P1-o2', label: 'Pizza' },
      ],
    });
  });

  it('shows the chats it is shared in, and edits only the people invited one by one', async () => {
    const server = new FakeJmap();
    polls = new FakePolls();
    seedPolls(polls);
    polls.put([
      pollRecord('P4', 'Picnic?', ['Saturday', 'Sunday'], {
        visibility: 'private',
        people: ['asha', 'ben', 'lsvk'],
        chats: [
          { conversationId: 'c1', title: 'Family', kind: 'group', members: 5, follow: false, people: ['asha', 'ben'], canChange: true, mine: true },
          { conversationId: 'c2', title: '', kind: 'group', members: 0, follow: true, people: [], canChange: false, mine: false },
        ],
      }),
    ]);
    polls.serve(server);
    startTestEngine({ server, sources: [source] });
    await renderScreen({ id: 'P4' });
    expect(await screen.findByText('Family group chat')).toBeTruthy();
    expect(screen.getByText("A chat you're not in")).toBeTruthy();
    expect(screen.getByText('Shared with lsvk')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    let dialog = await screen.findByRole('dialog', { name: 'Edit poll' });
    expect(within(dialog).getByText('People invited one by one')).toBeTruthy();
    expect(within(dialog).getByText("People in Family group chat, A chat you're not in can open it too.")).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Remove lsvk' })).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Remove asha' })).toBeNull();
    // Another change leaves the people alone.
    fireEvent.input(within(dialog).getByLabelText(/^Question/), { target: { value: 'Picnic this weekend?' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save poll' }));
    await waitFor(() => expect(polls.sets).toHaveLength(1));
    expect(polls.sets[0]?.update?.['P4']).toEqual({ question: 'Picnic this weekend?' });

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit poll' })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    dialog = await screen.findByRole('dialog', { name: 'Edit poll' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove lsvk' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save poll' }));
    await waitFor(() => expect(polls.sets).toHaveLength(2));
    // Only the people invited one by one go out: the server keeps the chats' people.
    expect(polls.sets[1]?.update?.['P4']).toEqual({ people: [] });
  });
});
