// Events as references, against the engine and a fake JMAP server, with the
// references server faked (setupFakeRefs): the suggestions (upcoming when
// nothing is typed), "this one or the whole series", the short names, the
// copy others may see, "Go to Calendar", the peek for the owner (with Yes /
// Maybe / No) and through a shared copy, the editor's description (its place,
// people and the answers kept for after the save), and keeping shared copies
// current after a change.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefOption, ResolvedRef } from '@contracts/refs';
import type { ChangeHandle } from '@engine';
import { getEngine, stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { setupFakeRefs } from '@kit/ref/testing';
import type { FakeRefs } from '@kit/ref/testing';
import { Toaster, toasts } from '@kit/toast';
import { configureRefs } from '@lib/refs/config';
import type { FullKindDef } from '@lib/refs/registry';
import { formatLocale } from '@lib/time';
import { guestDraft, newDraft } from './draft';
import type { Draft } from './draft';
import { callsOf, renderScreen, seedCalendar, warmUp } from './fixtures';
import { occurrenceDay } from './model/refs';
import type { EventSnapshot } from './model/refs';
import type { CalendarEvent } from './model/types';
import type * as EditorModule from './refs/editor';
import type { DescriptionRefs } from './refs/editor';

vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));

/** Wed 16 Dec 2026, 08:00 UTC: Design review is at 10:00, Budget sync tomorrow, Standup next on Mon 21 Dec. */
const NOW = Date.UTC(2026, 11, 16, 8);
const ORIGIN = globalThis.location.origin;

async function setSetting(key: string, value: unknown): Promise<void> {
  await (await import('@shell')).setSetting(key, value);
}

async function eventDef(): Promise<FullKindDef> {
  const { default: defs } = await import('./refs');
  return defs[0] as FullKindDef;
}

let refs: FakeRefs | null = null;

async function start(prepare?: (server: FakeJmap) => void): Promise<{ server: FakeJmap; def: FullKindDef }> {
  const server = new FakeJmap();
  seedCalendar(server);
  prepare?.(server);
  startTestEngine({ server });
  const def = await eventDef();
  refs = setupFakeRefs({ kinds: [def] });
  return { server, def };
}

const signal = () => new AbortController().signal;
const option = (id: string, title: string): RefOption => ({ kind: 'event', id, accountId: 'a1', title, personal: true });
const namesAsked = () => (refs?.calls ?? []).filter((call) => call.url === '/api/refs/names').map((call) => call.body);

beforeAll(warmUp, 30_000);

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  toasts.value = [];
  await setSetting('calendar.zone', 'UTC');
  const { resetRefSync } = await import('./refs/sync');
  resetRefSync();
});

afterEach(async () => {
  // Unmount first: the screen reads the engine and the settings while it's shown.
  cleanup();
  refs?.cleanup();
  refs = null;
  vi.useRealTimers();
  stopEngine();
  await setSetting('calendar.zone', undefined);
  vi.restoreAllMocks();
});

