// The guest pages end to end against a fake server: pick a day and time, give
// details, book; a time taken meanwhile; email confirmation; and the guest's
// own link to confirm or cancel.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookingGuestView, BookingPublicType, BookingSlots } from '@contracts/wire.generated';
import { createHttp } from '@engine/guest';
import { setHttp } from './api';
import type { GuestBoot } from './boot';
import { GuestApp } from './GuestApp';
import { guestZone } from './zones';

const TYPE_PATH = '/api/book/pages/ana/types/intro';
const TOKEN = `abcdef12.${'x'.repeat(32)}`;

const INFO: BookingPublicType = {
  slug: 'intro',
  title: 'Intro call',
  description: 'A first chat.',
  durationMinutes: 30,
  location: { kind: 'meet' },
  url: '/book/ana/intro',
  page: { slug: 'ana', title: 'Meet Ana', timeZone: 'Asia/Kolkata' },
  host: { name: 'Ana' },
  questions: [{ id: 'topic', label: 'Topic', kind: 'text', required: true }],
  asksPhone: false,
  minNoticeMinutes: 240,
  horizonDays: 60,
  requireEmailConfirmation: false,
  requireApproval: false,
  privacy: { text: 'Your details go only to Ana.', ipRetentionHours: 48 },
};

function slotsReply(from: string, to: string, times: readonly string[]): BookingSlots {
  return { timeZone: 'UTC', from, to, durationMinutes: 30, days: [{ date: '2026-12-15', slots: [...times] }] };
}

