// Booking's host screens against a fake server (the /api/book/my routes), and
// the rules behind them: hours, meeting types, lists, links and time zones.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RouteProps } from '@contracts/section';
import type { BookingHostView, BookingPage, BookingType, BookingWeekly } from '@contracts/wire.generated';
import { EngineError, stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests drive the engine against FakeJmap (engine/testing/index.ts); the rule lacks the test exception for sections
import { startTestEngine } from '@engine/testing';
import { toasts, Toaster } from '@kit/toast';
import actions, { shareablePage } from './actions';
import { bookingQuery, fieldOf } from './api';
import { availabilityDraft, availabilityInput, intervalDraft, intervalProblem } from './availability';
import { canAnswer, canCancel } from './BookingDetail';
import BookingScreen from './BookingScreen';
import { shownBookings } from './BookingsPane';
import { resetCalendars } from './calendars';
import { toWireTime } from './format';
import manifest from './manifest';
import { bookingUrl, filterOf } from './routes';
import { pageGaps } from './Readiness';
import { resetStore } from './store';
import { checkType, typeDraft, typeInput } from './TypeDialog';
import { reorder } from './TypesEditor';
import { canonicalZone, searchZones } from './zones';

const STAMP = '2026-12-01T00:00:00Z';
const NO_HOURS: BookingWeekly = { mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] };

function typeOf(more: Partial<BookingType> = {}): BookingType {
  return {
    id: 't1',
    pageId: 'p1',
    slug: 'intro',
    title: 'Intro call',
    description: '',
    durationMinutes: 30,
    bufferBeforeMinutes: 0,
    bufferAfterMinutes: 0,
    minNoticeMinutes: 240,
    horizonDays: 60,
    slotStepMinutes: 30,
    dailyCap: 0,
    location: { kind: 'meet' },
    questions: [],
    secret: false,
    requireApproval: false,
    active: true,
    position: 10,
    url: '/book/ana/intro',
    version: 1,
    createdAt: STAMP,
    updatedAt: STAMP,
    ...more,
  };
}

function pageOf(more: Partial<BookingPage> = {}): BookingPage {
  return {
    id: 'p1',
    slug: 'ana',
    title: 'Meet Ana',
    description: '',
    timeZone: 'Asia/Kolkata',
    weekly: { ...NO_HOURS, mon: [{ start: '09:00', end: '17:00' }] },
    exceptions: [],
    requireEmailConfirmation: false,
    active: true,
    calendarId: null,
    url: '/book/ana',
    types: [typeOf()],
    version: 3,
    createdAt: STAMP,
    updatedAt: STAMP,
    ...more,
  };
}

function bookingOf(more: Partial<BookingHostView> = {}): BookingHostView {
  return {
    id: 'b1',
    state: 'confirmed',
    start: '2027-01-12T09:00:00Z',
    end: '2027-01-12T09:30:00Z',
    title: 'Intro call',
    durationMinutes: 30,
    page: { id: 'p1', slug: 'ana', title: 'Meet Ana' },
    type: { id: 't1', slug: 'intro', title: 'Intro call' },
    guest: { name: 'Bo Guest', email: 'bo@example.com', timeZone: 'Europe/Berlin' },
    answers: [{ id: 'topic', label: 'Topic', value: 'Pricing' }],
    location: { kind: 'meet', url: 'https://meet.example/r/abc' },
    rescheduleCount: 0,
    createdAt: STAMP,
    updatedAt: STAMP,
    ...more,
  };
}