describe('suggestions', () => {
  it("offer the next two weeks' events, soonest first, when nothing is typed (not Aird's own copies)", async () => {
    const { def, server } = await start((fake) =>
      fake.put('CalendarEvent', [
        { id: 'past', '@type': 'Event', uid: 'p@test', calendarIds: { cal1: true }, title: 'Last week', start: '2026-12-09T10:00:00', timeZone: 'UTC', duration: 'PT1H' },
        { id: 'far', '@type': 'Event', uid: 'f@test', calendarIds: { cal1: true }, title: 'In March', start: '2027-03-01T10:00:00', timeZone: 'UTC', duration: 'PT1H' },
      ]),
    );
    const found = await def.search('', { limit: 10, signal: signal() });
    expect(found.map((item) => item.id)).toEqual(['e1', 'e3', 'e2']);
    expect(found[0]).toMatchObject({ kind: 'event', accountId: 'a1', title: 'Design review', icon: 'calendar', personal: true });
    expect(found[2]).toMatchObject({ title: 'Standup', icon: 'repeat' });
    expect(found[2]?.subtitle).toContain('21');
    // The range went to the server (Stalwart filters by it; the list is checked here too).
    const filters = callsOf(server, 'CalendarEvent/query').map(([, args]) => args.filter);
    expect(filters).toContainEqual({ after: '2026-12-16T08:00:00Z', before: '2026-12-30T08:00:00Z' });
  });

  it('still come from a server that can’t filter by time', async () => {
    const { def } = await start();
    const real = getEngine().jmap.bind(getEngine());
    vi.spyOn(getEngine(), 'jmap').mockImplementation(async (calls) => {
      const [, args] = calls[0] ?? ['', {}];
      if ((args.filter as { after?: string } | undefined)?.after) throw new Error('unsupportedFilter');
      return real(calls);
    });
    expect((await def.search('', { limit: 10, signal: signal() })).map((item) => item.id)).toEqual(['e1', 'e3', 'e2']);
  });

  it('match typed text through the server, nearest to now first, and stop when told to', async () => {
    const { def, server } = await start();
    const real = getEngine().jmap.bind(getEngine());
    vi.spyOn(getEngine(), 'jmap').mockImplementation(async (calls) => {
      const [method, args] = calls[0] ?? ['', {}];
      const text = (args.filter as { text?: string } | undefined)?.text;
      if (method === 'CalendarEvent/query' && text) {
        const ids = server.all('CalendarEvent').filter((event) => String(event.title).toLowerCase().includes(text)).map((event) => event.id);
        return [{ ids }];
      }
      return real(calls);
    });
    // 'u': Budget sync and Standup (and Send the invoice, a list item's copy: not offered).
    expect((await def.search('u', { limit: 10, signal: signal() })).map((item) => item.title)).toEqual(['Budget sync', 'Standup']);
    const stop = new AbortController();
    stop.abort();
    expect(await def.search('stand', { limit: 10, signal: stop.signal })).toEqual([]);
  });
});

describe('short names', () => {
  it('are the registry’s for an event that happens once', async () => {
    const { def } = await start();
    expect(await def.name(option('e1', 'Design review'))).toBe('e1-ab12');
    expect(namesAsked()).toEqual([{ kind: 'event', id: 'e1', title: 'Design review', accountId: 'a1' }]);
  });

  it('ask about a repeat: this one (its next time), the whole series, or no reference', async () => {
    const { def } = await start();
    render(<DialogHost />);
    const day = occurrenceDay(Date.UTC(2026, 11, 21, 9), 'UTC', formatLocale());

    const one = def.name(option('e2', 'Standup'));
    const ask = await screen.findByRole('dialog', { name: 'Which one?' });
    fireEvent.click(within(ask).getByRole('button', { name: new RegExp(`^This one \\(${day}\\)`) }));
    expect(await one).toBe('e2/2026-12-21T09:00:00-ab12');
    expect(namesAsked().at(-1)).toEqual({ kind: 'event', id: 'e2/2026-12-21T09:00:00', title: `Standup (${day})`, accountId: 'a1' });
    // Its copy is that time, not the series' first.
    expect(await def.snapshot!(option('e2', 'Standup'))).toMatchObject({ title: 'Standup', start: '2026-12-21T09:00:00.000Z', end: '2026-12-21T09:15:00.000Z', timeZone: 'UTC' });

    const all = def.name(option('e2', 'Standup'));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Which one?' })).getByRole('button', { name: /^The whole series/ }));
    expect(await all).toBe('e2-ab12');
    expect(await def.snapshot!(option('e2', 'Standup'))).toMatchObject({ start: '2026-12-14T09:00:00.000Z' });

    const asked = namesAsked().length;
    const none = def.name(option('e2', 'Standup'));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Which one?' })).getByRole('button', { name: 'Cancel' }));
    await expect(none).rejects.toMatchObject({ name: 'AbortError' });
    expect(namesAsked()).toHaveLength(asked);
  });
});

