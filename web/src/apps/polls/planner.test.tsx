// Polls with the Planner on (flag 'planner'; docs/planner-api.md §9) against
// the engine and the in-memory Polls server: ranked voting (buttons, keys),
// an open ranked poll's count so far, a decided ranked poll's rounds, "Make a
// task", a time poll's slots with who is free, quorum and named voters,
// "Remind" and its hour, "Create event" (at the winner, or at a slot the
// organizer picks after a tie or no votes), the new kinds in the form, the
// chat card's vote dialog, and the form as before with the Planner off.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionContext } from '@contracts/actions';
import { registerActions } from '@actions';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { toasts, Toaster } from '@kit/toast';
import { FakePolls, meFlags, nav, pollRecord, renderScreen, seedPolls, warmUp } from './fixtures';
import source from './source';

vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));

const PAST = '2026-12-01T00:00:00Z';

const ranked = pollRecord('P4', 'Best venue?', [], {
  kind: 'ranked',
  organizer: 'ben',
  mine: false,
  canEdit: false,
  options: [
    { id: 'P4-o1', label: 'Hall', others: 2 },
    { id: 'P4-o2', label: 'Garden', others: 1 },
    { id: 'P4-o3', label: 'Roof', others: 0 },
  ],
  othersVoted: 3,
  liveResult: {
    winner: 'P4-o1',
    rounds: [
      { counts: { 'P4-o1': 2, 'P4-o2': 1, 'P4-o3': 0 }, out: 'P4-o3' },
      { counts: { 'P4-o1': 2, 'P4-o2': 1 }, out: null },
    ],
  },
});
const rankedNoVotes = pollRecord('P10', 'Best snack?', ['Chips', 'Fruit'], { kind: 'ranked', liveResult: { winner: null, rounds: [] } });

const decided = pollRecord('P5', 'Where to meet?', [], {
  kind: 'ranked',
  closesAt: PAST,
  decided: true,
  options: [
    { id: 'P5-o1', label: 'Hall', others: 2 },
    { id: 'P5-o2', label: 'Garden', others: 2 },
    { id: 'P5-o3', label: 'Roof', others: 1 },
  ],
  othersVoted: 5,
  result: {
    winner: 'P5-o2',
    rounds: [
      { counts: { 'P5-o1': 2, 'P5-o2': 2, 'P5-o3': 1 }, out: 'P5-o3' },
      { counts: { 'P5-o1': 2, 'P5-o2': 3 }, out: null },
    ],
    decidedAt: PAST,
  },
});

const slots = [
  { id: 'P6-o1', label: '', others: 1, startsAt: '2027-01-05T10:00:00Z', endsAt: '2027-01-05T11:00:00Z' },
  { id: 'P6-o2', label: 'Room 2', others: 0, startsAt: '2027-01-06T10:00:00Z', endsAt: '2027-01-06T11:00:00Z' },
];
const timePoll = pollRecord('P6', 'Planning call', [], { kind: 'time', visibility: 'private', people: ['ben', 'cleo'], options: slots, othersVoted: 1 });
const timeDecided = pollRecord('P9', 'Planning call', [], {
  kind: 'time',
  options: slots.map((slot) => ({ ...slot, id: slot.id.replace('P6', 'P9') })),
  closesAt: PAST,
  decided: true,
  othersVoted: 2,
  result: { winner: 'P9-o2', rounds: [{ counts: { 'P9-o1': 1, 'P9-o2': 2 }, out: null }], decidedAt: PAST },
});
const noVotes = pollRecord('P11', 'Retro call', [], {
  kind: 'time',
  options: slots.map((slot) => ({ ...slot, id: slot.id.replace('P6', 'P11'), others: 0 })),
  closesAt: PAST,
  decided: true,
  result: { winner: null, rounds: [], decidedAt: PAST },
});
const tie = pollRecord('P12', 'Review call', [], {
  kind: 'time',
  options: slots.map((slot) => ({ ...slot, id: slot.id.replace('P6', 'P12'), others: 1 })),
  closesAt: PAST,
  decided: true,
  othersVoted: 2,
  result: { winner: 'P12-o1', rounds: [{ counts: { 'P12-o1': 1, 'P12-o2': 1 }, out: null }], decidedAt: PAST },
});
const notMine = pollRecord('P13', 'Their call', [], { ...noVotes, id: 'P13', organizer: 'ben', mine: false, canEdit: false, options: noVotes['options'] });
const quorum = pollRecord('P7', 'Pizza or dosa?', [], {
  quorum: 5,
  showVoters: true,
  organizer: 'ben',
  mine: false,
  canEdit: false,
  othersVoted: 2,
  options: [
    { id: 'P7-o1', label: 'Pizza', others: 2, voters: ['ben', 'cleo'] },
    { id: 'P7-o2', label: 'Dosa', others: 0, voters: [] },
  ],
});

