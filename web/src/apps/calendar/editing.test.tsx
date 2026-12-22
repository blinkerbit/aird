// Changing the calendar, against the engine and a fake JMAP server: new events
// (quick form, the slot's menu, double click, drag), the full editor, the event
// card and its menu, moving and resizing with Undo, edit rights, custom
// repeats, Aird Meet links, guests and contact groups, and answering invitations.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import type { ComponentType } from 'preact';
import { useState } from 'preact/hooks';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests drive the engine against FakeJmap (engine/testing/index.ts); the rule lacks the test exception for sections
import { FakeJmap, startTestEngine } from '@engine/testing';
import { toasts } from '@kit/toast';
import { canEdit, canMove } from './context';
import { airdMeetSlug, meetMissing, meetOrigin } from './meet';
import type { CalendarInfo } from './context';
import type { GuestDraft } from './draft';
import { callsOf, nav, person, renderScreen, RIGHTS, seedCalendar, warmUp } from './fixtures';
import { snapMinutes } from './model/layout';
import { buildOccurrences } from './model/occurrences';
import type { CalendarEvent, RecurrenceRule } from './model/types';
import type { GuestFieldProps } from './pickers/GuestField';
import type { RepeatPickerProps } from './pickers/RepeatPicker';

vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));

const WEEK = { view: 'week', date: '2026-12-16' };
/** Settings a test changed, put back afterwards (they live in memory for the whole file). */
const changed = new Set<string>();

// '@shell' (and the pickers, which import it) load lazily, and only after the
// screen (warmUp below): loading it first leaves the screen with the unmocked
// module (navigate not recorded, nobody signed in).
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

/** An event's block in the grid: its name starts with the title, then the time. */
const block = (title: string) => screen.findByRole('button', { name: new RegExp(`^${title},`) });
const eventTitled = (server: FakeJmap, title: string) => server.all('CalendarEvent').find((event) => event.title === title);

/** ana organises it and ben is invited: Tue 15 Dec 2026, 13:00–14:00 UTC. */
const MEETING = {
  id: 'e5',
  '@type': 'Event',
  uid: 'e5@test',
  calendarIds: { cal1: true },
  title: 'Roadmap',
  start: '2026-12-15T13:00:00',
  timeZone: 'UTC',
  duration: 'PT1H',
  organizerCalendarAddress: 'mailto:ana@example.com',
  participants: {
    ana: person('ana@example.com', { name: 'Ana', roles: { owner: true, attendee: true }, participationStatus: 'accepted' }),
    ben: person('ben@example.com', { name: 'Ben', roles: { attendee: true }, participationStatus: 'needs-action', expectReply: true }),
  },
};

/** happy-dom lays nothing out: a grid a pixel a minute tall, its day columns 100 px wide side by side. */
function layOutGrid(): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: HTMLElement) {
    if (this.classList.contains('cal-tg-body')) return new DOMRect(0, 0, 700, 1440);
    if (this.classList.contains('cal-col')) {
      const columns = [...(this.parentElement?.children ?? [])].filter((el) => el.classList.contains('cal-col'));
      return new DOMRect(columns.indexOf(this) * 100, 0, 100, 1440);
    }
    return new DOMRect(0, 0, 0, 0);
  });
}

/** Column x for a weekday in the Monday-first week shown. */
const MON = 50;
const TUE = 150;
const WED = 250;
const THU = 350;

const mouse = (x: number, y: number) => ({ pointerType: 'mouse', button: 0, clientX: x, clientY: y });

/** Press at y, drag to y2 in the same column, release. */
function drag(el: Element, x: number, y: number, y2: number): void {
  fireEvent.pointerDown(el, mouse(x, y));
  fireEvent.pointerMove(window, mouse(x, y2));
  fireEvent.pointerUp(window, mouse(x, y2));
}

const gridBody = (container: Element) => {
  const body = container.querySelector('.cal-tg-body');
  if (!body) throw new Error('no time grid');
  return body;
};

beforeAll(warmUp, 30_000);

beforeEach(async () => {
  nav.to = null;
  nav.urls = [];
  toasts.value = [];
  await setting('calendar.weekStart', 1);
  await setting('calendar.zone', 'UTC');
});

afterEach(() => {
  vi.useRealTimers();
  stopEngine();
  for (const key of changed) void setSetting(key, undefined);
  changed.clear();
  vi.restoreAllMocks();
});