describe('copies and links', () => {
  it('copy the guests and their answers, and all-day events as days', async () => {
    const { def } = await start();
    expect(await def.name(option('e3', 'Budget sync'))).toBe('e3-ab12');
    const copy = (await def.snapshot!(option('e3', 'Budget sync'))) as EventSnapshot;
    expect(copy).toMatchObject({ title: 'Budget sync', start: '2026-12-17T14:00:00.000Z', end: '2026-12-17T14:30:00.000Z', timeZone: 'UTC', location: '' });
    expect(copy.attendees).toEqual(
      expect.arrayContaining([
        { name: 'Ben', email: 'ben@example.com', status: 'accepted' },
        { name: 'Ana', email: 'ana@example.com', status: 'needs-action' },
      ]),
    );
    expect(await def.snapshot!(option('e4', 'Send the invoice'))).toMatchObject({ start: '2026-12-18', end: '2026-12-19', timeZone: '' });
    await expect(def.snapshot!(option('gone', 'Gone'))).rejects.toThrow();
  });

  it('go to the event in your calendar, or to its day for someone else’s', async () => {
    const def = await eventDef();
    const own: ResolvedRef = { kind: 'event', name: 'x', state: 'ok', canOpen: true, title: 'X', entity: { kind: 'calendar.event', id: 'e2/2026-12-21T09:00:00', accountId: 'a1', url: '/calendar?account=a1&event=e2%2F2026-12-21T09%3A00%3A00' } };
    expect(def.href(own)).toBe('/calendar?account=a1&event=e2%2F2026-12-21T09%3A00%3A00');
    const theirs: ResolvedRef = { ...own, shareId: 'rs_1', entity: { kind: 'calendar.event', id: 'e9', url: '/r/event/x' }, live: { start: '2026-12-18T10:00:00.000Z' } };
    expect(def.href(theirs)).toBe('/calendar?date=2026-12-18');
    const { readPlace } = await import('./range');
    expect(readPlace({ account: 'a1', event: 'e2/2026-12-21T09:00:00' })).toMatchObject({ account: 'a1', event: 'e2', occurrence: '2026-12-21T09:00:00' });
    expect(readPlace({ event: 'e2', rid: '2026-12-28T09:00:00' })).toMatchObject({ event: 'e2', occurrence: '2026-12-28T09:00:00' });
  });
});

const ownItem = (id: string, title: string, more: Partial<ResolvedRef> = {}): ResolvedRef => ({
  kind: 'event',
  name: `${id}-ab12`,
  state: 'ok',
  canOpen: true,
  title,
  owner: 'ana',
  entity: { kind: 'calendar.event', id, accountId: 'a1', url: `/calendar?account=a1&event=${encodeURIComponent(id)}` },
  ...more,
});