let polls: FakePolls;
let server: FakeJmap;

async function show(initial: Record<string, string>) {
  server = new FakeJmap();
  polls = new FakePolls();
  seedPolls(polls);
  polls.put([ranked, rankedNoVotes, decided, timePoll, timeDecided, noVotes, tie, notMine, quorum]);
  polls.serve(server);
  startTestEngine({ server, sources: [source] });
  await renderScreen(initial);
}

const lastUpdate = (id: string) => polls.sets.flatMap((call) => (call.update?.[id] ? [call.update[id]] : [])).at(-1);
const messages = () => toasts.value.map((item) => item.message);

beforeAll(warmUp);
beforeEach(() => {
  meFlags['planner'] = true;
  nav.to = null;
  nav.urls = [];
  toasts.value = [];
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  stopEngine();
  delete meFlags['planner'];
});

describe('ranked polls', () => {
  it('orders the options with the buttons and the arrow keys, then votes the order', async () => {
    await show({ id: 'P4' });
    const roofHandle = await screen.findByRole('button', { name: /^Roof, place 3 of 3/ });
    expect(screen.getByText('2 first choices')).toBeTruthy();
    expect(screen.getByText('No first choices')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Move Roof up' }));
    expect(await screen.findByText('Roof is now in place 2.')).toBeTruthy();
    // The handle moves it with the arrow keys.
    fireEvent.keyDown(screen.getByRole('button', { name: /^Roof, place 2 of 3/ }), { key: 'ArrowUp' });
    expect(await screen.findByRole('button', { name: /^Roof, place 1 of 3/ })).toBeTruthy();
    expect(roofHandle.isConnected).toBe(true);
    expect(screen.getByRole('button', { name: 'Move Roof up' }).hasAttribute('disabled')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Vote' }));
    await waitFor(() => expect(lastUpdate('P4')).toEqual({ ranking: ['P4-o3', 'P4-o1', 'P4-o2'] }));
    const update = await screen.findByRole('button', { name: 'Update my vote' });
    await waitFor(() => expect(update.hasAttribute('disabled')).toBe(true));
    // Your first choice counts now.
    expect(screen.getAllByText('1 first choice').length).toBeGreaterThan(0);
  });

  it('shows the count so far while it is open, with its rounds', async () => {
    await show({ id: 'P4' });
    const live = await screen.findByRole('region', { name: 'Count so far' });
    const summary = within(live).getByText('If it closed now: Hall · 2 rounds');
    expect(summary.tagName).toBe('SUMMARY');
    const rounds = summary.closest('details');
    expect(rounds?.open).toBe(false);
    fireEvent.click(summary);
    expect(within(live).getByText('Round 1')).toBeTruthy();
    expect(within(live).getByText('Hall 2 · Garden 1 · Roof 0')).toBeTruthy();
    expect(within(live).getByText('Roof out')).toBeTruthy();
    expect(within(live).getByText('Hall 2 · Garden 1')).toBeTruthy();
    expect(within(live).getByText(/It changes as people vote/)).toBeTruthy();
    // Not decided: no result and no "Decided" chip.
    expect(screen.queryByRole('region', { name: 'Result' })).toBeNull();
  });

  it('shows no count before the first vote, and none once decided', async () => {
    await show({ id: 'P10' });
    expect(await screen.findByRole('button', { name: 'Vote' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Count so far' })).toBeNull();
    cleanup();
    stopEngine();
    await show({ id: 'P5' });
    expect(await screen.findByRole('region', { name: 'Result' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Count so far' })).toBeNull();
  });

  it('shows no count with the Planner off', async () => {
    delete meFlags['planner'];
    await show({ id: 'P4' });
    expect(await screen.findByRole('heading', { name: /Best venue\?/ })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Count so far' })).toBeNull();
  });

  it('shows a decided poll with its rounds, and makes a task from it', async () => {
    const added = vi.fn((_ctx: ActionContext) => Promise.resolve());
    const undo = registerActions([{ id: 'planner.add-task', label: 'planner.add', group: 'planner', when: () => false, run: added }]);
    try {
      await show({ id: 'P5' });
      const outcome = await screen.findByRole('region', { name: 'Result' });
      expect(within(outcome).getByText('Decided: Garden')).toBeTruthy();
      expect(screen.getAllByText('Decided').length).toBeGreaterThan(0);
      expect(within(outcome).getByText('How it was counted (2 rounds)')).toBeTruthy();
      expect(within(outcome).getByText('Round 1')).toBeTruthy();
      expect(within(outcome).getByText('Roof out')).toBeTruthy();
      expect(within(outcome).getByText('Garden 3 · Hall 2')).toBeTruthy();
      // Closed: no voting.
      expect(screen.queryByRole('button', { name: 'Vote' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Remind' })).toBeNull();

      fireEvent.click(within(outcome).getByRole('button', { name: 'Make a task' }));
      await waitFor(() => expect(added).toHaveBeenCalledTimes(1));
      expect(added.mock.calls[0]?.[0].selection).toEqual([{ kind: 'lists.item', id: '', title: 'Where to meet?: Garden' }]);
    } finally {
      undo();
    }
  });
});

describe('time polls', () => {
  it('shows who is free at each slot and ticks every slot that suits', async () => {
    const asked: URL[] = [];
    server = new FakeJmap();
    server.route('GET', '/api/calendar/freebusy', ({ url }) => {
      asked.push(url);
      return {
        from: url.searchParams.get('from'),
        to: url.searchParams.get('to'),
        people: {
          ana: { status: 'ok', busy: [] },
          ben: { status: 'ok', busy: [{ start: '2027-01-05T10:30:00Z', end: '2027-01-05T12:00:00Z' }] },
          cleo: { status: 'unavailable', busy: [] },
        },
      };
    });
    polls = new FakePolls();
    polls.put([timePoll]);
    polls.serve(server);
    startTestEngine({ server, sources: [source] });
    const { container } = await renderScreen({ id: 'P6' });
    expect(await screen.findByText('Free: ana. Busy: ben. Not known: cleo.')).toBeTruthy();
    expect(screen.getByText('Free: ana, ben. Not known: cleo.')).toBeTruthy();
    expect(screen.getByText('Tick every time that suits you.')).toBeTruthy();
    expect(asked[0]?.searchParams.get('people')?.split(',').sort()).toEqual(['ana', 'ben', 'cleo']);
    expect(asked[0]?.searchParams.get('from')).toBe('2027-01-05T10:00:00Z');
    // The slot's time leads its name; a slot's note follows it.
    const options = [...container.querySelectorAll<HTMLButtonElement>('.polls-option')];
    expect(options).toHaveLength(2);
    expect(options[1]?.getAttribute('aria-label')).toMatch(/ · Room 2: 0 votes/);
    fireEvent.click(options[0]!);
    fireEvent.click(options[1]!);
    await waitFor(() => expect(lastUpdate('P6')).toEqual({ myVotes: ['P6-o1', 'P6-o2'] }));
  });

  it('creates an event at the winning slot', async () => {
    await show({ id: 'P9' });
    const event = vi.fn((_request: { body: unknown }) => ({ eventId: 'ev1' }));
    server.route('POST', '/api/next/polls/P9/event', event);
    const outcome = await screen.findByRole('region', { name: 'Result' });
    expect(within(outcome).getByText(/^Decided: .* · Room 2$/)).toBeTruthy();
    fireEvent.click(within(outcome).getByRole('button', { name: 'Create event' }));
    const ask = await screen.findByRole('dialog', { name: 'Create an event at this time' });
    expect(within(ask).getByRole<HTMLInputElement>('textbox', { name: 'Event title' }).value).toBe('Planning call');
    fireEvent.click(within(ask).getByRole('button', { name: 'Create event' }));
    await waitFor(() => expect(event).toHaveBeenCalledTimes(1));
    expect(event.mock.calls[0]?.[0].body).toEqual({ optionId: 'P9-o2', title: 'Planning call' });
    await waitFor(() => expect(messages()).toContain('Event created. The people who picked this time are invited.'));
  });
});

describe('an event when nobody won', () => {
  const reply = (body: Record<string, unknown>) => vi.fn((_request: { body: unknown }) => body);

  it('lets the organizer pick a time when nobody voted, and invites everyone the poll was for', async () => {
    await show({ id: 'P11' });
    const event = reply({ eventId: 'ev2', optionId: 'P11-o2', again: false });
    server.route('POST', '/api/next/polls/P11/event', event);
    const outcome = await screen.findByRole('region', { name: 'Result' });
    expect(within(outcome).getByText('Closed with no votes.')).toBeTruthy();
    const pick = within(outcome).getByRole('group', { name: 'Nobody voted. Pick the time for the event' });
    expect(within(pick).getAllByRole('radio')).toHaveLength(2);
    expect(within(pick).getAllByText('0 votes')).toHaveLength(2);
    // Nothing picked yet: it says so, and asks the server nothing.
    fireEvent.click(within(outcome).getByRole('button', { name: 'Create event' }));
    expect((await within(outcome).findByRole('alert')).textContent).toBe('Pick a time first.');
    await waitFor(() => expect(within(outcome).getByRole('button', { name: 'Create event' }).getAttribute('data-phase')).toBe('failed'));
    expect(event).not.toHaveBeenCalled();

    fireEvent.click(within(pick).getByRole('radio', { name: /Room 2/ }));
    expect(within(outcome).queryByRole('alert')).toBeNull();
    fireEvent.click(within(outcome).getByRole('button', { name: 'Create event' }));
    const ask = await screen.findByRole('dialog', { name: 'Create an event at this time' });
    expect(within(ask).getByText(/Nobody picked this time, so everyone the poll was for gets an invitation/)).toBeTruthy();
    fireEvent.click(within(ask).getByRole('button', { name: 'Create event' }));
    await waitFor(() => expect(event).toHaveBeenCalledTimes(1));
    expect(event.mock.calls[0]?.[0].body).toEqual({ optionId: 'P11-o2', title: 'Retro call' });
    await waitFor(() => expect(messages()).toContain('Event created. Everyone the poll was for is invited.'));
    await waitFor(() => expect(within(outcome).getByRole('button', { name: 'Create event' }).getAttribute('data-phase')).toBe('done'));
  });

  it('after a tie, says when the poll already has its event', async () => {
    await show({ id: 'P12' });
    const event = reply({ eventId: 'ev1', optionId: 'P12-o2', again: true });
    server.route('POST', '/api/next/polls/P12/event', event);
    const outcome = await screen.findByRole('region', { name: 'Result' });
    const pick = within(outcome).getByRole('group', { name: "It's a tie. Pick the time for the event" });
    expect(within(pick).getAllByText('1 vote')).toHaveLength(2);
    fireEvent.click(within(pick).getAllByRole('radio')[0]!);
    fireEvent.click(within(outcome).getByRole('button', { name: 'Create event' }));
    const ask = await screen.findByRole('dialog', { name: 'Create an event at this time' });
    expect(within(ask).getByText('It goes in your calendar, and the people who picked this time get an invitation.')).toBeTruthy();
    fireEvent.click(within(ask).getByRole('button', { name: 'Create event' }));
    await waitFor(() => expect(event).toHaveBeenCalledTimes(1));
    expect(event.mock.calls[0]?.[0].body).toEqual({ optionId: 'P12-o1', title: 'Review call' });
    await waitFor(() => expect(messages().some((text) => /^This poll already has an event: .* · Room 2\.$/.test(text))).toBe(true));
  });

  it('says what went wrong', async () => {
    await show({ id: 'P11' });
    server.route('POST', '/api/next/polls/P11/event', () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- the fake server answers with an error this way
      throw new Response(JSON.stringify({ error: 'malformed', detail: 'optionId' }), { status: 422, headers: { 'Content-Type': 'application/json' } });
    });
    const outcome = await screen.findByRole('region', { name: 'Result' });
    fireEvent.click(within(outcome).getAllByRole('radio')[0]!);
    fireEvent.click(within(outcome).getByRole('button', { name: 'Create event' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Create an event at this time' })).getByRole('button', { name: 'Create event' }));
    await waitFor(() => expect(messages()).toContain("That time isn't on the poll any more."));
    await waitFor(() => expect(within(outcome).getByRole('button', { name: 'Create event' }).getAttribute('data-phase')).toBe('failed'));
  });

  it("shows no picker on someone else's poll", async () => {
    await show({ id: 'P13' });
    const outcome = await screen.findByRole('region', { name: 'Result' });
    expect(within(outcome).queryByRole('radio')).toBeNull();
    expect(within(outcome).queryByRole('button', { name: 'Create event' })).toBeNull();
  });
});

describe('quorum, named votes and reminders', () => {
  it('says how many more votes close it and who picked what', async () => {
    await show({ id: 'P7' });
    expect(await screen.findByText('Closes at 5 votes')).toBeTruthy();
    expect(screen.getByText(/3 more votes close it/)).toBeTruthy();
    expect(screen.getByText(/Everyone who can open it sees who voted/)).toBeTruthy();
    expect(screen.getByText('Shows who voted')).toBeTruthy();
    expect(screen.getByText('Picked by ben, cleo')).toBeTruthy();
    // Not yours: no Remind.
    expect(screen.queryByRole('button', { name: 'Remind' })).toBeNull();
  });

  it('reminds once, then waits the hour, even after a reload', async () => {
    await show({ id: 'P1' });
    const remind = vi.fn(() => ({ sent: 2, nextAt: new Date(Date.now() + 3_600_000).toISOString() }));
    server.route('POST', '/api/next/polls/P1/remind', remind);
    fireEvent.click(await screen.findByRole('button', { name: 'Remind' }));
    await waitFor(() => expect(messages()).toContain('Reminded 2 people.'));
    const waiting = await screen.findByRole('button', { name: /^Reminded · again at/ });
    expect(waiting.hasAttribute('disabled')).toBe(true);
    expect(remind).toHaveBeenCalledTimes(1);

    cleanup();
    stopEngine();
    await show({ id: 'P1' });
    expect((await screen.findByRole('button', { name: /^Reminded · again at/ })).hasAttribute('disabled')).toBe(true);
  });

  it('says when the server finds it too soon', async () => {
    await show({ id: 'P1' });
    server.route('POST', '/api/next/polls/P1/remind', () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- the fake server answers with an error this way
      throw new Response(JSON.stringify({ error: 'too_soon', retryAfter: 1800 }), { status: 429, headers: { 'Content-Type': 'application/json' } });
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Remind' }));
    await waitFor(() => expect(messages()).toContain('You reminded people less than an hour ago.'));
    expect((await screen.findByRole('button', { name: /^Reminded · again at/ })).hasAttribute('disabled')).toBe(true);
  });
});

describe('the form', () => {
  it('makes a time poll with a quorum and named votes', async () => {
    await show({ new: '1' });
    const dialog = await screen.findByRole('dialog', { name: 'New poll' });
    fireEvent.input(within(dialog).getByLabelText(/^Question/), { target: { value: 'Planning call?' } });
    fireEvent.click(within(dialog).getByRole('radio', { name: /^Find a time/ }));
    expect(await within(dialog).findByRole('group', { name: 'Times' })).toBeTruthy();
    expect(within(dialog).queryByRole('textbox', { name: 'Option 1' })).toBeNull();
    fireEvent.input(within(dialog).getByRole('textbox', { name: 'Note for time 2' }), { target: { value: 'Room 2' } });
    fireEvent.click(within(dialog).getByRole('switch', { name: /^Close when enough people have voted/ }));
    fireEvent.input(await within(dialog).findByRole('spinbutton', { name: 'Votes needed' }), { target: { value: '4' } });
    fireEvent.click(within(dialog).getByRole('switch', { name: /^Show who voted/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create poll' }));
    await waitFor(() => expect(polls.sets).toHaveLength(1));
    const created = Object.values(polls.sets[0]?.create ?? {})[0] as Record<string, unknown>;
    expect(created).toMatchObject({ question: 'Planning call?', kind: 'time', multi: false, quorum: 4, showVoters: true });
    const options = created['options'] as { label: string; startsAt: string; endsAt: string }[];
    expect(options.map((option) => option.label)).toEqual(['', 'Room 2']);
    // A day apart, an hour long.
    const [first, second] = options;
    expect(Date.parse(second!.startsAt) - Date.parse(first!.startsAt)).toBe(86_400_000);
    expect(Date.parse(first!.endsAt) - Date.parse(first!.startsAt)).toBe(3_600_000);
  });

  it('makes a ranked poll, and says a bad quorum', async () => {
    await show({ new: '1' });
    const dialog = await screen.findByRole('dialog', { name: 'New poll' });
    fireEvent.input(within(dialog).getByLabelText(/^Question/), { target: { value: 'Venue?' } });
    fireEvent.click(within(dialog).getByRole('radio', { name: /^Rank them/ }));
    fireEvent.input(within(dialog).getByRole('textbox', { name: 'Option 1' }), { target: { value: 'Hall' } });
    fireEvent.input(within(dialog).getByRole('textbox', { name: 'Option 2' }), { target: { value: 'Roof' } });
    fireEvent.click(within(dialog).getByRole('switch', { name: /^Close when enough people have voted/ }));
    fireEvent.input(await within(dialog).findByRole('spinbutton', { name: 'Votes needed' }), { target: { value: '0' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create poll' }));
    expect(await within(dialog).findByText('Pick a number of votes from 1 to 10000.')).toBeTruthy();
    fireEvent.input(within(dialog).getByRole('spinbutton', { name: 'Votes needed' }), { target: { value: '3' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create poll' }));
    await waitFor(() => expect(polls.sets).toHaveLength(1));
    expect(Object.values(polls.sets[0]?.create ?? {})[0]).toMatchObject({ kind: 'ranked', multi: false, quorum: 3, showVoters: false });
  });

  it('keeps the form as before with the Planner off', async () => {
    delete meFlags['planner'];
    await show({ new: '1' });
    const dialog = await screen.findByRole('dialog', { name: 'New poll' });
    expect(within(dialog).queryByRole('radiogroup', { name: 'Kind of poll' })).toBeNull();
    expect(within(dialog).getByRole('switch', { name: /^Let people pick more than one/ })).toBeTruthy();
    expect(within(dialog).queryByRole('switch', { name: /^Show who voted/ })).toBeNull();
  });
});

describe('voting from a chat card', () => {
  it('opens the ballot in a dialog (polls.vote)', async () => {
    server = new FakeJmap();
    polls = new FakePolls();
    seedPolls(polls);
    polls.serve(server);
    startTestEngine({ server, sources: [source] });
    render(
      <>
        <DialogHost />
        <Toaster />
      </>,
    );
    const { default: actions } = await import('./actions');
    const action = actions.find((entry) => entry.id === 'polls.vote');
    expect(action?.when?.({ selection: [], section: 'chat', route: '/chat' })).toBe(false);
    void action?.run({ selection: [{ kind: 'polls.poll', id: 'P2' }], section: 'chat', route: '/chat' });
    const dialog = await screen.findByRole('dialog', { name: 'Vote' });
    fireEvent.click(await within(dialog).findByRole('button', { name: /^March/ }));
    await waitFor(() => expect(lastUpdate('P2')).toEqual({ myVotes: ['P2-o1'] }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Vote' })).toBeNull());
  });
});