describe('creating events', () => {
  it('saves an all-day event from the all-day lane through the quick form', async () => {
    const { server } = await show(WEEK);
    await block('Design review');
    fireEvent.click(screen.getByRole('button', { name: /^New all-day event on Wednesday, December 16/ }));
    const quick = await screen.findByRole('dialog', { name: 'New event' });
    const title = within(quick).getByRole('textbox', { name: 'Title' });
    fireEvent.input(title, { target: { value: 'Offsite' } });
    // Enter in the title submits the form.
    fireEvent.submit(title.closest('form')!);
    await waitFor(() => expect(eventTitled(server, 'Offsite')).toBeTruthy());
    expect(eventTitled(server, 'Offsite')).toMatchObject({ calendarIds: { cal1: true }, showWithoutTime: true, start: '2026-12-16T00:00:00', duration: 'P1D' });
    expect(await screen.findByText('Event saved.')).toBeTruthy();
  });

  it("offers new, full, all-day and out-of-office in an empty slot's menu, and marks the day out of office", async () => {
    layOutGrid();
    const { server, view } = await show(WEEK);
    await block('Design review');
    fireEvent.contextMenu(gridBody(view.container), { clientX: WED, clientY: 14 * 60 });
    const menu = await screen.findByRole('menu', { name: 'New event' });
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'New event here',
      'New event with all details',
      'New all-day event',
      'Mark out of office',
      'Show this day',
    ]);
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Mark out of office' }));
    const editor = await screen.findByRole('dialog', { name: 'New event' });
    expect(within(editor).getByLabelText<HTMLInputElement>('Title').value).toBe('Out of office');
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(eventTitled(server, 'Out of office')).toBeTruthy());
    expect(eventTitled(server, 'Out of office')).toMatchObject({ start: '2026-12-16T00:00:00', showWithoutTime: true, freeBusyStatus: 'busy', keywords: { 'out-of-office': true } });
  });

  it('opens the full editor at a double-clicked time, on the quarter hour', async () => {
    layOutGrid();
    const { server, view } = await show(WEEK);
    await block('Design review');
    // 14:07 rounds down to 14:00.
    fireEvent.dblClick(gridBody(view.container), { clientX: WED, clientY: 14 * 60 + 7 });
    const editor = await screen.findByRole('dialog', { name: 'New event' });
    fireEvent.input(within(editor).getByLabelText('Title'), { target: { value: 'Review' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(eventTitled(server, 'Review')).toBeTruthy());
    expect(eventTitled(server, 'Review')).toMatchObject({ start: '2026-12-16T14:00:00', duration: 'PT1H' });
  });

  it('makes an event of a dragged stretch, in quarter hours', async () => {
    layOutGrid();
    const { server, view } = await show(WEEK);
    await block('Design review');
    // From 12:00 down to 13:40: the slot runs to the end of the 13:30 quarter.
    drag(gridBody(view.container), WED, 12 * 60, 13 * 60 + 40);
    const quick = await screen.findByRole('dialog', { name: 'New event' });
    const title = within(quick).getByRole('textbox', { name: 'Title' });
    fireEvent.input(title, { target: { value: 'Lunch talk' } });
    fireEvent.submit(title.closest('form')!);
    await waitFor(() => expect(eventTitled(server, 'Lunch talk')).toBeTruthy());
    expect(eventTitled(server, 'Lunch talk')).toMatchObject({ start: '2026-12-16T12:00:00', duration: 'PT1H45M' });
    // Moves and resizes snap to the nearest quarter hour.
    expect([snapMinutes(607), snapMinutes(608)]).toEqual([600, 615]);
  });
});