/** An error reply: FakeJmap answers a thrown Response as it is. */
function refuse(status: number, body: Readonly<Record<string, string>>): never {
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- FakeJmap's way to answer with an error
  throw new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function screenAt(query: RouteProps['query']) {
  return render(
    <>
      <BookingScreen params={{}} query={query} />
      <Toaster />
    </>,
  );
}

afterEach(() => {
  vi.useRealTimers();
  stopEngine();
  resetStore();
  resetCalendars();
  toasts.value = [];
});

describe('booking screen', () => {
  it('declares its route, nav place and the copy-link action', async () => {
    expect(manifest.nav).toEqual({ order: 45, path: '/booking' });
    expect(manifest.routes[0]?.path).toBe('/booking');
    expect((await manifest.actions?.())?.map((action) => action.id)).toEqual(['booking.copyLink']);
  });

  it('creates a booking page from the empty list and opens it', async () => {
    const { server } = startTestEngine();
    const sent: unknown[] = [];
    server.route('GET', '/api/book/my/pages', () => ({ pages: [] }));
    server.route('POST', '/api/book/my/pages', ({ body }) => {
      sent.push(body);
      return pageOf({ id: 'p2', slug: 'team-ana', title: 'Team Ana', types: [] });
    });
    const assign = vi.spyOn(globalThis.location, 'assign').mockImplementation(() => undefined);
    screenAt({});

    expect(await screen.findByText('No booking pages yet')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: /New page/ })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'New booking page' });
    fireEvent.input(within(dialog).getByLabelText(/^Name/), { target: { value: 'Team Ana' } });
    fireEvent.input(within(dialog).getByLabelText(/^Address/), { target: { value: 'team-ana' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Create page/ }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ title: 'Team Ana', slug: 'team-ana', active: true });
    await waitFor(() => expect(assign).toHaveBeenCalledWith(expect.stringContaining('/booking?page=p2')));
    expect(await screen.findByText('Created Team Ana. Guests can already book a 30-minute meeting on it.')).toBeTruthy();
  });

  it("warns on every tab when guests can't book, and adds a 30-minute meeting in one click", async () => {
    const { server } = startTestEngine();
    const sent: unknown[] = [];
    server.route('GET', '/api/book/my/pages', () => ({ pages: [pageOf({ types: [typeOf({ active: false })] })] }));
    server.route('POST', '/api/book/my/pages/p1/types', ({ body }) => {
      sent.push(body);
      return typeOf({ id: 't2', slug: '30min', title: '30-minute meeting', url: '/book/ana/30min', position: 20 });
    });
    screenAt({ page: 'p1' });

    const warning = "Guests can't book this page yet: it has no meeting types turned on.";
    expect(await screen.findByText(warning)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Not bookable/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Hours/ }));
    expect(screen.getByText(warning)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add a meeting type' }));
    expect(await screen.findByRole('dialog', { name: 'New meeting type' })).toBeTruthy();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));

    fireEvent.click(screen.getByRole('button', { name: 'Add a 30-minute meeting' }));
    await waitFor(() => expect(sent).toEqual([{ title: '30-minute meeting', slug: '30min', durationMinutes: 30, location: { kind: 'meet' }, position: 20 }]));
    expect(await screen.findByText('Added 30-minute meeting. Guests can book it now.')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(warning)).toBeNull());
    expect(screen.queryByText('Not bookable')).toBeNull();
  });

  it('offers the one-click meeting in the empty meeting types tab', async () => {
    const { server } = startTestEngine();
    server.route('GET', '/api/book/my/pages', () => ({ pages: [pageOf({ types: [] })] }));
    screenAt({ page: 'p1' });
    expect(await screen.findByText('No meeting types yet')).toBeTruthy();
    const panel = screen.getByText('No meeting types yet').closest<HTMLElement>('.booking-types')!;
    expect(within(panel).getByRole('button', { name: 'Add a 30-minute meeting' })).toBeTruthy();
    expect(within(panel).getByRole('button', { name: 'Add a meeting type' })).toBeTruthy();
  });

  it('turns a meeting type off at once, and Undo turns it back on', async () => {
    const { server } = startTestEngine();
    const patches: unknown[] = [];
    let version = 1;
    server.route('GET', '/api/book/my/pages', () => ({ pages: [pageOf()] }));
    server.route('PATCH', '/api/book/my/types/t1', ({ body }) => {
      patches.push(body);
      version += 1;
      return typeOf({ ...(body as Partial<BookingType>), version });
    });
    screenAt({ page: 'p1' });

    const toggle = await screen.findByRole<HTMLInputElement>('switch', { name: 'Bookable' });
    fireEvent.click(toggle);
    // Off before the server answers.
    expect(screen.getByRole<HTMLInputElement>('switch', { name: 'Off' }).checked).toBe(false);
    await waitFor(() => expect(patches).toEqual([{ active: false, version: 1 }]));

    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(patches).toEqual([{ active: false, version: 1 }, { active: true, version: 2 }]));
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>('switch', { name: 'Bookable' }).checked).toBe(true));
  });

  it('opens a booking from its link and cancels it with a reason for the guest', async () => {
    // Only a booking still to come can be changed: keep "now" before it.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T08:00:00Z') });
    const { server } = startTestEngine();
    const cancels: unknown[] = [];
    server.route('GET', '/api/book/my/pages', () => ({ pages: [pageOf()] }));
    server.route('GET', '/api/book/my/bookings', () => ({ bookings: [] }));
    server.route('GET', '/api/book/my/bookings/b1', () => bookingOf());
    server.route('POST', '/api/book/my/bookings/b1/cancel', ({ body }) => {
      cancels.push(body);
      return bookingOf({ state: 'cancelled', cancelledAt: '2026-12-10T08:00:00Z', cancelledBy: 'host', cancelReason: 'I am ill' });
    });
    screenAt({ booking: 'b1' });

    expect(await screen.findByText('Intro call with Bo Guest')).toBeTruthy();
    expect(screen.getByText('Pricing')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Cancel booking/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Cancel the booking with Bo Guest?' });
    fireEvent.input(within(dialog).getByLabelText(/Reason/), { target: { value: ' I am ill ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Cancel booking/ }));

    await waitFor(() => expect(cancels).toEqual([{ reason: 'I am ill' }]));
    expect(await screen.findByText("Cancelled. We've told Bo Guest.")).toBeTruthy();
    expect(await screen.findByText('You cancelled. Reason: I am ill')).toBeTruthy();
  });

  it('approves a request, showing it waits and then that it went through', async () => {
    // Only a booking still to come can be changed: keep "now" before it.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T08:00:00Z') });
    const { server } = startTestEngine();
    const approvals: unknown[] = [];
    server.route('GET', '/api/book/my/pages', () => ({ pages: [pageOf()] }));
    server.route('GET', '/api/book/my/bookings', () => ({ bookings: [] }));
    server.route('GET', '/api/book/my/bookings/b1', () => bookingOf({ state: 'requested', needsApproval: true, location: { kind: 'meet' } }));
    server.route('POST', '/api/book/my/bookings/b1/approve', ({ body }) => {
      approvals.push(body);
      return bookingOf({ needsApproval: true, eventId: 'ev1' });
    });
    screenAt({ booking: 'b1' });

    expect(await screen.findByText(/Bo Guest asked for this time/)).toBeTruthy();
    expect(screen.getAllByText('Needs your approval').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /Cancel booking/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Approve/ }));

    await waitFor(() => expect(approvals).toEqual([{}]));
    expect(await screen.findByText("Approved. We've sent Bo Guest the invite.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull());
    expect(screen.getByRole('button', { name: /Cancel booking/ })).toBeTruthy();
  });

  it('declines a request with a note, and says why when it no longer can', async () => {
    // Only a booking still to come can be changed: keep "now" before it.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T08:00:00Z') });
    const { server } = startTestEngine();
    const declines: unknown[] = [];
    let refused = true;
    server.route('GET', '/api/book/my/pages', () => ({ pages: [pageOf()] }));
    server.route('GET', '/api/book/my/bookings', () => ({ bookings: [] }));
    server.route('GET', '/api/book/my/bookings/b1', () => bookingOf({ state: 'requested', needsApproval: true }));
    server.route('POST', '/api/book/my/bookings/b1/decline', ({ body }) => {
      declines.push(body);
      if (refused) refuse(409, { error: 'conflict', detail: 'already_started' });
      return bookingOf({ state: 'declined', needsApproval: true, cancelledAt: '2026-12-10T08:00:00Z', cancelledBy: 'host', cancelReason: 'Away' });
    });
    screenAt({ booking: 'b1' });

    fireEvent.click(await screen.findByRole('button', { name: /Decline/ }));
    let dialog = await screen.findByRole('dialog', { name: 'Decline the request from Bo Guest?' });
    fireEvent.input(within(dialog).getByLabelText(/Reason/), { target: { value: ' Away ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Decline request/ }));
    expect(await screen.findByText("This request's time has passed, so it can't be answered any more.")).toBeTruthy();

    refused = false;
    dialog = screen.getByRole('dialog', { name: 'Decline the request from Bo Guest?' });
    fireEvent.click(within(dialog).getByRole('button', { name: /Decline request/ }));
    await waitFor(() => expect(declines).toEqual([{ reason: 'Away' }, { reason: 'Away' }]));
    expect(await screen.findByText("Declined. We've told Bo Guest.")).toBeTruthy();
    expect(await screen.findByText('You declined this request. Reason: Away')).toBeTruthy();
  });

  it('says when a linked booking is gone', async () => {
    const { server } = startTestEngine();
    server.route('GET', '/api/book/my/pages', () => ({ pages: [] }));
    server.route('GET', '/api/book/my/bookings', () => ({ bookings: [] }));
    server.route('GET', '/api/book/my/bookings/gone', () => refuse(404, { error: 'not_found' }));
    screenAt({ booking: 'gone' });
    expect(await screen.findByText("This booking isn't here any more.")).toBeTruthy();
  });

  it('is read-only while offline, but links can still be copied and opened', async () => {
    const { server } = startTestEngine();
    server.route('GET', '/api/book/my/pages', () => ({ pages: [pageOf()] }));
    screenAt({ page: 'p1' });
    await screen.findByRole('switch', { name: 'Bookable' });

    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    act(() => {
      globalThis.dispatchEvent(new Event('offline'));
    });

    expect(await screen.findByText(/You're offline/)).toBeTruthy();
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>('switch', { name: 'Bookable' }).disabled).toBe(true));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Edit Intro call' }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Copy the link to Intro call' }).disabled).toBe(false);
    expect(screen.getByRole('link', { name: 'Open Intro call (opens in a new tab)' }).getAttribute('href')).toBe('/book/ana/intro');
  });
});

describe('hours', () => {
  const span = (start: string, end: string) => intervalDraft({ start, end });

  it('finds spans out of order or overlapping, and takes midnight as the end of the day', () => {
    expect(intervalProblem([span('09:00', '12:00'), span('13:00', '17:00')])).toBeNull();
    expect(intervalProblem([span('12:00', '09:00')])).toBe('order');
    expect(intervalProblem([span('09:00', '12:00'), span('11:00', '14:00')])).toBe('overlap');
    expect(intervalProblem([span('18:00', '00:00')])).toBeNull();
    expect(intervalProblem([{ key: 'x', start: null, end: null }])).toBe('missing');
    expect(toWireTime({ hour: 0, minute: 0 }, true)).toBe('24:00');
    expect(toWireTime({ hour: 0, minute: 0 })).toBe('00:00');
  });

  it('sends the week and dates in order, as the server stores them', () => {
    const page = pageOf({
      weekly: { ...NO_HOURS, tue: [{ start: '14:00', end: '18:00' }, { start: '09:00', end: '12:00' }], fri: [{ start: '18:00', end: '24:00' }] },
      exceptions: [
        { date: '2026-12-31', intervals: [] },
        { date: '2026-12-24', intervals: [{ start: '10:00', end: '12:00' }] },
      ],
    });
    const input = availabilityInput(availabilityDraft(page));
    expect(input.weekly.tue).toEqual([
      { start: '09:00', end: '12:00' },
      { start: '14:00', end: '18:00' },
    ]);
    expect(input.weekly.fri).toEqual([{ start: '18:00', end: '24:00' }]);
    expect(input.exceptions.map((exception) => exception.date)).toEqual(['2026-12-24', '2026-12-31']);
  });
});

describe('meeting types', () => {
  it('checks a draft and sends notice in minutes', () => {
    const draft = { ...typeDraft(null), title: 'Site visit', kind: 'in_person' as const, detail: '', notice: 2, noticeUnit: 'days' as const };
    expect(Object.keys(checkType(draft))).toEqual(['detail']);
    expect(Object.keys(checkType({ ...draft, title: ' ', duration: 3, detail: '1 Main St' }))).toEqual(expect.arrayContaining(['duration', 'title']));
    expect(Object.keys(checkType({ ...draft, title: ' ', duration: 3, detail: '1 Main St' }))).toHaveLength(2);
    const input = typeInput({ ...draft, detail: ' 1 Main St ' });
    expect(input).toMatchObject({ title: 'Site visit', minNoticeMinutes: 2880, location: { kind: 'in_person', detail: '1 Main St' }, questions: [] });
    expect(input).not.toHaveProperty('slug');
    expect(input.requireApproval).toBe(false);
    expect(typeDraft(typeOf({ requireApproval: true })).requireApproval).toBe(true);
    expect(typeInput({ ...draft, detail: 'x', requireApproval: true }).requireApproval).toBe(true);
  });

  it('reorders by tens, sending only the types that moved', () => {
    const types = [typeOf({ id: 'a', position: 10 }), typeOf({ id: 'b', position: 20 }), typeOf({ id: 'c', position: 30 })];
    expect(reorder(types, 'c', -1)).toEqual([
      { id: 'c', position: 20 },
      { id: 'b', position: 30 },
    ]);
    expect(reorder(types, 'a', -1)).toEqual([]);
  });

  it('shares the first page that takes bookings with a public type', () => {
    const off = pageOf({ id: 'off', active: false });
    const secretOnly = pageOf({ id: 'secret', types: [typeOf({ secret: true })] });
    const open = pageOf({ id: 'open' });
    expect(shareablePage([off, secretOnly, open])?.id).toBe('open');
    expect(shareablePage([off, secretOnly])?.id).toBe('secret');
    expect(shareablePage([off])).toBeNull();
    expect(actions[0]?.label).toBe('booking.action.copyLink');
  });
});

describe('bookable', () => {
  it('needs a meeting type that is on and listed, and some open hours', () => {
    expect(pageGaps(pageOf(), new Set())).toEqual({ noTypes: false, onlySecret: false, noHours: false });
    expect(pageGaps(pageOf({ types: [] }), new Set()).noTypes).toBe(true);
    expect(pageGaps(pageOf({ types: [typeOf({ secret: true })] }), new Set())).toMatchObject({ noTypes: true, onlySecret: true });
    expect(pageGaps(pageOf(), new Set(['t1'])).noTypes).toBe(true);
    expect(pageGaps(pageOf({ weekly: NO_HOURS }), new Set()).noHours).toBe(true);
    expect(pageGaps(pageOf({ weekly: NO_HOURS, exceptions: [{ date: '2027-01-04', intervals: [] }] }), new Set()).noHours).toBe(true);
    expect(pageGaps(pageOf({ weekly: NO_HOURS, exceptions: [{ date: '2027-01-04', intervals: [{ start: '10:00', end: '12:00' }] }] }), new Set()).noHours).toBe(false);
  });
});

describe('bookings lists', () => {
  const now = Date.parse('2026-12-10T08:00:00Z');
  const list = [
    bookingOf({ id: 'later', start: '2026-12-20T09:00:00Z', end: '2026-12-20T09:30:00Z' }),
    bookingOf({ id: 'soon', start: '2026-12-11T09:00:00Z', end: '2026-12-11T09:30:00Z' }),
    bookingOf({ id: 'done', start: '2026-12-01T09:00:00Z', end: '2026-12-01T09:30:00Z' }),
    bookingOf({ id: 'off', state: 'cancelled', start: '2026-12-12T09:00:00Z', end: '2026-12-12T09:30:00Z' }),
    bookingOf({ id: 'asked', state: 'requested', start: '2026-12-13T09:00:00Z', end: '2026-12-13T09:30:00Z' }),
    bookingOf({ id: 'no', state: 'declined', start: '2026-12-14T09:00:00Z', end: '2026-12-14T09:30:00Z' }),
  ];

  it('shows upcoming soonest first, past latest first, and cancelled apart', () => {
    expect(shownBookings(list, 'upcoming', now).map((item) => item.id)).toEqual(['soon', 'asked', 'later']);
    expect(shownBookings(list, 'past', now).map((item) => item.id)).toEqual(['done']);
    expect(shownBookings(list, 'cancelled', now).map((item) => item.id)).toEqual(['no', 'off']);
  });

  it('knows which requests the owner can still answer', () => {
    expect(canAnswer(bookingOf({ state: 'requested', start: '2026-12-13T09:00:00Z' }), now)).toBe(true);
    expect(canAnswer(bookingOf({ state: 'requested', start: '2026-12-01T09:00:00Z' }), now)).toBe(false);
    expect(canAnswer(bookingOf({ state: 'confirmed' }), now)).toBe(false);
    expect(canCancel(bookingOf({ state: 'requested', start: '2026-12-13T09:00:00Z', end: '2026-12-13T09:30:00Z' }), now)).toBe(false);
  });

  it('asks the server for the right window, and links to each place', () => {
    expect(bookingQuery('upcoming', now)).toEqual({ from: '2026-12-09T08:00:00Z', to: '2027-12-11T08:00:00Z' });
    expect(bookingQuery('cancelled', now)).toMatchObject({ state: 'cancelled,declined' });
    expect(bookingUrl({ page: 'p1' })).toBe('/booking?page=p1');
    expect(bookingUrl({ booking: 'b1' })).toBe('/booking?booking=b1');
    expect(bookingUrl({ view: 'bookings', filter: 'past' })).toBe('/booking?view=bookings&filter=past');
    expect(bookingUrl({})).toBe('/booking');
    expect(filterOf('cancelled')).toBe('cancelled');
    expect(filterOf('nonsense')).toBe('upcoming');
    expect(fieldOf(new EngineError({ code: 'bad_request', status: 400, message: 'slug: reserved' }))).toEqual({ field: 'slug', problem: 'reserved' });
  });
});

describe('time zones', () => {
  it('uses the names the server knows, and finds old and new city names', () => {
    expect(canonicalZone('Asia/Calcutta')).toBe('Asia/Kolkata');
    expect(canonicalZone('Europe/Kyiv')).toBe('Europe/Kyiv');
    const ids = (text: string) => searchZones(text).map((zone) => zone.id);
    expect(ids('kolkata')).toContain('Asia/Kolkata');
    expect(ids('calcutta')).toContain('Asia/Kolkata');
    expect(ids('calcutta')).not.toContain('Asia/Calcutta');
    expect(ids('gmt+5:30')).toContain('Asia/Kolkata');
  });
});
