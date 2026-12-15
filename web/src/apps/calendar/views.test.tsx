// The Calendar's views and moving through time, against the engine and a fake
// JMAP server: every view by its link, the year, Previous/Next/Today, the mini
// month, week numbers, swiping, the time grid (now line, all-day lane, events
// side by side, "N earlier/later", hover preview), status styles, a second
// time zone, printing, and the tasks view (Aird list items).
import { fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests drive the engine against FakeJmap (engine/testing/index.ts); the rule lacks the test exception for sections
import { FakeJmap, startTestEngine } from '@engine/testing';
import { toasts } from '@kit/toast';
import { nav, person, renderScreen, seedCalendar, warmUp } from './fixtures';

vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));

const WEEK = { view: 'week', date: '2026-12-16' };

beforeAll(warmUp, 30_000);
/** Settings a test changed, put back afterwards (they live in memory for the whole file). */
const changed = new Set<string>();

// '@shell' loads lazily: a static import here would load it before the screen's
// own import and leave the screen with the unmocked module.
async function setSetting(key: string, value: unknown): Promise<void> {
  await (await import('@shell')).setSetting(key, value);
}

async function setting(key: string, value: unknown): Promise<void> {
  changed.add(key);
  await setSetting(key, value);
}

async function show(initial: Record<string, string>, prepare?: (server: FakeJmap) => void) {
  const server = new FakeJmap();
  seedCalendar(server);
  prepare?.(server);
  startTestEngine({ server });
  const view = await renderScreen(initial);
  return { server, view };
}

/** The grid's blocks for a title (time grid, bars and month cells). */
const blocks = (title: string) => screen.getAllByRole('button', { name: new RegExp(`^${title},`) });

const lastUrl = () => nav.urls[nav.urls.length - 1];

// Headings say "Today" and "Tomorrow", the toolbar's Today and the mini month
// start from now: every test here runs on Thursday 10 Dec 2026, before the
// seeded week.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T08:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('views', () => {
  beforeEach(() => {
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
  });
  afterEach(() => {
    stopEngine();
    for (const key of changed) void setSetting(key, undefined);
    changed.clear();
    vi.restoreAllMocks();
  });

  it.each([
    ['day', 1],
    ['3day', 3],
    ['workweek', 5],
    ['week', 7],
  ])('shows the %s view from its link, with %i day columns', async (name, columns) => {
    const { view } = await show({ view: name, date: '2026-12-16' });
    await screen.findByRole('button', { name: /^Design review,/ });
    const area = view.container.querySelector('.cal-views');
    expect(area?.getAttribute('data-view')).toBe(name);
    expect(area?.querySelectorAll('.cal-col')).toHaveLength(columns);
  });

  it('shows the month as weeks of days with their events', async () => {
    const { view } = await show({ view: 'month', date: '2026-12-16' });
    const grid = await screen.findByRole('group', { name: 'Month' });
    expect(grid.querySelectorAll('.cal-month-week').length).toBeGreaterThanOrEqual(5);
    // The 1st shows "Dec 1", and its name holds that.
    expect(within(grid).getByRole('button', { name: 'Tuesday, Dec 1' }).textContent).toBe('Dec 1');
    // Each item's name starts with what it shows: the time, then the title.
    expect(await within(grid).findByRole('button', { name: /^10(:00)?\s?AM, Design review, Wed, Dec 16, 10:00\s?–\s?11:00\s?AM/ })).toBeTruthy();
    // The weekly standup, once in each of its four weeks.
    expect(within(grid).getAllByRole('button', { name: /AM, Standup,/ })).toHaveLength(4);
    expect(view.container.querySelector('.cal-views')?.getAttribute('data-view')).toBe('month');
  });

  it('shows the agenda as a list of days', async () => {
    const { view } = await show({ view: 'agenda', date: '2026-12-16' });
    // Each row's name starts with what it shows: the time, then the title.
    expect(await screen.findByRole('button', { name: /^10:00\s?–\s?11:00\s?AM, Design review, Wed, Dec 16/ })).toBeTruthy();
    expect(view.container.querySelector('.cal-views')?.getAttribute('data-view')).toBe('agenda');
    expect(screen.getByRole('region', { name: 'Wednesday, December 16' })).toBeTruthy();
  });

  it('shows the year as twelve months, with busy days counted', async () => {
    const { view } = await show({ view: 'year', date: '2026-12-16' });
    await waitFor(() => expect(view.container.querySelectorAll('.cal-year-month')).toHaveLength(12));
    expect(screen.getByRole('region', { name: 'December' })).toBeTruthy();
    // A day with events says how many, and opens its day view.
    const busy = await screen.findByRole('button', { name: 'Wednesday, December 16, events: 1' }, { timeout: 10_000 });
    fireEvent.click(busy);
    expect(lastUrl()).toBe('/calendar?view=day&date=2026-12-16');
  });

  it('shows only Aird list items in the tasks view', async () => {
    await show({ view: 'tasks', date: '2026-12-16' });
    // Rows start with their time, then the title.
    expect(await screen.findByRole('button', { name: /, Send the invoice,/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Design review/ })).toBeNull();
  });

  it('changes the view from the view menu, keeping the day', async () => {
    await show(WEEK);
    await screen.findByRole('button', { name: /^Design review,/ });
    fireEvent.click(screen.getByRole('button', { name: 'Week' }));
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: /^Month/ }));
    expect(lastUrl()).toBe('/calendar?view=month&date=2026-12-16');
    expect(await screen.findByRole('group', { name: 'Month' })).toBeTruthy();
  });
});