function viewOf(more: Partial<BookingGuestView> = {}): BookingGuestView {
  return {
    id: 'b1',
    state: 'confirmed',
    start: '2026-12-15T12:00:00Z',
    end: '2026-12-15T12:30:00Z',
    timeZone: 'UTC',
    title: 'Intro call',
    durationMinutes: 30,
    host: { name: 'Ana' },
    page: { slug: 'ana', title: 'Meet Ana', url: '/book/ana' },
    guest: { name: 'Bo Guest', email: 'bo@example.com' },
    location: { kind: 'meet', url: 'https://meet.example/r/abc' },
    canReschedule: true,
    canCancel: true,
    manageUrl: `/book/manage/${TOKEN}`,
    icsUrl: `/api/book/manage/${TOKEN}/event.ics`,
    ...more,
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** An error reply: the fake server answers a thrown Response as it is. */
function refuse(status: number, body: Readonly<Record<string, string>>): never {
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- the fake server's way to answer with an error
  throw json(body, status);
}

type Route = (request: { readonly url: URL; readonly body: unknown }) => unknown;

/** Aird's /api/book as the guest pages see it: one handler per method and path. */
class FakeServer {
  readonly #routes = new Map<string, Route>();

  route(method: string, path: string, handler: Route): void {
    this.#routes.set(`${method} ${path}`, handler);
  }

  readonly fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const handler = this.#routes.get(`${(init.method ?? 'GET').toUpperCase()} ${url.pathname}`);
    if (!handler) return json({ error: 'not_found' }, 404);
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    try {
      return json(await handler({ url, body }));
    } catch (thrown) {
      if (thrown instanceof Response) return thrown;
      throw thrown;
    }
  };
}

function serve(): FakeServer {
  const server = new FakeServer();
  setHttp(createHttp({ xsrf: () => 'test-xsrf', fetch: server.fetch, base: 'http://aird.test' }));
  return server;
}

function open(boot: Partial<GuestBoot>) {
  return render(<GuestApp boot={{ view: 'type', page: 'ana', type: 'intro', token: '', ...boot }} />);
}

/** Pick the first free time on the first free day. */
async function pickFirstTime(): Promise<void> {
  const times = await screen.findByRole('list', { name: 'Free times' });
  fireEvent.click(within(times).getAllByRole('button')[0]!);
  await screen.findByRole('heading', { name: 'Your details' });
}

function fillDetails(): void {
  fireEvent.input(screen.getByLabelText(/^Your name/), { target: { value: 'Bo Guest' } });
  fireEvent.input(screen.getByLabelText(/^Email/), { target: { value: ' bo@example.com ' } });
  fireEvent.input(screen.getByLabelText(/^Topic/), { target: { value: 'Pricing' } });
}

beforeEach(() => {
  // Today is 10 December 2026 (only the clock is faked; timers run as usual).
  vi.useFakeTimers({ now: new Date('2026-12-10T08:00:00Z'), toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  setHttp(null);
});

describe('booking a meeting', () => {
  it('books the time picked, in the guest zone, and offers calendar links', async () => {
    const server = serve();
    const asked: URLSearchParams[] = [];
    const sent: unknown[] = [];
    server.route('GET', TYPE_PATH, () => INFO);
    server.route('GET', `${TYPE_PATH}/slots`, ({ url }) => {
      asked.push(url.searchParams);
      return slotsReply(url.searchParams.get('from') ?? '', url.searchParams.get('to') ?? '', ['2026-12-15T12:00:00Z', '2026-12-15T12:30:00Z']);
    });
    server.route('POST', `${TYPE_PATH}/bookings`, ({ body }) => {
      sent.push(body);
      return viewOf();
    });
    open({});

    expect(await screen.findByRole('heading', { level: 1, name: 'Intro call' })).toBeTruthy();
    await pickFirstTime();
    expect(asked[0]?.get('from')).toBe('2026-12-10');
    expect(asked[0]?.get('to')).toBe('2026-12-31');
    expect(asked[0]?.get('tz')).toBe(guestZone());

    fillDetails();
    fireEvent.click(screen.getByRole('button', { name: /Book it/ }));

    expect(await screen.findByRole('heading', { name: "You're booked" })).toBeTruthy();
    expect(sent).toEqual([{ start: '2026-12-15T12:00:00Z', name: 'Bo Guest', email: 'bo@example.com', timeZone: guestZone(), answers: { topic: 'Pricing' }, website: '' }]);
    expect(screen.getByRole('link', { name: /Google/ }).getAttribute('href')).toContain('https://calendar.google.com/calendar/render?');
    expect(screen.getByRole('link', { name: /Outlook/ }).getAttribute('href')).toContain('https://outlook.live.com/calendar/0/deeplink/compose?');
    expect(screen.getByRole('link', { name: /Apple/ }).getAttribute('href')).toBe(`/api/book/manage/${TOKEN}/event.ics`);
    expect(screen.getByRole('link', { name: 'Reschedule or cancel' }).getAttribute('href')).toBe(`/book/manage/${TOKEN}`);
  });

  it('checks the details before sending, and goes to the first thing to fix', async () => {
    const server = serve();
    const sent: unknown[] = [];
    server.route('GET', TYPE_PATH, () => INFO);
    server.route('GET', `${TYPE_PATH}/slots`, ({ url }) => slotsReply(url.searchParams.get('from') ?? '', url.searchParams.get('to') ?? '', ['2026-12-15T12:00:00Z']));
    server.route('POST', `${TYPE_PATH}/bookings`, ({ body }) => {
      sent.push(body);
      return viewOf();
    });
    open({});
    await pickFirstTime();

    fireEvent.input(screen.getByLabelText(/^Email/), { target: { value: 'bo@example' } });
    fireEvent.click(screen.getByRole('button', { name: /Book it/ }));

    expect(await screen.findByText("That doesn't look like an email address.")).toBeTruthy();
    expect(screen.getAllByText('Fill this in.')).toHaveLength(2);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText(/^Your name/)));
    expect(sent).toEqual([]);
  });

  it('shows the times again when someone else took the one picked', async () => {
    const server = serve();
    let loads = 0;
    server.route('GET', TYPE_PATH, () => INFO);
    server.route('GET', `${TYPE_PATH}/slots`, ({ url }) => {
      loads += 1;
      const times = loads === 1 ? ['2026-12-15T12:00:00Z', '2026-12-15T12:30:00Z'] : ['2026-12-15T12:30:00Z'];
      return slotsReply(url.searchParams.get('from') ?? '', url.searchParams.get('to') ?? '', times);
    });
    server.route('POST', `${TYPE_PATH}/bookings`, () => refuse(409, { error: 'conflict', detail: 'slot_taken' }));
    open({});
    await pickFirstTime();
    fillDetails();
    fireEvent.click(screen.getByRole('button', { name: /Book it/ }));

    expect(await screen.findByText('Someone just booked that time. Pick another.')).toBeTruthy();
    const times = await screen.findByRole('list', { name: 'Free times' });
    await waitFor(() => expect(within(times).getAllByRole('button')).toHaveLength(1));
    expect(loads).toBe(2);
  });

  it('asks the guest to confirm by email when the host wants that', async () => {
    const server = serve();
    server.route('GET', TYPE_PATH, () => ({ ...INFO, requireEmailConfirmation: true }));
    server.route('GET', `${TYPE_PATH}/slots`, ({ url }) => slotsReply(url.searchParams.get('from') ?? '', url.searchParams.get('to') ?? '', ['2026-12-15T12:00:00Z']));
    server.route('POST', `${TYPE_PATH}/bookings`, () =>
      viewOf({ state: 'unconfirmed', holdExpiresAt: '2026-12-10T08:30:00Z', canReschedule: false, manageUrl: undefined, icsUrl: undefined, location: { kind: 'meet' } }),
    );
    open({});
    await pickFirstTime();
    expect(screen.getByText('We send a link here: click it to confirm the booking.')).toBeTruthy();
    fillDetails();
    fireEvent.click(screen.getByRole('button', { name: /Book it/ }));

    expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Google/ })).toBeNull();
  });

  it('sends a request when the host approves each booking', async () => {
    const server = serve();
    server.route('GET', TYPE_PATH, () => ({ ...INFO, requireApproval: true }));
    server.route('GET', `${TYPE_PATH}/slots`, ({ url }) => slotsReply(url.searchParams.get('from') ?? '', url.searchParams.get('to') ?? '', ['2026-12-15T12:00:00Z']));
    server.route('POST', `${TYPE_PATH}/bookings`, () => viewOf({ state: 'requested', canReschedule: false, icsUrl: undefined, location: { kind: 'meet' } }));
    open({});
    expect(await screen.findByText('Ana approves each booking')).toBeTruthy();
    await pickFirstTime();
    fillDetails();
    fireEvent.click(screen.getByRole('button', { name: /Request this time/ }));

    expect(await screen.findByRole('heading', { name: 'Requested — waiting for Ana' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Google/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Cancel your request' }).getAttribute('href')).toBe(`/book/manage/${TOKEN}`);
  });

  const listed = (slug: string, title: string) => ({ slug, title, description: '', durationMinutes: 30, location: { kind: 'meet' }, url: `/book/ana/${slug}` });
  const pageReply = (types: readonly unknown[]) => ({ slug: 'ana', title: 'Meet Ana', description: '', timeZone: 'Asia/Kolkata', host: { name: 'Ana' }, types, privacy: INFO.privacy });

  it('lists a page’s meeting types as links', async () => {
    const server = serve();
    server.route('GET', '/api/book/pages/ana', () => pageReply([listed('intro', 'Intro call'), listed('deep', 'Deep dive')]));
    open({ view: 'page', type: '' });
    expect((await screen.findByRole('link', { name: /Intro call/ })).getAttribute('href')).toBe('/book/ana/intro');
    expect(screen.getByRole('link', { name: /Deep dive/ }).getAttribute('href')).toBe('/book/ana/deep');
  });

  it('opens straight on the times when the page has just one meeting', async () => {
    const server = serve();
    server.route('GET', '/api/book/pages/ana', () => pageReply([listed('intro', 'Intro call')]));
    server.route('GET', TYPE_PATH, () => INFO);
    server.route('GET', `${TYPE_PATH}/slots`, ({ url }) => slotsReply(url.searchParams.get('from') ?? '', url.searchParams.get('to') ?? '', ['2026-12-15T12:00:00Z']));
    open({ view: 'page', type: '' });
    expect(await screen.findByRole('heading', { level: 1, name: 'Intro call' })).toBeTruthy();
    expect(await screen.findByRole('list', { name: 'Free times' })).toBeTruthy();
    // Nowhere to go back to: the host's name is not a link to this same page.
    expect(screen.getByText('Ana').closest('a')).toBeNull();
  });

  it('tells the guest plainly when there is nothing to book', async () => {
    const server = serve();
    server.route('GET', '/api/book/pages/ana', () => pageReply([]));
    open({ view: 'page', type: '' });
    expect(await screen.findByRole('heading', { name: 'Nothing to book yet' })).toBeTruthy();
    expect(screen.getByText("Ana isn't taking bookings on this page right now. Ask them for another way to find a time.")).toBeTruthy();
  });

  it('says kindly when a link does not work', async () => {
    const server = serve();
    server.route('GET', TYPE_PATH, () => refuse(404, { error: 'not_found' }));
    open({});
    expect(await screen.findByRole('heading', { name: "This booking link doesn't work" })).toBeTruthy();
  });
});

describe("the guest's own links", () => {
  it('confirms a booking with a click', async () => {
    const server = serve();
    const confirmed: unknown[] = [];
    server.route('GET', `/api/book/confirm/${TOKEN}`, () => viewOf({ state: 'unconfirmed', manageUrl: undefined, icsUrl: undefined }));
    server.route('POST', `/api/book/confirm/${TOKEN}`, ({ body }) => {
      confirmed.push(body);
      return viewOf();
    });
    open({ view: 'confirm', token: TOKEN });

    fireEvent.click(await screen.findByRole('button', { name: /Confirm booking/ }));
    expect(await screen.findByRole('heading', { name: 'Confirmed' })).toBeTruthy();
    expect(confirmed).toEqual([{}]);
  });

  it('cancels with a note for the host', async () => {
    const server = serve();
    const cancels: unknown[] = [];
    server.route('GET', `/api/book/manage/${TOKEN}`, () => viewOf());
    server.route('POST', `/api/book/manage/${TOKEN}/cancel`, ({ body }) => {
      cancels.push(body);
      return viewOf({ state: 'cancelled', cancelledBy: 'guest', cancelledAt: '2026-12-10T08:00:00Z', canCancel: false, canReschedule: false });
    });
    open({ view: 'manage', token: TOKEN });

    fireEvent.click(await screen.findByRole('button', { name: /Cancel booking/ }));
    fireEvent.input(screen.getByLabelText(/Note for the host/), { target: { value: 'Something came up' } });
    fireEvent.click(screen.getByRole('button', { name: /Cancel booking/ }));

    expect(await screen.findByText("Cancelled. We've told Ana.")).toBeTruthy();
    expect(cancels).toEqual([{ reason: 'Something came up' }]);
    expect(screen.getByRole('link', { name: 'Book another time with Ana' }).getAttribute('href')).toBe('/book/ana');
  });

  it('shows a request waiting for the host, and withdraws it', async () => {
    const server = serve();
    const cancels: unknown[] = [];
    server.route('GET', `/api/book/manage/${TOKEN}`, () => viewOf({ state: 'requested', canReschedule: false, icsUrl: undefined }));
    server.route('POST', `/api/book/manage/${TOKEN}/cancel`, ({ body }) => {
      cancels.push(body);
      return viewOf({ state: 'cancelled', cancelledBy: 'guest', cancelledAt: '2026-12-10T08:00:00Z', canCancel: false, canReschedule: false, icsUrl: undefined });
    });
    open({ view: 'manage', token: TOKEN });

    expect(await screen.findByRole('heading', { name: 'Requested — waiting for Ana' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Reschedule/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Cancel request/ }));
    expect(screen.getByRole('heading', { name: 'Cancel your request?' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Cancel request/ }));
    expect(await screen.findByText("Cancelled. We've told Ana.")).toBeTruthy();
    expect(cancels).toEqual([{}]);
  });

  it('says when the host declined a request', async () => {
    const server = serve();
    server.route('GET', `/api/book/manage/${TOKEN}`, () =>
      viewOf({ state: 'declined', cancelledBy: 'host', cancelledAt: '2026-12-10T08:00:00Z', canCancel: false, canReschedule: false, icsUrl: undefined }),
    );
    open({ view: 'manage', token: TOKEN });
    expect(await screen.findByText(/Ana declined this request .*The time wasn't booked\./)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Book another time with Ana' }).getAttribute('href')).toBe('/book/ana');
  });

  it('confirming the email of a request leaves it waiting for the host', async () => {
    const server = serve();
    server.route('GET', `/api/book/confirm/${TOKEN}`, () => viewOf({ state: 'unconfirmed', manageUrl: undefined, icsUrl: undefined }));
    server.route('POST', `/api/book/confirm/${TOKEN}`, () => viewOf({ state: 'requested', canReschedule: false, icsUrl: undefined }));
    open({ view: 'confirm', token: TOKEN });
    fireEvent.click(await screen.findByRole('button', { name: /Confirm booking/ }));
    expect(await screen.findByRole('heading', { name: 'Requested — waiting for Ana' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Confirmed' })).toBeNull();
  });

  it('moves a booking to another free time', async () => {
    const server = serve();
    const moves: unknown[] = [];
    server.route('GET', `/api/book/manage/${TOKEN}`, () => viewOf());
    server.route('GET', `/api/book/manage/${TOKEN}/slots`, ({ url }) => slotsReply(url.searchParams.get('from') ?? '', url.searchParams.get('to') ?? '', ['2026-12-15T15:00:00Z']));
    server.route('POST', `/api/book/manage/${TOKEN}/reschedule`, ({ body }) => {
      moves.push(body);
      return viewOf({ start: '2026-12-15T15:00:00Z', end: '2026-12-15T15:30:00Z' });
    });
    open({ view: 'manage', token: TOKEN });

    fireEvent.click(await screen.findByRole('button', { name: /Reschedule/ }));
    const times = await screen.findByRole('list', { name: 'Free times' });
    fireEvent.click(within(times).getAllByRole('button')[0]!);
    fireEvent.click(await screen.findByRole('button', { name: /Move it/ }));

    expect(await screen.findByText("Moved. We've emailed you the new time.")).toBeTruthy();
    expect(moves).toEqual([{ start: '2026-12-15T15:00:00Z', timeZone: 'UTC' }]);
  });
});