describe('the peek', () => {
  it('shows your event as it is now, who is coming, and takes your answer', async () => {
    const { server } = await start();
    const { default: EventPeek } = await import('./refs/peek');
    render(
      <>
        <EventPeek item={ownItem('e3', 'Budget sync')} onOpenLarge={() => undefined} compact />
        <Toaster />
      </>,
    );
    expect(await screen.findByText('1 going · 0 maybe · 0 not going · 1 waiting')).toBeTruthy();
    expect(screen.getByText('Ben')).toBeTruthy();
    const answers = screen.getByRole('group', { name: 'Your answer' });
    const yes = within(answers).getByRole('button', { name: 'Yes' });
    expect(yes.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(yes);
    await waitFor(() => expect((server.get('CalendarEvent', 'e3') as CalendarEvent).participants?.ana?.participationStatus).toBe('accepted'));
    await waitFor(() => expect(within(answers).getByRole('button', { name: 'Yes' }).getAttribute('aria-pressed')).toBe('true'));
  });

  it('shows one time of a repeat, says how a whole one repeats, and when one is gone', async () => {
    await start();
    const { default: EventPeek } = await import('./refs/peek');
    const { unmount } = render(<EventPeek item={ownItem('e2/2026-12-21T09:00:00', 'Standup (Mon 21 Dec)')} onOpenLarge={() => undefined} />);
    expect(await screen.findByText('One time of a repeating event')).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Your answer' })).toBeNull();
    unmount();
    render(<EventPeek item={ownItem('nope', 'Old')} onOpenLarge={() => undefined} />);
    expect(await screen.findByText('Moved or deleted')).toBeTruthy();
  });

  it('shows someone else’s event from the copy they shared, in your time, saying it moved', async () => {
    await start();
    const snapshot: EventSnapshot = {
      title: 'Offsite',
      start: '2026-12-18T10:00:00.000Z',
      end: '2026-12-18T12:00:00.000Z',
      timeZone: 'Asia/Kolkata',
      location: 'Room 1',
      description: 'Bring laptops',
      attendees: [{ name: 'Ben', email: 'ben@example.com', status: 'accepted' }, 'cleo@example.com' as never],
      movedFrom: '2026-12-17T10:00:00.000Z',
    };
    const asked: string[] = [];
    configureRefs({
      http: {
        get: <T,>(url: string) => {
          asked.push(url);
          return Promise.resolve({ id: 'rs_1', snapshot } as T);
        },
        post: <T,>() => Promise.resolve({ items: [] } as T),
        del: <T,>() => Promise.resolve({} as T),
      },
    });
    const item: ResolvedRef = { kind: 'event', name: 'offsite-ab12', state: 'ok', canOpen: true, title: 'Offsite', owner: 'ben', shareId: 'rs_1', entity: { kind: 'calendar.event', id: 'e9', url: '/r/event/offsite-ab12' } };
    const { EventView } = await import('./refs/peek');
    render(<EventView item={item} onClose={() => undefined} />);
    expect(await screen.findByText('Room 1')).toBeTruthy();
    expect(screen.getByText(/^Moved from /)).toBeTruthy();
    expect(screen.getByText('A read-only copy ben shared with this place.')).toBeTruthy();
    expect(screen.getByText('Bring laptops')).toBeTruthy();
    expect(screen.getByText('cleo@example.com')).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Your answer' })).toBeNull();
    expect(asked).toEqual(['/api/refs/shares/rs_1']);
  });
});

/** The editor's description part on its own: the draft, the hook and the field. */
function Harness({ request, onRefs }: Readonly<{ request: { draft: Draft; occurrence: null }; onRefs: (refs: DescriptionRefs, draft: Draft) => void }>) {
  const mod = editorModule!;
  const [opened] = useState(() => mod.openedDraft(request.draft));
  const [draft, setDraft] = useState(opened);
  const refsNow = mod.useDescriptionRefs({ request, opened, draft, setDraft, mine: true });
  onRefs(refsNow, draft);
  return <mod.DescriptionField value={draft.description} onValue={(description) => setDraft((now) => ({ ...now, description }))} place={refsNow.place} />;
}

let editorModule: typeof EditorModule | null = null;

function draftWith(description: string, guests: readonly string[]): Draft {
  const base = newDraft({ start: Date.UTC(2026, 11, 22, 10), end: Date.UTC(2026, 11, 22, 11), allDay: false }, 'UTC', null);
  return { ...base, title: 'Planning', calendarKey: 'a1/cal1', description, guests: guests.map((address) => guestDraft(address, '')) };
}

const done = (): ChangeHandle => ({ id: 'c1', queued: Promise.resolve(), done: Promise.resolve({ created: {} }), undo: () => Promise.resolve() });

describe('the editor’s description', () => {
  beforeEach(async () => {
    editorModule = await import('./refs/editor');
  });

  it('is a place for its guests who are Aird people, and acts on "yes" only after the save', async () => {
    await start((server) => {
      server.route('POST', '/api/next/calendar/refs/people', () => ({ people: { 'ben@example.com': 'ben' } }));
      server.route('POST', '/api/next/calendar/refs/changed', () => ({ targets: [] }));
    });
    refs!.set({ kind: 'event', name: 'e1-ab12', state: 'ok', canOpen: true, title: 'Design review' });
    let api: DescriptionRefs | null = null;
    let shown: Draft | null = null;
    render(<Harness request={{ draft: draftWith('', ['ben@example.com', 'someone@else.example']), occurrence: null }} onRefs={(next, draft) => ((api = next), (shown = draft))} />);
    await waitFor(() => expect(api!.place?.people()).toEqual(['ben']));
    const place = api!.place!;
    expect(place).toMatchObject({ kind: 'calendar.event', id: api!.uid, title: 'Planning' });
    expect(place.canShare?.(option('e1', 'Design review'))).toBe(true);

    // "Let people here see it?" answered while editing: kept, nothing shared yet.
    const token = { kind: 'event' as const, name: 'e1-ab12' };
    place.onAnswer?.({ question: 'share', option: option('e1', 'Design review'), token, people: ['ben'], yes: true });
    place.onAnswer?.({ question: 'share', option: option('e3', 'Budget sync'), token: { kind: 'event', name: 'e3-ab12' }, people: ['ben'], yes: true });
    fireEvent.input(screen.getByLabelText('Description'), { target: { value: 'Agenda: !!e1-ab12' } });
    await waitFor(() => expect(shown!.description).toBe('Agenda: !!e1-ab12'));
    expect(refs!.calls.some((call) => call.url === '/api/refs/shares')).toBe(false);

    // Saved as other apps read it.
    const stored = await api!.stored(shown!);
    expect(stored.description).toBe(`Agenda: Design review (event) <${ORIGIN}/r/event/e1-ab12>`);

    api!.saved({ handles: [done()], account: 'a1', eventId: null }, shown!);
    await waitFor(() => expect(refs!.calls.filter((call) => call.url === '/api/refs/shares')).toHaveLength(1));
    const urls = refs!.calls.map((call) => call.url);
    expect(urls.indexOf('/api/refs/uses')).toBeLessThan(urls.indexOf('/api/refs/shares'));
    expect(refs!.calls.find((call) => call.url === '/api/refs/uses')?.body).toEqual({
      place: { kind: 'calendar.event', id: api!.uid, title: 'Planning' },
      tokens: [token],
      audience: ['ben'],
    });
    // Only the reference still in the text is shared (Budget sync was taken out before saving).
    expect(refs!.calls.find((call) => call.url === '/api/refs/shares')?.body).toMatchObject({
      kind: 'event',
      name: 'e1-ab12',
      place: { kind: 'calendar.event', id: api!.uid },
      snapshot: { title: 'Design review', start: '2026-12-16T10:00:00.000Z' },
    });
    await waitFor(() => expect(toasts.value.map((toast) => toast.message)).toContain('People here can see Design review.'));
  });

  it('reads a stored description back as tokens, and sends an untouched one back exactly', async () => {
    await start();
    refs!.set({ kind: 'event', name: 'e1-ab12', state: 'ok', canOpen: true, title: 'Design review' });
    const stored = `Agenda: Design review (event) <${ORIGIN}/r/event/e1-ab12>, then lunch`;
    let api: DescriptionRefs | null = null;
    let shown: Draft | null = null;
    render(<Harness request={{ draft: draftWith(stored, []), occurrence: null }} onRefs={(next, draft) => ((api = next), (shown = draft))} />);
    expect(shown!.description).toBe('Agenda: !!e1-ab12, then lunch');
    expect(screen.getByLabelText<HTMLTextAreaElement>('Description').value).toBe('Agenda: !!e1-ab12, then lunch');
    expect(api!.baseline.description).toBe('Agenda: !!e1-ab12, then lunch');
    expect((await api!.stored(shown!)).description).toBe(stored);
    expect((await api!.stored({ ...shown!, description: 'Agenda: !!e1-ab12' })).description).toBe(`Agenda: Design review (event) <${ORIGIN}/r/event/e1-ab12>`);
  });
});

describe('in the calendar', () => {
  it('shows a stored description with chips, and an edit leaves it alone', async () => {
    const stored = `See Design review (event) <${ORIGIN}/r/event/e1-ab12> and https://example.com/doc`;
    const { server } = await start((fake) =>
      fake.put('CalendarEvent', [
        { id: 'e7', '@type': 'Event', uid: 'e7@test', calendarIds: { cal1: true }, title: 'Prep', start: '2026-12-16T15:00:00', timeZone: 'UTC', duration: 'PT1H', description: stored },
      ]),
    );
    refs!.set({ kind: 'event', name: 'e1-ab12', state: 'ok', canOpen: true, title: 'Design review' });
    server.route('POST', '/api/next/calendar/refs/changed', () => ({ targets: [] }));
    await renderScreen({ account: 'a1', event: 'e7' });
    const card = await screen.findByRole('article', { name: 'Prep' });
    expect(await within(card).findByRole('button', { name: /Design review/ })).toBeTruthy();
    expect(within(card).getByRole('link', { name: 'https://example.com/doc' })).toBeTruthy();
    expect(within(card).queryByText(/\/r\/event\//)).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    const editor = await screen.findByRole('dialog', { name: 'Edit event' });
    expect(within(editor).getByLabelText<HTMLTextAreaElement>('Description').value).toBe('See !!e1-ab12 and https://example.com/doc');
    fireEvent.input(within(editor).getByLabelText('Title'), { target: { value: 'Prep talk' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(server.get('CalendarEvent', 'e7')?.title).toBe('Prep talk'));
    expect(server.get('CalendarEvent', 'e7')?.description).toBe(stored);
    const update = callsOf(server, 'CalendarEvent/set').map(([, args]) => (args.update as Record<string, Record<string, unknown>> | undefined)?.e7).find(Boolean);
    expect(update).toBeDefined();
    expect(update).not.toHaveProperty('description');
  });
});

describe('after a change', () => {
  it('sends the copies and titles of the names that exist, and nothing when there are none', async () => {
    const bodies: unknown[] = [];
    await start((server) =>
      server.route('POST', '/api/next/calendar/refs/changed', ({ body }) => {
        bodies.push(body);
        const asked = body as { id: string; snapshots?: unknown };
        if (asked.snapshots || asked.id !== 'e2') return { targets: [] };
        return { targets: ['e2', 'e2/2026-12-21T09:00:00', 'e2/2026-12-22T09:00:00'] };
      }),
    );
    const { syncEventRefs } = await import('./refs/sync');
    await syncEventRefs('a1', 'e2');
    const day = occurrenceDay(Date.UTC(2026, 11, 21, 9), 'UTC', formatLocale());
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toEqual({ id: 'e2', accountId: 'a1' });
    expect(bodies[1]).toMatchObject({
      id: 'e2',
      accountId: 'a1',
      snapshots: {
        e2: { title: 'Standup', start: '2026-12-14T09:00:00.000Z' },
        'e2/2026-12-21T09:00:00': { title: 'Standup', start: '2026-12-21T09:00:00.000Z', end: '2026-12-21T09:15:00.000Z' },
      },
      titles: { e2: 'Standup', 'e2/2026-12-21T09:00:00': `Standup (${day})` },
    });
    // Not a time of the repeat: left out.
    expect(Object.keys((bodies[1] as { snapshots: object }).snapshots)).toHaveLength(2);

    bodies.length = 0;
    await syncEventRefs('a1', 'e1');
    expect(bodies).toEqual([{ id: 'e1', accountId: 'a1' }]);
  });

  it('stops asking a server that has no such part', async () => {
    await start();
    const { syncEventRefs } = await import('./refs/sync');
    const post = vi.spyOn(getEngine().http, 'post');
    await syncEventRefs('a1', 'e1');
    await syncEventRefs('a1', 'e1');
    expect(post.mock.calls.map(([url]) => url)).toEqual(['/api/next/calendar/refs/changed']);
  });
});