describe('moving through time', () => {
  beforeEach(() => {
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
  });
  afterEach(() => {
    stopEngine();
    for (const key of changed) void setSetting(key, undefined);
    changed.clear();
    vi.restoreAllMocks();
  });

  it('goes back, on, and to today with the toolbar', async () => {
    await show(WEEK);
    await screen.findByRole('button', { name: /^Design review,/ });
    fireEvent.click(screen.getByRole('button', { name: 'Next week' }));
    expect(lastUrl()).toBe('/calendar?view=week&date=2026-12-23');
    fireEvent.click(screen.getByRole('button', { name: 'Previous week' }));
    expect(lastUrl()).toBe('/calendar?view=week&date=2026-12-16');
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    expect(lastUrl()).toBe('/calendar?view=week');
  });

  it('marks busy days in the mini month and goes to the day picked there', async () => {
    await show(WEEK);
    await screen.findByRole('button', { name: /^Design review,/ });
    const side = screen.getByRole('navigation', { name: 'Calendars and invitations' });
    const busy = within(side).getByRole('button', { name: 'Wednesday, December 16, 2026' });
    const free = within(side).getByRole('button', { name: 'Tuesday, December 15, 2026' });
    await waitFor(() => expect(busy.querySelector('.kit-day-mark')).not.toBeNull());
    expect(free.querySelector('.kit-day-mark')).toBeNull();
    fireEvent.click(within(side).getByRole('button', { name: 'Monday, December 21, 2026' }));
    expect(lastUrl()).toBe('/calendar?view=week&date=2026-12-21');
  });

  it('shows week numbers when they are on', async () => {
    await setting('calendar.weekNumbers', true);
    const { view } = await show(WEEK);
    await screen.findByRole('button', { name: /^Design review,/ });
    expect(view.container.querySelector('.cal-tg-corner .cal-weekno')?.textContent).toMatch(/^W5[01]$/);
  });

  it('swipes to the next week on a touch screen', async () => {
    const { view } = await show(WEEK);
    await screen.findByRole('button', { name: /^Design review,/ });
    const area = view.container.querySelector<HTMLElement>('.cal-views')!;
    vi.spyOn(area, 'clientWidth', 'get').mockReturnValue(400);
    fireEvent.pointerDown(area, { pointerType: 'touch', button: 0, pointerId: 1, clientX: 350, clientY: 200 });
    fireEvent.pointerMove(area, { pointerType: 'touch', pointerId: 1, clientX: 250, clientY: 202 });
    fireEvent.pointerMove(area, { pointerType: 'touch', pointerId: 1, clientX: 100, clientY: 204 });
    fireEvent.pointerUp(area, { pointerType: 'touch', pointerId: 1, clientX: 100, clientY: 204 });
    await waitFor(() => expect(lastUrl()).toBe('/calendar?view=week&date=2026-12-23'));
  });
});