describe('the editor', () => {
  it('saves the place, notes, busy or free, privacy and a reminder of an event', async () => {
    const { server } = await show({ account: 'a1', event: 'e1' });
    const card = await screen.findByRole('article', { name: 'Design review' });
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    const editor = await screen.findByRole('dialog', { name: 'Edit event' });
    fireEvent.input(within(editor).getByLabelText('Location'), { target: { value: 'Room 4' } });
    fireEvent.input(within(editor).getByLabelText('Description'), { target: { value: 'Bring the mock-ups' } });
    fireEvent.click(within(editor).getByRole('button', { name: /^10 min/ }));
    fireEvent.click(within(editor).getByRole('button', { name: 'More options' }));
    fireEvent.change(within(editor).getByLabelText('Show me as'), { target: { value: 'free' } });
    fireEvent.change(within(editor).getByLabelText('Who can see the details'), { target: { value: 'private' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(server.get('CalendarEvent', 'e1')?.description).toBe('Bring the mock-ups'));
    const saved = server.get('CalendarEvent', 'e1') as CalendarEvent & Record<string, unknown>;
    expect(Object.values(saved.locations ?? {}).map((place) => place.name)).toEqual(['Room 4']);
    expect(saved).toMatchObject({ freeBusyStatus: 'free', privacy: 'private', start: '2026-12-16T10:00:00' });
    expect(Object.values(saved.alerts ?? {})).toEqual([{ '@type': 'Alert', action: 'display', trigger: { '@type': 'OffsetTrigger', offset: '-PT10M', relativeTo: 'start' } }]);
    expect(await screen.findByText('Event saved.')).toBeTruthy();
  });

  it('takes a typed start time, keeps the length, and warns about an overlap', async () => {
    const { server } = await show(WEEK);
    await block('Design review');
    fireEvent.click(screen.getAllByRole('button', { name: 'New event' })[0]!);
    const editor = await screen.findByRole('dialog', { name: 'New event' });
    // 9:00–10:00 on the day shown: clear of Design review (10:00–11:00).
    expect(within(editor).queryByText(/^Overlaps with/)).toBeNull();
    const start = within(editor).getByRole('combobox', { name: 'Start time' });
    fireEvent.focus(start);
    fireEvent.input(start, { target: { value: '10.30' } });
    fireEvent.blur(start);
    expect(await within(editor).findByText('Overlaps with Design review')).toBeTruthy();
    fireEvent.input(within(editor).getByLabelText('Title'), { target: { value: 'Clash' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(eventTitled(server, 'Clash')).toBeTruthy());
    expect(eventTitled(server, 'Clash')).toMatchObject({ start: '2026-12-16T10:30:00', duration: 'PT1H', timeZone: 'UTC' });
  });
});

describe('the event card', () => {
  it('shows where it is with a map link, and Join for its meeting link', async () => {
    await show({ account: 'a1', event: 'e1' }, (server) => {
      server.patch('CalendarEvent', 'e1', {
        locations: { l1: { '@type': 'Location', name: 'Room 4, 12 MG Road, Bengaluru' } },
        virtualLocations: { v1: { '@type': 'VirtualLocation', uri: 'https://meet.example.com/abc-defg' } },
      });
    });
    const card = await screen.findByRole('article', { name: 'Design review' });
    expect(within(card).getByRole('link', { name: 'Join' }).getAttribute('href')).toBe('https://meet.example.com/abc-defg');
    expect(within(card).getByText('Room 4, 12 MG Road, Bengaluru')).toBeTruthy();
    expect(within(card).getByRole('link', { name: 'Map' }).getAttribute('href')).toBe('https://www.openstreetmap.org/search?query=Room%204%2C%2012%20MG%20Road%2C%20Bengaluru');
  });

  it('copies its link, exports it, copies it to another calendar and duplicates it from its menu', async () => {
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const blobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      blobs.push(blob as Blob);
      return 'blob:test';
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const { server } = await show({ account: 'a1', event: 'e1' }, (fake) => {
      fake.put('Calendar', [{ id: 'cal2', name: 'Work', isSubscribed: true, isVisible: true, sortOrder: 1, myRights: RIGHTS }]);
    });
    const card = await screen.findByRole('article', { name: 'Design review' });
    const openMenu = async () => {
      fireEvent.click(within(card).getByRole('button', { name: 'More actions' }));
      return screen.findByRole('menu');
    };

    let menu = await openMenu();
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Duplicate', 'Copy to', 'Export as .ics', 'Copy link', 'Print']);
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Copy link' }));
    await waitFor(() => expect(write).toHaveBeenCalled());
    expect(String(write.mock.calls[0]?.[0])).toMatch(/\/calendar\?account=a1&event=e1$/);
    expect(await screen.findByText('Link copied.')).toBeTruthy();

    menu = await openMenu();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Export as .ics' }));
    expect(blobs).toHaveLength(1);
    const ics = await blobs[0]!.text();
    expect(ics).toContain('BEGIN:VCALENDAR');
    expect(ics).toContain('SUMMARY:Design review');

    menu = await openMenu();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Copy to' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Work' }));
    await waitFor(() => expect(server.all('CalendarEvent').some((event) => event.title === 'Design review' && (event.calendarIds as Record<string, boolean>).cal2)).toBe(true));
    expect(await screen.findByText('Event copied.')).toBeTruthy();

    menu = await openMenu();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Duplicate' }));
    const editor = await screen.findByRole('dialog', { name: 'New event' });
    expect(within(editor).getByLabelText<HTMLInputElement>('Title').value).toBe('Design review');
  });

  it('deletes a plain event at once, and Undo brings it back', async () => {
    const { server } = await show(WEEK);
    fireEvent.click(await block('Design review'));
    const card = await screen.findByRole('article', { name: 'Design review' });
    fireEvent.click(within(card).getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('Event deleted.')).toBeTruthy();
    // It leaves the calendar at once; the server hears of it only once Undo has had its chance.
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Design review,/ })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Undone.')).toBeTruthy();
    await block('Design review');
    expect(server.get('CalendarEvent', 'e1')).toMatchObject({ title: 'Design review', start: '2026-12-16T10:00:00', duration: 'PT1H' });
  });

  it('asks which events before deleting from a repeat', async () => {
    // The link opens the next one from now: keep "now" before the seeded week.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T08:00:00Z') });
    // The link opens the next Standup: Monday 14 December.
    const { server } = await show({ account: 'a1', event: 'e2' });
    const card = await screen.findByRole('article', { name: 'Standup' });
    fireEvent.click(within(card).getByRole('button', { name: 'Delete' }));
    const ask = await screen.findByRole('dialog', { name: 'Delete which events?' });
    const choices = within(ask).getByRole('group', { name: 'Delete which events?' });
    expect(within(choices).getAllByRole('button').map((button) => button.textContent)).toEqual(['This event', 'This and following events', 'All events in the series']);
    expect(server.get('CalendarEvent', 'e2')?.recurrenceOverrides).toBeFalsy();
    fireEvent.click(within(ask).getByRole('button', { name: 'This event' }));
    await waitFor(() => expect(server.get('CalendarEvent', 'e2')?.recurrenceOverrides).toEqual({ '2026-12-14T09:00:00': { excluded: true } }));
  });
});