describe('the time grid', () => {
  beforeEach(() => {
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
  });
  afterEach(() => {
    stopEngine();
    for (const key of changed) void setSetting(key, undefined);
    changed.clear();
    vi.restoreAllMocks();
  });

  it("draws the now line in today's column", async () => {
    const { view } = await show({ view: 'week' });
    await waitFor(() => expect(view.container.querySelector('.cal-col[data-today] .cal-now')).not.toBeNull());
    expect(view.container.querySelectorAll('.cal-now')).toHaveLength(1);
    expect(within(view.container.querySelector<HTMLElement>('.cal-now')!).getByText('Now')).toBeTruthy();
  });

  it('keeps all-day events in their own lane', async () => {
    await show(WEEK);
    const lane = await screen.findByRole('group', { name: 'All day' });
    expect(await within(lane).findByRole('button', { name: /^Send the invoice,/ })).toBeTruthy();
    expect(within(lane).queryByRole('button', { name: /^Design review,/ })).toBeNull();
  });

  it('puts overlapping events side by side', async () => {
    await show(WEEK, (server) => {
      server.put('CalendarEvent', [{ id: 'e5', '@type': 'Event', uid: 'e5@test', calendarIds: { cal1: true }, title: 'Lunch', start: '2026-12-16T10:30:00', timeZone: 'UTC', duration: 'PT1H' }]);
    });
    const review = (await screen.findAllByRole('button', { name: /^Design review,/ }))[0]!;
    const lunch = (await screen.findAllByRole('button', { name: /^Lunch,/ }))[0]!;
    expect(review.style.width).toBe('calc(50% - 3px)');
    expect(lunch.style.width).toBe('calc(50% - 3px)');
    expect(review.getAttribute('style')).not.toBe(lunch.getAttribute('style'));
  });

  it('says how many events are above and below the hours in view', async () => {
    const { view } = await show(WEEK);
    await screen.findByRole('button', { name: /^Design review,/ });
    // A 1440px grid (a pixel a minute) scrolled to 10:00, 200px tall, the all-day lane 40px.
    const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 700, width: 700, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('cal-tg-body')) return rect(-560, 880);
      if (this.classList.contains('cal-tg-scroll')) return rect(0, 200);
      if (this.classList.contains('cal-tg-allday')) return rect(0, 40);
      return rect(0, 0);
    });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('cal-tg-body') ? 1440 : 0;
    });
    fireEvent.scroll(view.container.querySelector('.cal-tg-scroll')!);
    // Monday's standup (9:00) is above; Thursday's budget sync (14:00) below.
    expect(await screen.findByRole('button', { name: '1 earlier' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '1 later' })).toBeTruthy();
  });

  it('previews an event after hovering it with a mouse', async () => {
    await show(WEEK);
    const block = (await screen.findAllByRole('button', { name: /^Design review,/ }))[0]!;
    fireEvent.pointerEnter(block, { pointerType: 'mouse', buttons: 0 });
    const preview = await screen.findByRole('tooltip');
    expect(within(preview).getByText('Design review')).toBeTruthy();
    fireEvent.pointerLeave(block);
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  });
});

describe('status styling', () => {
  beforeEach(() => {
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
  });
  afterEach(() => {
    stopEngine();
    for (const key of changed) void setSetting(key, undefined);
    changed.clear();
  });

  // calendar.css styles each mark: struck through, hatched, dashed.
  it('marks cancelled, declined, unanswered and tentative events', async () => {
    await setting('calendar.showDeclined', true);
    const invite = (status: string) => ({
      organizerCalendarAddress: 'mailto:ben@example.com',
      participants: {
        ben: person('ben@example.com', { name: 'Ben', roles: { owner: true, attendee: true }, participationStatus: 'accepted' }),
        ana: person('ana@example.com', { name: 'Ana', roles: { attendee: true }, participationStatus: status }),
      },
    });
    await show(WEEK, (server) => {
      server.put('CalendarEvent', [
        { id: 'c1', '@type': 'Event', uid: 'c1@test', calendarIds: { cal1: true }, title: 'Called off', start: '2026-12-15T12:00:00', timeZone: 'UTC', duration: 'PT1H', status: 'cancelled' },
        { id: 'd1', '@type': 'Event', uid: 'd1@test', calendarIds: { cal1: true }, title: 'Said no', start: '2026-12-15T15:00:00', timeZone: 'UTC', duration: 'PT1H', ...invite('declined') },
        { id: 't1', '@type': 'Event', uid: 't1@test', calendarIds: { cal1: true }, title: 'Said maybe', start: '2026-12-16T15:00:00', timeZone: 'UTC', duration: 'PT1H', ...invite('tentative') },
      ]);
    });
    const first = async (title: string) => (await screen.findAllByRole('button', { name: new RegExp(`^${title},`) }))[0]!;
    expect((await first('Called off')).getAttribute('data-status')).toBe('cancelled');
    expect((await first('Said no')).getAttribute('data-answer')).toBe('declined');
    expect((await first('Said maybe')).getAttribute('data-answer')).toBe('tentative');
    expect(blocks('Budget sync')[0]!.getAttribute('data-answer')).toBe('needs-action');
    expect((await first('Called off')).getAttribute('aria-label')).toMatch(/Cancelled/);
  });
});

describe('a second time zone', () => {
  afterEach(() => {
    stopEngine();
    for (const key of changed) void setSetting(key, undefined);
    changed.clear();
  });

  it('labels the hours in both zones', async () => {
    await setting('calendar.zone', 'UTC');
    await setting('calendar.secondZone', 'Asia/Kolkata');
    const { view } = await show(WEEK);
    await screen.findByRole('button', { name: /^Design review,/ });
    expect(view.container.querySelector('.cal-tg')?.hasAttribute('data-second')).toBe(true);
    const zones = view.container.querySelector('.cal-tg-zones')?.textContent ?? '';
    expect(zones).toContain('GMT+05:30');
    expect(zones).toContain('GMT');
    // 9:00 UTC is 2:30 PM in India.
    const hours = [...view.container.querySelectorAll('.cal-tg-hours, .cal-tg-gutter')].map((el) => el.textContent ?? '').join(' ');
    expect(hours).toMatch(/2:30\s?PM/);
  });
});

describe('printing', () => {
  afterEach(() => {
    stopEngine();
    vi.unstubAllGlobals();
  });

  it('prints the days shown as a plain list', async () => {
    const print = vi.fn();
    vi.stubGlobal('print', print);
    await show(WEEK);
    await screen.findByRole('button', { name: /^Design review,/ });
    fireEvent.click(screen.getByRole('button', { name: 'Print' }));
    const sheet = await waitFor(() => {
      const found = document.body.querySelector<HTMLElement>('.cal-print');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(within(sheet).getByRole('heading', { level: 1 })).toBeTruthy();
    expect(within(sheet).getByText('Design review')).toBeTruthy();
    // Cancelled events and other days stay off the paper; the copy of a list item is on it.
    expect(within(sheet).getByText('Send the invoice')).toBeTruthy();
    await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
    globalThis.dispatchEvent(new Event('afterprint'));
    await waitFor(() => expect(document.body.querySelector('.cal-print')).toBeNull());
  });
});