describe('moving and resizing', () => {
  it('moves an event by dragging it, and Undo puts it back', async () => {
    layOutGrid();
    const { server } = await show(WEEK);
    drag(await block('Design review'), WED, 10 * 60, 11 * 60);
    await waitFor(() => expect(server.get('CalendarEvent', 'e1')?.start).toBe('2026-12-16T11:00:00'));
    expect(await screen.findByText('Event moved.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(server.get('CalendarEvent', 'e1')?.start).toBe('2026-12-16T10:00:00'));
  });

  it('moves an event to another day', async () => {
    layOutGrid();
    const { server } = await show(WEEK);
    const target = await block('Design review');
    fireEvent.pointerDown(target, mouse(WED, 10 * 60));
    fireEvent.pointerMove(window, mouse(MON, 10 * 60));
    fireEvent.pointerUp(window, mouse(MON, 10 * 60));
    await waitFor(() => expect(server.get('CalendarEvent', 'e1')?.start).toBe('2026-12-14T10:00:00'));
  });

  it('changes the length by dragging the bottom edge', async () => {
    layOutGrid();
    const { server } = await show(WEEK);
    const edge = (await block('Design review')).querySelector('.cal-ev-resize');
    if (!edge) throw new Error('no resize edge');
    drag(edge, WED, 11 * 60, 11 * 60 + 30);
    await waitFor(() => expect(server.get('CalendarEvent', 'e1')?.duration).toBe('PT1H30M'));
    expect(server.get('CalendarEvent', 'e1')?.start).toBe('2026-12-16T10:00:00');
  });

  it('asks before moving a meeting with guests, and tells them', async () => {
    layOutGrid();
    const { server } = await show(WEEK, (fake) => fake.put('CalendarEvent', [MEETING]));
    drag(await block('Roadmap'), TUE, 13 * 60, 14 * 60);
    const ask = await screen.findByRole('dialog', { name: 'Tell the guests about the change?' });
    expect(server.get('CalendarEvent', 'e5')?.start).toBe('2026-12-15T13:00:00');
    fireEvent.click(within(ask).getByRole('button', { name: 'Send an update' }));
    await waitFor(() => expect(server.get('CalendarEvent', 'e5')?.start).toBe('2026-12-15T14:00:00'));
    const sent = callsOf(server, 'CalendarEvent/set').map(([, args]) => args).find((args) => (args.update as Record<string, unknown> | undefined)?.e5);
    expect(sent?.sendSchedulingMessages).toBe(true);
  });
});

describe('edit rights', () => {
  const ME = new Set(['ana@example.com']);
  const occurrenceOf = (fields: Partial<CalendarEvent>, status?: string) =>
    buildOccurrences(
      [{ account: 'a1', events: [{ id: 'x', '@type': 'Event', uid: 'x@test', calendarIds: { c1: true }, start: '2026-12-16T10:00:00', timeZone: 'UTC', duration: 'PT1H', ...(status ? { status } : {}), ...fields } as CalendarEvent] }],
      { from: Date.UTC(2026, 11, 14), to: Date.UTC(2026, 11, 21), zone: 'UTC', hidden: new Set(), tone: () => 'blue', mine: ME },
    )[0]!;
  const info = (writeAll: boolean, writeOwn: boolean): CalendarInfo => ({
    key: 'a1/c1',
    account: 'a1',
    accountName: 'Ana',
    shared: false,
    calendar: { id: 'c1', name: 'Personal' },
    name: 'Personal',
    tone: 'blue',
    visible: true,
    writeAll,
    writeOwn,
    mayRsvp: true,
  });
  const invitation = {
    organizerCalendarAddress: 'mailto:ben@example.com',
    participants: { ben: person('ben@example.com', { roles: { owner: true } }), ana: person('ana@example.com', { roles: { attendee: true } }) },
  } as Partial<CalendarEvent>;
  const meeting = {
    organizerCalendarAddress: 'mailto:ana@example.com',
    participants: { ana: person('ana@example.com', { roles: { owner: true } }), ben: person('ben@example.com', { roles: { attendee: true } }) },
  } as Partial<CalendarEvent>;

  it('follows the calendar: write all, write own (mine and what I organise), never a copy of an Aird item', () => {
    const plain = occurrenceOf({});
    expect([canEdit(plain, info(true, true), ME), canEdit(plain, info(false, true), ME), canEdit(plain, info(false, false), ME)]).toEqual([true, true, false]);
    expect(canEdit(occurrenceOf(meeting), info(false, true), ME)).toBe(true);
    expect(canEdit(occurrenceOf(invitation), info(false, true), ME)).toBe(false);
    expect(canEdit(occurrenceOf(invitation), info(true, true), ME)).toBe(true);
    expect(canEdit(occurrenceOf({ uid: 'aird-list-abcdefghijklmnop-ana@example.com' }), info(true, true), ME)).toBe(false);
    expect(canEdit(plain, undefined, ME)).toBe(false);
    // A cancelled event can still be edited, but not dragged.
    const cancelled = occurrenceOf({}, 'cancelled');
    expect([canEdit(cancelled, info(true, true), ME), canMove(cancelled, info(true, true), ME), canMove(plain, info(true, true), ME)]).toEqual([true, false, true]);
  });

  it("doesn't let me edit, delete or drag an event on a calendar shared with me to read", async () => {
    const READ_ONLY = { ...RIGHTS, mayWriteAll: false, mayWriteOwn: false, mayUpdatePrivate: false, mayDelete: false, mayShare: false };
    layOutGrid();
    const { server } = await show(WEEK, (fake) => {
      fake.put('Calendar', [{ id: 'cal2', name: 'Team', isSubscribed: true, isVisible: true, sortOrder: 1, myRights: READ_ONLY }]);
      fake.put('CalendarEvent', [{ id: 'e6', '@type': 'Event', uid: 'e6@test', calendarIds: { cal2: true }, title: 'Team lunch', start: '2026-12-17T12:00:00', timeZone: 'UTC', duration: 'PT1H' }]);
    });
    const lunch = await block('Team lunch');
    expect(lunch.querySelector('.cal-ev-resize')).toBeNull();
    drag(lunch, THU, 12 * 60, 14 * 60);
    fireEvent.click(lunch);
    const card = await screen.findByRole('article', { name: 'Team lunch' });
    expect(within(card).queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(within(card).queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(callsOf(server, 'CalendarEvent/set')).toEqual([]);
    expect(server.get('CalendarEvent', 'e6')?.start).toBe('2026-12-17T12:00:00');
  });
});

describe('custom repeats', () => {
  function RepeatHarness({ Picker, onRules }: Readonly<{ Picker: ComponentType<RepeatPickerProps>; onRules: (rules: readonly RecurrenceRule[]) => void }>) {
    const [rules, setRules] = useState<RecurrenceRule[]>([]);
    return (
      <Picker
        rules={rules}
        start={{ year: 2026, month: 12, day: 16 }}
        startLocal="2026-12-16T10:00:00"
        weekStart={1}
        onChange={(next) => {
          setRules(next);
          onRules(next);
        }}
      />
    );
  }

  it('makes "every 2 weeks on Monday and Wednesday" from Custom…, and says so', async () => {
    const { RepeatPicker } = await import('./pickers/RepeatPicker');
    let rules: readonly RecurrenceRule[] = [];
    render(<RepeatHarness Picker={RepeatPicker} onRules={(next) => (rules = next)} />);
    fireEvent.change(screen.getByLabelText('Repeat'), { target: { value: 'custom' } });
    // The custom rule opens on the start's weekday, every week.
    const wednesday = await screen.findByRole('button', { name: 'Wed' });
    expect(wednesday.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByLabelText<HTMLSelectElement>('Repeat').value).toBe('custom');
    fireEvent.input(screen.getByLabelText('Every'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mon' }));
    await waitFor(() => expect(rules[0]).toEqual({ '@type': 'RecurrenceRule', frequency: 'weekly', interval: 2, byDay: [{ '@type': 'NDay', day: 'mo' }, { '@type': 'NDay', day: 'we' }] }));
    expect(screen.getByText('Every 2 weeks on Monday and Wednesday')).toBeTruthy();
  });

  it('ends after a number of times', async () => {
    const { RepeatPicker } = await import('./pickers/RepeatPicker');
    let rules: readonly RecurrenceRule[] = [];
    render(<RepeatHarness Picker={RepeatPicker} onRules={(next) => (rules = next)} />);
    fireEvent.change(screen.getByLabelText('Repeat'), { target: { value: 'daily' } });
    expect(rules[0]).toEqual({ '@type': 'RecurrenceRule', frequency: 'daily' });
    fireEvent.change(screen.getByLabelText('Repeat'), { target: { value: 'custom' } });
    fireEvent.click(await screen.findByRole('radio', { name: 'After a number of times' }));
    await waitFor(() => expect(rules[0]).toMatchObject({ frequency: 'daily', count: 10 }));
    expect(screen.getByText('Every day, 10 times')).toBeTruthy();
  });
});

describe('Aird Meet', () => {
  /** ana's meeting room, as POST /api/meet answers for a calendar event. */
  const ROOM = { id: 'm1', slug: 'kickoff-dec16-x1', join_path: '/meet/kickoff-dec16-x1', kind: 'scheduled', state: 'upcoming' };
  const roomLink = () => `${location.origin}/meet/kickoff-dec16-x1`;

  /** The Meet server: rooms made and syncs asked for. */
  function meetServer(server: FakeJmap, room: () => unknown = () => ROOM) {
    const made: unknown[] = [];
    const syncs: unknown[] = [];
    server.route('POST', '/api/meet', ({ body }) => {
      made.push(body);
      return room();
    });
    server.route('POST', '/api/meet/sync', ({ body }) => {
      syncs.push(body);
      return { ok: true, meeting: null };
    });
    return { made, syncs };
  }

  /** An HTTP refusal, FakeJmap's way. */
  const refuse = (status: number, reply: object): never => {
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- FakeJmap's way to answer with an error
    throw new Response(JSON.stringify(reply), { status, headers: { 'Content-Type': 'application/json' } });
  };

  /** Design review with an Aird Meet link in it. */
  const withRoom = (server: FakeJmap) => server.patch('CalendarEvent', 'e1', { virtualLocations: { v1: { '@type': 'VirtualLocation', uri: roomLink() } } });

  beforeEach(() => {
    meetMissing.value = false;
  });

  it('adds an Aird Meet link to a new event, and ties the meeting to the event once it is saved', async () => {
    let meet!: ReturnType<typeof meetServer>;
    const { server } = await show(WEEK, (fake) => {
      meet = meetServer(fake);
    });
    await block('Design review');
    fireEvent.click(screen.getAllByRole('button', { name: 'New event' })[0]!);
    const editor = await screen.findByRole('dialog', { name: 'New event' });
    fireEvent.input(within(editor).getByLabelText('Title'), { target: { value: 'Kickoff' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Add Aird Meet' }));
    await waitFor(() => expect(within(editor).getByLabelText<HTMLInputElement>('Meeting link').value).toBe(roomLink()));
    // The room is for the event's time; the button goes once the link is one.
    expect(meet.made).toEqual([{ title: 'Kickoff', visibility: 'public', starts_at: '2026-12-16T09:00:00.000Z', ends_at: '2026-12-16T10:00:00.000Z', for_calendar: true }]);
    expect(within(editor).queryByRole('button', { name: 'Add Aird Meet' })).toBeNull();
    expect(within(editor).getByText('Aird Meet link added. Guests can join from the event.')).toBeTruthy();
    expect(meet.syncs).toEqual([]);

    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(eventTitled(server, 'Kickoff')).toBeTruthy());
    const saved = eventTitled(server, 'Kickoff') as CalendarEvent & Record<string, unknown>;
    expect(Object.values(saved.virtualLocations ?? {}).map((place) => place.uri)).toEqual([roomLink()]);
    await waitFor(() => expect(meet.syncs).toEqual([{ slug: 'kickoff-dec16-x1', uid: saved.uid }]));
  });

  it('names the room "Meeting" when the event has no title yet, and says when it could not be made', async () => {
    let meet!: ReturnType<typeof meetServer>;
    let fail = true;
    await show(WEEK, (fake) => {
      meet = meetServer(fake, () => {
        return fail ? refuse(500, { error: 'Database locked' }) : ROOM;
      });
    });
    await block('Design review');
    fireEvent.click(screen.getAllByRole('button', { name: 'New event' })[0]!);
    const editor = await screen.findByRole('dialog', { name: 'New event' });
    fireEvent.click(within(editor).getByRole('button', { name: 'Add Aird Meet' }));
    await waitFor(() => expect(toasts.value.at(-1)).toMatchObject({ tone: 'error', message: expect.stringMatching(/^Couldn't add an Aird Meet link\./) as unknown }));
    expect(within(editor).getByLabelText<HTMLInputElement>('Meeting link').value).toBe('');
    // Still offered: it may work next time.
    fail = false;
    fireEvent.click(await within(editor).findByRole('button', { name: 'Add Aird Meet' }));
    await waitFor(() => expect(within(editor).getByLabelText<HTMLInputElement>('Meeting link').value).toBe(roomLink()));
    expect(meet.made.map((body) => (body as { title: string }).title)).toEqual(['Meeting', 'Meeting']);
  });

  it('stops offering it when Meet is not there for this person (403)', async () => {
    await show(WEEK, (fake) => {
      meetServer(fake, () => refuse(403, { error: 'Forbidden' }));
    });
    await block('Design review');
    fireEvent.click(screen.getAllByRole('button', { name: 'New event' })[0]!);
    const editor = await screen.findByRole('dialog', { name: 'New event' });
    fireEvent.click(within(editor).getByRole('button', { name: 'Add Aird Meet' }));
    expect(await screen.findByText("Aird Meet isn't available for your account.")).toBeTruthy();
    await waitFor(() => expect(within(editor).queryByRole('button', { name: 'Add Aird Meet' })).toBeNull());
    expect(meetMissing.value).toBe(true);
  });

  it('is not offered for an event whose link already is one, and saving it lines the meeting up with the event', async () => {
    let meet!: ReturnType<typeof meetServer>;
    const { server } = await show({ account: 'a1', event: 'e1' }, (fake) => {
      meet = meetServer(fake);
      withRoom(fake);
    });
    const card = await screen.findByRole('article', { name: 'Design review' });
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    const editor = await screen.findByRole('dialog', { name: 'Edit event' });
    expect(within(editor).getByLabelText<HTMLInputElement>('Meeting link').value).toBe(roomLink());
    expect(within(editor).queryByRole('button', { name: 'Add Aird Meet' })).toBeNull();
    fireEvent.input(within(editor).getByLabelText('Title'), { target: { value: 'Design review (moved)' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(server.get('CalendarEvent', 'e1')?.title).toBe('Design review (moved)'));
    await waitFor(() => expect(meet.syncs).toEqual([{ slug: 'kickoff-dec16-x1', uid: 'e1@test' }]));
    expect(meet.made).toEqual([]);
  });

  it('logs a failed sync and shows nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await show({ account: 'a1', event: 'e1' }, (fake) => {
      withRoom(fake);
      fake.route('POST', '/api/meet/sync', () => refuse(500, { error: 'Database locked' }));
    });
    const card = await screen.findByRole('article', { name: 'Design review' });
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    const editor = await screen.findByRole('dialog', { name: 'Edit event' });
    fireEvent.input(within(editor).getByLabelText('Title'), { target: { value: 'Renamed' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('Aird Meet'), expect.anything()));
    expect(toasts.value.filter((item) => item.tone === 'error')).toEqual([]);
  });

  it('lines the meeting up with the event once a delete of it is sent, so the meeting goes too', async () => {
    let meet!: ReturnType<typeof meetServer>;
    const { server } = await show({ account: 'a1', event: 'e1' }, (fake) => {
      meet = meetServer(fake);
      withRoom(fake);
    });
    const card = await screen.findByRole('article', { name: 'Design review' });
    fireEvent.click(within(card).getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('Event deleted.')).toBeTruthy();
    // Not while Undo can still cancel it.
    expect(meet.syncs).toEqual([]);
    // Sent once Undo's chance has passed (up to 8 s).
    await waitFor(() => expect(server.get('CalendarEvent', 'e1')).toBeUndefined(), { timeout: 12_000 });
    await waitFor(() => expect(meet.syncs).toEqual([{ slug: 'kickoff-dec16-x1', uid: 'e1@test' }]));
  });

  it('asks nothing of Meet when a delete is undone', async () => {
    let meet!: ReturnType<typeof meetServer>;
    await show(WEEK, (fake) => {
      meet = meetServer(fake);
      withRoom(fake);
    });
    fireEvent.click(await block('Design review'));
    const card = await screen.findByRole('article', { name: 'Design review' });
    fireEvent.click(within(card).getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('Event deleted.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Undone.')).toBeTruthy();
    await block('Design review');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(meet.syncs).toEqual([]);
  });

  it('reads Aird Meet links: this site and the shared address, /meet/<name> only', () => {
    expect(airdMeetSlug(`${location.origin}/meet/team-sync-x1`)).toBe('team-sync-x1');
    expect(airdMeetSlug(`  ${location.origin}/meet/a%20b/ `)).toBe('a b');
    expect(airdMeetSlug(`${location.origin}/meet`)).toBeNull();
    expect(airdMeetSlug(`${location.origin}/meet/x/y`)).toBeNull();
    expect(airdMeetSlug('https://meet.google.com/abc-defg-hij')).toBeNull();
    expect(airdMeetSlug('not a link')).toBeNull();
    expect(airdMeetSlug('')).toBeNull();
    expect(meetOrigin({ hostname: 'ana.provider.test', origin: 'https://ana.provider.test' })).toBe('https://example.net');
    expect(meetOrigin({ hostname: 'aird.example.com', origin: 'https://aird.example.com' })).toBe('https://aird.example.com');
  });
});

describe('guests', () => {
  function GuestHarness({ Field, onGuests }: Readonly<{ Field: ComponentType<GuestFieldProps>; onGuests: (guests: readonly GuestDraft[]) => void }>) {
    const [guests, setGuests] = useState<GuestDraft[]>([]);
    return (
      <Field
        guests={guests}
        contactsAccount="a1"
        organizer="ana@example.com"
        editable
        onChange={(next) => {
          setGuests(next);
          onGuests(next);
        }}
      />
    );
  }

  /**
   * Stalwart finds a card by its uid; FakeJmap ignores that filter (every card
   * matches), so these tests ask for the card's address, which it does match.
   */
  function findCardsByUid(server: FakeJmap, addressOf: Readonly<Record<string, string>>): void {
    const fetch = server.fetch;
    Object.defineProperty(server, 'fetch', {
      value: (input: RequestInfo | URL, init: RequestInit = {}) => {
        if (typeof init.body !== 'string') return fetch(input, init);
        const body = JSON.parse(init.body) as { methodCalls?: [string, Record<string, unknown>, string][] };
        for (const call of body.methodCalls ?? []) {
          const uid = (call[1].filter as { uid?: string } | undefined)?.uid;
          if (call[0] === 'ContactCard/query' && uid) call[1].filter = { text: addressOf[uid] ?? uid };
        }
        return fetch(input, { ...init, body: JSON.stringify(body) });
      },
    });
  }

  it('adds a typed address, and switches it between required, optional and room', async () => {
    const server = new FakeJmap();
    seedCalendar(server);
    startTestEngine({ server });
    const { GuestField } = await import('./pickers/GuestField');
    let guests: readonly GuestDraft[] = [];
    render(<GuestHarness Field={GuestField} onGuests={(next) => (guests = next)} />);
    const box = screen.getByRole('combobox', { name: 'People' });
    fireEvent.focus(box);
    fireEvent.input(box, { target: { value: 'Ben@Example.com' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(guests.map((guest) => guest.address)).toEqual(['ben@example.com']));
    const list = screen.getByRole('list', { name: 'People' });
    expect(within(list).getByText('ben@example.com')).toBeTruthy();
    expect(screen.getByText('0 going · 0 maybe · 0 not going · 1 waiting')).toBeTruthy();
    fireEvent.click(within(list).getByRole('button', { name: 'Required' }));
    expect(guests[0]).toMatchObject({ optional: true, resource: false });
    fireEvent.click(within(list).getByRole('button', { name: 'Optional' }));
    expect(guests[0]).toMatchObject({ optional: false, resource: true });
    fireEvent.click(within(list).getByRole('button', { name: 'Room or equipment' }));
    expect(guests[0]).toMatchObject({ optional: false, resource: false });
    fireEvent.click(within(list).getByRole('button', { name: 'Remove ben@example.com' }));
    expect(guests).toEqual([]);
  });

  it('adds every member of a contact group at once', async () => {
    const server = new FakeJmap();
    seedCalendar(server);
    server.put('ContactCard', [
      { id: 'c-ben', uid: 'u-ben', kind: 'individual', name: { full: 'Ben Brooks' }, emails: { e: { address: 'ben@example.com' } } },
      { id: 'c-cleo', uid: 'u-cleo', kind: 'individual', name: { full: 'Cleo Chen' }, emails: { e: { address: 'cleo@example.com' } } },
      { id: 'g-team', uid: 'u-team', kind: 'group', name: { full: 'Design team' }, members: { 'u-ben': true, 'u-cleo': true } },
    ]);
    findCardsByUid(server, { 'u-ben': 'ben@example.com', 'u-cleo': 'cleo@example.com' });
    startTestEngine({ server });
    const { GuestField } = await import('./pickers/GuestField');
    let guests: readonly GuestDraft[] = [];
    render(<GuestHarness Field={GuestField} onGuests={(next) => (guests = next)} />);
    const box = screen.getByRole('combobox', { name: 'People' });
    fireEvent.focus(box);
    fireEvent.input(box, { target: { value: 'Design' } });
    fireEvent.click(await screen.findByRole('option', { name: /Design team/ }));
    await waitFor(() => expect(guests.map((guest) => [guest.address, guest.name])).toEqual([
      ['ben@example.com', 'Ben Brooks'],
      ['cleo@example.com', 'Cleo Chen'],
    ]));
  });

  it('sends a cancellation when I delete a meeting I organise', async () => {
    const { server } = await show({ account: 'a1', event: 'e5' }, (fake) => fake.put('CalendarEvent', [MEETING]));
    const card = await screen.findByRole('article', { name: 'Roadmap' });
    fireEvent.click(within(card).getByRole('button', { name: 'Delete' }));
    const ask = await screen.findByRole('dialog', { name: "Tell the guests it's cancelled?" });
    expect(server.get('CalendarEvent', 'e5')).toBeTruthy();
    fireEvent.click(within(ask).getByRole('button', { name: 'Send a cancellation' }));
    expect(await screen.findByText('Event deleted.')).toBeTruthy();
    // Sent once Undo's chance has passed (up to 8 s).
    await waitFor(() => expect(server.get('CalendarEvent', 'e5')).toBeUndefined(), { timeout: 12_000 });
    const sent = callsOf(server, 'CalendarEvent/set').map(([, args]) => args).find((args) => (args.destroy as string[] | undefined)?.includes('e5'));
    expect(sent?.sendSchedulingMessages).toBe(true);
  });
});

describe('answering invitations', () => {
  const answerOf = (server: FakeJmap) => (server.get('CalendarEvent', 'e3')?.participants as Record<string, { participationStatus?: string; participationComment?: string }> | undefined)?.ana;

  it('answers with a note from the card', async () => {
    const { server } = await show({ account: 'a1', event: 'e3' });
    const card = await screen.findByRole('article', { name: 'Budget sync' });
    fireEvent.click(within(card).getByRole('button', { name: 'Add a note' }));
    fireEvent.input(within(card).getByLabelText('Note to the organiser'), { target: { value: 'Running 10 minutes late' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Maybe' }));
    await waitFor(() => expect(answerOf(server)).toMatchObject({ participationStatus: 'tentative', participationComment: 'Running 10 minutes late' }));
    expect(await screen.findByText('You said maybe.')).toBeTruthy();
    // The card shows the new answer.
    await waitFor(() => expect(within(screen.getByRole('article', { name: 'Budget sync' })).getByRole('button', { name: 'Maybe', pressed: true })).toBeTruthy());
  });

  it('answers from the list waiting for an answer', async () => {
    // Only an invitation still to come waits for an answer: keep "now" before the seeded week.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T08:00:00Z') });
    const { server } = await show(WEEK);
    const side = await screen.findByRole('navigation', { name: 'Calendars and invitations' });
    const waiting = await within(side).findByRole('region', { name: /Waiting for your answer/ });
    expect(within(waiting).getByText('Budget sync')).toBeTruthy();
    fireEvent.click(within(waiting).getByRole('button', { name: 'No' }));
    await waitFor(() => expect(answerOf(server)?.participationStatus).toBe('declined'));
    expect(await screen.findByText('You said no.')).toBeTruthy();
  });

  it("answers from the event's menu", async () => {
    const { server } = await show(WEEK);
    fireEvent.contextMenu(await block('Budget sync'));
    const menu = await screen.findByRole('menu', { name: 'Budget sync' });
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Your answer' }));
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Yes' }));
    await waitFor(() => expect(answerOf(server)?.participationStatus).toBe('accepted'));
    expect(await screen.findByText('You said yes.')).toBeTruthy();
  });
});
