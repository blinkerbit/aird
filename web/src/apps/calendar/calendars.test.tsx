// Managing calendars and what sits around them, against the engine and a fake
// JMAP server: adding, changing, hiding, reordering and deleting calendars;
// sharing; working hours; others' changes; reminders; birthdays, holidays and
// out of office; free/busy; subscriptions; import and export; time zones.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CAPABILITIES, stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests drive the engine against FakeJmap (engine/testing/index.ts); the rule lacks the test exception for sections
import { FakeJmap, startTestEngine } from '@engine/testing';
import { toasts } from '@kit/toast';
import { alertDrafts, alertsRecord, OUT_OF_OFFICE } from './draft';
import type { AlertDraft } from './draft';
import { callsOf, nav, person, renderScreen, RIGHTS, seedCalendar, warmUp } from './fixtures';
import { cssColor } from './model/colors';
import { forgetHolidays, missing, PRINCIPAL_IDS, principalsByIds, subscriptions } from './server';
import { SETTINGS } from './settings';

vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));

const WEEK = { view: 'week', date: '2026-12-16' };

beforeAll(warmUp, 30_000);

// '@shell' loads lazily, and so does every module here that imports it (the
// dialogs and pickers): a static import would load it before the screen's own
// import and leave the screen with the unmocked module (see views.test.tsx).
async function getSetting<T>(key: string): Promise<T> {
  return (await import('@shell')).getSetting<T>(key);
}

/** Settings live in memory for the whole file: put every one back. */
async function resetSettings(): Promise<void> {
  const { setSetting } = await import('@shell');
  await Promise.all(SETTINGS.map((def) => setSetting(def.key, undefined)));
}

/**
 * The session as Stalwart gives it through the gateway (web/tests/fixtures/jmap/session.json):
 * it lists principals (ShareNotification) and calendar parsing (imports), which
 * FakeJmap doesn't. Stalwart lists its own capability (x:CalendarSettings) only
 * for the account, and the engine refuses x: methods then; it's listed for the
 * session here so working hours can be tested, and the test without it shows
 * what people get until the engine takes account capabilities.
 */
class StalwartJmap extends FakeJmap {
  override session(): ReturnType<FakeJmap['session']> {
    const session = super.session();
    const extra = { [CAPABILITIES.principals]: {}, 'urn:ietf:params:jmap:principals:availability': {}, 'urn:ietf:params:jmap:calendars:parse': {}, [CAPABILITIES.stalwart]: {} };
    return { ...session, capabilities: { ...session.capabilities, ...extra } };
  }
}

async function show(initial: Record<string, string>, prepare?: (server: FakeJmap) => void) {
  const server = new StalwartJmap();
  seedCalendar(server);
  prepare?.(server);
  startTestEngine({ server });
  await renderScreen(initial);
  return server;
}

/** A second calendar of ana's, after Personal. */
const work = (extra: Record<string, unknown> = {}) => ({ id: 'cal2', name: 'Work', color: 'green', isDefault: false, isSubscribed: true, isVisible: true, sortOrder: 1, myRights: RIGHTS, ...extra });

const aside = () => screen.getByRole('navigation', { name: 'Calendars and invitations' });

async function openMenu(name: string): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole('button', { name }));
  return screen.findByRole('menu');
}

async function addMenu(entry: string): Promise<void> {
  const menu = await openMenu('Add a calendar');
  fireEvent.click(within(menu).getByRole('menuitem', { name: entry }));
}

async function calendarMenu(calendar: string, entry: string): Promise<void> {
  const menu = await openMenu(`Options for ${calendar}`);
  fireEvent.click(within(menu).getByRole('menuitem', { name: entry }));
}

const calendarSets = (server: FakeJmap) => callsOf(server, 'Calendar/set').map(([, args]) => args);

describe('calendars', () => {
  beforeEach(() => {
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
    missing.value = new Set();
    subscriptions.value = null;
    forgetHolidays();
  });
  afterEach(async () => {
    vi.useRealTimers();
    cleanup(); // unmount before the engine stops and the settings change under the screen
    stopEngine();
    await resetSettings();
  });

  describe('managing calendars', () => {
    it('adds a calendar from the side column', async () => {
      const server = await show(WEEK);
      await screen.findByRole('button', { name: /Design review/ });
      await addMenu('New calendar');
      const dialog = await screen.findByRole('dialog', { name: 'New calendar' });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create calendar' }));
      expect((await within(dialog).findByRole('alert')).textContent).toBe('Give the calendar a name.');
      fireEvent.input(within(dialog).getByLabelText(/^Name/), { target: { value: 'Work' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Green' }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create calendar' }));
      await waitFor(() => expect(server.all('Calendar').some((calendar) => calendar.name === 'Work')).toBe(true));
      const made = server.all('Calendar').find((calendar) => calendar.name === 'Work');
      expect(made).toMatchObject({ color: cssColor('green'), isVisible: true, isSubscribed: true });
      expect(await within(aside()).findByRole('checkbox', { name: /^Work/ })).toBeTruthy();
    });

    it("renames a calendar and sets its default reminders in its settings", async () => {
      const server = await show(WEEK, (s) => s.put('Calendar', [work()]));
      await calendarMenu('Work', 'Settings and sharing');
      const dialog = await screen.findByRole('dialog', { name: 'Work settings' });
      fireEvent.input(within(dialog).getByLabelText(/^Name/), { target: { value: 'Office' } });
      fireEvent.click(within(dialog).getByRole('tab', { name: 'Reminders' }));
      const timed = within(dialog).getByRole('heading', { name: 'For events with a time' }).parentElement!;
      fireEvent.click(within(timed).getByRole('button', { name: '10 min before' }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(server.get('Calendar', 'cal2')?.name).toBe('Office'));
      const alerts = Object.values((server.get('Calendar', 'cal2')?.defaultAlertsWithTime ?? {}) as Record<string, { trigger: { offset: string }; action: string }>);
      expect(alerts).toEqual([expect.objectContaining({ action: 'display', trigger: expect.objectContaining({ offset: '-PT10M', relativeTo: 'start' }) as unknown })]);
      expect(await within(aside()).findByRole('checkbox', { name: /^Office/ })).toBeTruthy();
    });

    it('recolours, makes default and reorders from the options menu', async () => {
      const server = await show(WEEK, (s) => s.put('Calendar', [work({ color: 'blue' })]));
      const menu = await openMenu('Options for Work');
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Colour' }));
      fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Orange' }));
      await waitFor(() => expect(server.get('Calendar', 'cal2')?.color).toBe(cssColor('orange')));

      await calendarMenu('Work', 'Make default for new events');
      await waitFor(() => expect(calendarSets(server).some((args) => args.onSuccessSetIsDefault === 'cal2')).toBe(true));

      await calendarMenu('Work', 'Move up');
      await waitFor(() => {
        expect(server.get('Calendar', 'cal2')?.sortOrder).toBe(0);
        expect(server.get('Calendar', 'cal1')?.sortOrder).toBe(1);
      });
    });

    it("keeps my own colour for a calendar I can't change", async () => {
      const server = await show(WEEK, (s) => s.put('Calendar', [work({ myRights: { ...RIGHTS, maySetMetadata: false } })]));
      const menu = await openMenu('Options for Work');
      expect(within(menu).queryByRole('menuitem', { name: 'Settings and sharing' })).toBeNull();
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Colour' }));
      fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Pink' }));
      await waitFor(async () => expect((await getSetting<Record<string, string> | undefined>('calendar.colors'))?.['a1/cal2']).toBe('pink'));
      expect(calendarSets(server)).toEqual([]);
    });

    it("hides a calendar's events with its checkbox and shows them again", async () => {
      await show(WEEK);
      await screen.findByRole('button', { name: /^Design review/ });
      const box = within(aside()).getByRole('checkbox', { name: /^Personal/ });
      fireEvent.click(box);
      await waitFor(() => expect(screen.queryByRole('button', { name: /^Design review/ })).toBeNull());
      expect(await getSetting<string[]>('calendar.hidden')).toContain('a1/cal1');
      fireEvent.click(box);
      expect(await screen.findByRole('button', { name: /^Design review/ })).toBeTruthy();
    });

    it('deletes a calendar only once its name is typed', async () => {
      const server = await show(WEEK, (s) => s.put('Calendar', [work()]));
      await calendarMenu('Work', 'Delete calendar');
      const ask = await screen.findByRole('dialog', { name: 'Delete Work?' });
      const field = within(ask).getByLabelText(/Type the calendar's name to confirm/);
      fireEvent.input(field, { target: { value: 'Wrok' } });
      fireEvent.click(within(ask).getByRole('button', { name: 'Delete calendar' }));
      expect(await within(ask).findByText("That isn't the calendar's name.")).toBeTruthy();
      expect(server.get('Calendar', 'cal2')).toBeTruthy();
      fireEvent.input(field, { target: { value: 'Work' } });
      fireEvent.click(within(ask).getByRole('button', { name: 'Delete calendar' }));
      await waitFor(() => expect(server.get('Calendar', 'cal2')).toBeUndefined());
      expect(calendarSets(server).find((args) => Array.isArray(args.destroy))).toMatchObject({ destroy: ['cal2'], onDestroyRemoveEvents: true });
    });

    it("offers no delete for the default calendar", async () => {
      await show(WEEK);
      const menu = await openMenu('Options for Personal');
      expect(within(menu).queryByRole('menuitem', { name: 'Delete calendar' })).toBeNull();
      expect(within(menu).getByRole('menuitem', { name: 'Settings and sharing' })).toBeTruthy();
    });
  });

  describe('sharing', () => {
    const principals = (server: FakeJmap) =>
      server.route('GET', '/api/calendar/principals', ({ url }) => {
        const all = [
          { id: 'p-ben', username: 'ben', name: 'Ben', address: 'ben@example.com' },
          { id: 'p-cleo', username: 'cleo', name: 'Cleo', address: 'cleo@example.com' },
        ];
        const ids = url.searchParams.get('ids')?.split(',');
        const q = url.searchParams.get('q')?.toLowerCase();
        return { principals: all.filter((row) => (ids ? ids.includes(row.id) : row.name.toLowerCase().includes(q ?? ''))) };
      });

    it('names everyone a calendar is shared with, asking for at most 20 at a time', async () => {
      const asked: number[] = [];
      await show(WEEK, (s) =>
        s.route('GET', '/api/calendar/principals', ({ url }) => {
          const ids = url.searchParams.get('ids')?.split(',') ?? [];
          asked.push(ids.length);
          return { principals: ids.map((id) => ({ id, username: id, name: `Person ${id}` })) };
        }),
      );
      const ids = Array.from({ length: 45 }, (_, index) => `p${index}`);
      expect((await principalsByIds(ids)).map((row) => row.id)).toEqual(ids);
      expect(PRINCIPAL_IDS).toBe(20);
      expect(asked.toSorted((a, b) => b - a)).toEqual([20, 20, 5]);
    });

    it('changes, adds and removes who a calendar is shared with', async () => {
      const { LEVEL_RIGHTS } = await import('./CalendarDialog');
      const server = await show(WEEK, (s) => {
        s.put('Calendar', [work({ shareWith: { 'p-ben': LEVEL_RIGHTS.read } })]);
        principals(s);
      });
      await calendarMenu('Work', 'Settings and sharing');
      const dialog = await screen.findByRole('dialog', { name: 'Work settings' });
      fireEvent.click(within(dialog).getByRole('tab', { name: /Sharing/ }));
      const level = await within(dialog).findByLabelText('What Ben can do');
      expect((level as HTMLSelectElement).value).toBe('read');
      fireEvent.change(level, { target: { value: 'write' } });

      fireEvent.input(within(dialog).getByLabelText('Share with'), { target: { value: 'cle' } });
      fireEvent.click(await within(dialog).findByRole('button', { name: /Cleo/ }));
      expect(within(dialog).getByLabelText<HTMLSelectElement>('What Cleo can do').value).toBe('read');
      fireEvent.change(within(dialog).getByLabelText('What Cleo can do'), { target: { value: 'freebusy' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(server.get('Calendar', 'cal2')?.shareWith).toEqual({ 'p-ben': LEVEL_RIGHTS.write, 'p-cleo': LEVEL_RIGHTS.freebusy }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Work settings' })).toBeNull());

      // Opened again at once, it shows what was saved as soon as the calendar's new copy arrives.
      await calendarMenu('Work', 'Settings and sharing');
      const again = await screen.findByRole('dialog', { name: 'Work settings' });
      fireEvent.click(within(again).getByRole('tab', { name: /Sharing/ }));
      fireEvent.change(await within(again).findByLabelText('What Cleo can do'), { target: { value: 'manager' } });
      fireEvent.click(within(again).getByRole('button', { name: 'Stop sharing with Ben' }));
      fireEvent.click(within(again).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(server.get('Calendar', 'cal2')?.shareWith).toEqual({ 'p-cleo': LEVEL_RIGHTS.manager }));
    });

    it("says when the server can't find people to share with yet", async () => {
      await show(WEEK, (s) => s.put('Calendar', [work()]));
      await calendarMenu('Work', 'Settings and sharing');
      const dialog = await screen.findByRole('dialog', { name: 'Work settings' });
      fireEvent.click(within(dialog).getByRole('tab', { name: /Sharing/ }));
      fireEvent.input(within(dialog).getByLabelText('Share with'), { target: { value: 'cle' } });
      expect(await within(dialog).findByText(/Finding people to share with isn't available on this server yet/)).toBeTruthy();
    });
  });

  describe('working hours', () => {
    it("saves working hours in Stalwart's calendar settings", async () => {
      const { workHoursOf } = await import('./pickers/FreeBusy');
      const server = await show(WEEK, (s) => s.put('x:CalendarSettings', [{ id: 'singleton', workingHours: { enable: false, slots: {} } }]));
      fireEvent.click(within(aside()).getByRole('button', { name: 'Calendar settings' }));
      const dialog = await screen.findByRole('dialog', { name: 'Calendar settings' });
      // Working hours can be changed once Stalwart's settings have arrived.
      const on = within(dialog).getByRole<HTMLInputElement>('switch', { name: /Set working hours/ });
      await waitFor(() => expect(on.disabled).toBe(false));
      fireEvent.click(on);
      const from = within(dialog).getByRole('combobox', { name: 'From' });
      fireEvent.focus(from);
      fireEvent.input(from, { target: { value: '10:00' } });
      fireEvent.blur(from);
      const to = within(dialog).getByRole('combobox', { name: 'To' });
      fireEvent.focus(to);
      fireEvent.input(to, { target: { value: '6pm' } });
      fireEvent.blur(to);
      const days = within(dialog).getByRole('group', { name: 'Working days' });
      fireEvent.click(within(days).getByRole('button', { name: 'Fri' }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect((server.get('x:CalendarSettings', 'singleton')?.workingHours as { enable?: boolean } | undefined)?.enable).toBe(true));
      const saved = server.get('x:CalendarSettings', 'singleton')?.workingHours;
      expect(saved).toMatchObject({ enable: true, slots: { '0': { days: { monday: true, tuesday: true, wednesday: true, thursday: true }, start: expect.stringMatching(/^10:00/) as unknown, end: expect.stringMatching(/^18:00/) as unknown } } });
      expect(Object.keys((saved as { slots: Record<string, { days: object }> }).slots['0']!.days)).not.toContain('friday');
      // Free/busy reads them back: time outside is unavailable.
      expect(workHoursOf(server.get('x:CalendarSettings', 'singleton'), [1, 2, 3, 4, 5])).toEqual({ start: 600, end: 1080, days: [1, 2, 3, 4] });
    });

    it("says when working hours can't be set on this server", async () => {
      // A server that isn't Stalwart lists no x: methods, so working hours can't be saved.
      const server = new FakeJmap({ stalwart: false });
      seedCalendar(server);
      startTestEngine({ server });
      await renderScreen(WEEK);
      fireEvent.click(within(aside()).getByRole('button', { name: 'Calendar settings' }));
      const dialog = await screen.findByRole('dialog', { name: 'Calendar settings' });
      expect(await within(dialog).findByText("Working hours can't be set on this server yet.")).toBeTruthy();
      expect(within(dialog).getByRole<HTMLInputElement>('switch', { name: /Set working hours/ }).disabled).toBe(true);
    });

    it('leaves working hours alone when other settings are saved', async () => {
      const hours = { enable: true, timeZone: 'Asia/Kolkata', slots: { '0': { days: { monday: true }, start: '08:00:00', end: '12:00:00' } } };
      const server = await show(WEEK, (s) => s.put('x:CalendarSettings', [{ id: 'singleton', workingHours: hours }]));
      fireEvent.click(within(aside()).getByRole('button', { name: 'Calendar settings' }));
      const dialog = await screen.findByRole('dialog', { name: 'Calendar settings' });
      // Stalwart's hours show once they arrive, even if the dialog opened first.
      await waitFor(() => expect(within(dialog).getByRole<HTMLInputElement>('switch', { name: /Set working hours/ }).checked).toBe(true));
      fireEvent.click(within(dialog).getByRole('checkbox', { name: /Show week numbers/ }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Calendar settings' })).toBeNull());
      expect(callsOf(server, 'x:CalendarSettings/set')).toEqual([]);
      expect(server.get('x:CalendarSettings', 'singleton')?.workingHours).toEqual(hours);
    });

    it('reads working hours, and falls back to 9 to 5 on work days', async () => {
      const { readWorkingHours } = await import('./SettingsDialog');
      const { workHoursOf } = await import('./pickers/FreeBusy');
      const settings = { workingHours: { enable: true, timeZone: 'Asia/Kolkata', slots: { a: { days: { monday: true, wednesday: true }, start: '08:30:00', end: '16:00:00' } } } };
      expect(readWorkingHours(settings)).toEqual({ enable: true, timeZone: 'Asia/Kolkata', days: [1, 3], start: { hour: 8, minute: 30 }, end: { hour: 16, minute: 0 } });
      expect(workHoursOf(settings, [1, 2, 3, 4, 5])).toEqual({ start: 510, end: 960, days: [1, 3] });
      expect(workHoursOf({ workingHours: { ...settings.workingHours, enable: false } }, [1, 2, 3])).toEqual({ start: 540, end: 1020, days: [1, 2, 3] });
      expect(workHoursOf(null, [0, 6])).toEqual({ start: 540, end: 1020, days: [0, 6] });
    });
  });

  describe('change notices', () => {
    const notices = (server: FakeJmap) => {
      server.put('CalendarEventNotification', [
        { id: 'n1', created: '2026-12-15T10:00:00Z', changedBy: { name: 'Ben', email: 'ben@example.com' }, type: 'updated', calendarEventId: 'e1', event: { title: 'Design review' }, eventPatch: { start: '2026-12-16T10:00:00' } },
        { id: 'n2', created: '2026-12-15T11:00:00Z', changedBy: { name: 'Cleo' }, type: 'updated', calendarEventId: 'e3', event: { title: 'Budget sync' }, eventPatch: { 'participants/cleo/participationStatus': 'accepted' }, comment: 'See you there' },
      ]);
      server.put('ShareNotification', [{ id: 's1', created: '2026-12-15T12:00:00Z', changedBy: { name: 'Ben' }, objectType: 'Calendar', objectAccountId: 'a2', objectId: 'cx', name: 'Ben’s team', newRights: { mayReadItems: true } }]);
    };
    const updates = () => screen.findByRole('region', { name: 'Updates' });

    it("lists others' changes and new shares; opening one opens its event", async () => {
      const server = await show(WEEK, notices);
      const region = await updates();
      // Shares come in their own request: wait for all three.
      const lines = () => [...region.querySelectorAll('.cal-notice-body')].map((button) => button.textContent?.trim());
      await waitFor(() => expect(lines()).toEqual(['Ben shared the calendar Ben’s team with you', 'Cleo accepted Budget sync: “See you there”', 'Ben changed Design review']));
      fireEvent.click(within(region).getByRole('button', { name: 'Ben changed Design review' }));
      expect(nav.urls).toContain('/calendar?view=week&account=a1&event=e1');
      expect(await screen.findByRole('article', { name: 'Design review' })).toBeTruthy();
      await waitFor(() => expect(server.get('CalendarEventNotification', 'n1')).toBeUndefined());
    });

    it('dismisses one, then clears the rest', async () => {
      const server = await show(WEEK, notices);
      const region = await updates();
      const cleo = within(region).getByRole('button', { name: /^Cleo accepted Budget sync/ }).closest('li')!;
      fireEvent.click(within(cleo).getByRole('button', { name: 'Dismiss' }));
      await waitFor(() => expect(server.get('CalendarEventNotification', 'n2')).toBeUndefined());
      await waitFor(() => expect(within(region).queryByText(/^Cleo accepted/)).toBeNull());
      expect(server.get('CalendarEventNotification', 'n1')).toBeTruthy();
      fireEvent.click(within(region).getByRole('button', { name: 'Clear all' }));
      await waitFor(() => {
        expect(server.all('CalendarEventNotification')).toEqual([]);
        expect(server.all('ShareNotification')).toEqual([]);
      });
      await waitFor(() => expect(screen.queryByRole('region', { name: 'Updates' })).toBeNull());
    });
  });

  describe('reminders', () => {
    it('builds minutes, hours or days before, as a notification or an email', async () => {
      const { ReminderPicker } = await import('./pickers/ReminderPicker');
      function Picker({ onChange }: Readonly<{ onChange: (alerts: AlertDraft[]) => void }>) {
        const [alerts, setAlerts] = useState<AlertDraft[]>([]);
        return (
          <ReminderPicker
            alerts={alerts}
            useDefaults={false}
            defaults={[]}
            allDay={false}
            noDefaults
            onChange={(list) => {
              setAlerts(list);
              onChange(list);
            }}
          />
        );
      }

      const changes: AlertDraft[][] = [];
      render(<Picker onChange={(list) => changes.push(list)} />);
      fireEvent.click(screen.getByRole('button', { name: '10 min before' }));
      expect(changes.at(-1)).toEqual([expect.objectContaining({ minutes: 10, action: 'display' })]);
      fireEvent.change(screen.getByLabelText('Unit'), { target: { value: 'hours' } });
      fireEvent.input(screen.getByLabelText('How long'), { target: { value: '2' } });
      fireEvent.change(screen.getByLabelText('How to remind'), { target: { value: 'email' } });
      fireEvent.click(screen.getByRole('button', { name: '1 day before' }));
      const list = changes.at(-1)!;
      expect(list.map(({ minutes, action }) => ({ minutes, action }))).toEqual([
        { minutes: 120, action: 'email' },
        { minutes: 1440, action: 'display' },
      ]);
      const record = alertsRecord(list)!;
      expect(Object.values(record).map((alert) => [alert.action, alert.trigger])).toEqual([
        ['email', { '@type': 'OffsetTrigger', offset: '-PT2H', relativeTo: 'start' }],
        ['display', { '@type': 'OffsetTrigger', offset: '-P1D', relativeTo: 'start' }],
      ]);
      // And back, as the editor reads an event's alerts.
      expect(alertDrafts(record).map(({ minutes, action }) => ({ minutes, action }))).toEqual([
        { minutes: 120, action: 'email' },
        { minutes: 1440, action: 'display' },
      ]);
      fireEvent.click(screen.getAllByRole('button', { name: 'Remove reminder' })[0]!);
      expect(changes.at(-1)!.map((alert) => alert.minutes)).toEqual([1440]);
      expect(alertsRecord([])).toBeNull();
    });
  });

  describe('extra calendars', () => {
    it("shows contacts' birthdays when Birthdays is on", async () => {
      await show(WEEK, (s) =>
        s.put('ContactCard', [
          { id: 'c1', addressBookIds: { b1: true }, name: { full: 'Priya Nair' }, anniversaries: { b: { '@type': 'Anniversary', kind: 'birth', date: { '@type': 'PartialDate', month: 12, day: 17 } } } },
          { id: 'c2', addressBookIds: { b1: true }, name: { full: 'No Birthday' } },
        ]),
      );
      await screen.findByRole('button', { name: /^Design review/ });
      expect(screen.queryByRole('button', { name: /^Priya Nair's birthday/ })).toBeNull();
      fireEvent.click(within(aside()).getByRole('checkbox', { name: 'Birthdays' }));
      expect(await screen.findByRole('button', { name: /^Priya Nair's birthday/ })).toBeTruthy();
      expect(await getSetting('calendar.birthdays')).toBe(true);
      // Its x turns it off again.
      fireEvent.click(within(aside()).getByRole('button', { name: 'Turn off Birthdays' }));
      await waitFor(() => expect(screen.queryByRole('button', { name: /^Priya Nair's birthday/ })).toBeNull());
    });

    it("shows India's national holidays when the server has no holiday list", async () => {
      await show({ view: 'week', date: '2027-01-26' });
      fireEvent.click(await within(aside()).findByRole('checkbox', { name: 'Holidays in India' }));
      expect(await screen.findByRole('button', { name: /^Republic Day/ })).toBeTruthy();
      expect(await getSetting('calendar.holidays')).toBe('IN');
    });

    it("shows the server's holiday list, optional ones marked", async () => {
      await show({ view: 'week', date: '2026-12-23' }, (s) =>
        s.route('GET', '/api/calendar/holidays', ({ url }) => ({
          holidays: url.searchParams.get('year') === '2026' ? [{ date: '2026-12-25', name: 'Christmas', kind: 'national' }, { date: '2026-12-24', name: 'Christmas Eve', kind: 'optional' }] : [],
          regions: [{ code: 'KA', name: 'Karnataka' }],
        })),
      );
      fireEvent.click(await within(aside()).findByRole('checkbox', { name: 'Holidays in India' }));
      expect(await screen.findByRole('button', { name: /^Christmas,/ })).toBeTruthy();
      expect(screen.getByRole('button', { name: /^Christmas Eve \(optional holiday\)/ })).toBeTruthy();
    });

    it('shows two holidays on one day, and the fixed national days of a year with no list yet', async () => {
      // January 2027's month starts on 27 December, so it asks for 2026 and 2027.
      await show({ view: 'month', date: '2027-01-15' }, (s) =>
        s.route('GET', '/api/calendar/holidays', ({ url }) => ({
          holidays:
            url.searchParams.get('year') === '2026'
              ? [
                  { date: '2026-12-31', name: "New Year's Eve", kind: 'optional' },
                  { date: '2026-12-31', name: 'Year end; books closed', kind: 'state' },
                ]
              : [],
          regions: [],
        })),
      );
      fireEvent.click(await within(aside()).findByRole('checkbox', { name: 'Holidays in India' }));
      // Two years' lists, then the month's 42 days: allow longer than one second.
      expect(await screen.findByRole('button', { name: /^New Year's Eve \(optional holiday\)/ }, { timeout: 4000 })).toBeTruthy();
      expect(screen.getByRole('button', { name: /^Year end; books closed,/ })).toBeTruthy();
      expect(screen.getByRole('button', { name: /^Republic Day,/ })).toBeTruthy();
      const { holidayListEvents } = await import('./extras');
      const uids = holidayListEvents(
        [
          { date: '2027-08-15', name: 'Independence Day', kind: 'national' },
          { date: '2027-08-15', name: 'Parsi New Year, Navroz', kind: 'optional' },
        ],
        'MH',
      ).map((event) => event.uid ?? '');
      expect(new Set(uids).size).toBe(2);
      expect(uids.join(' ')).not.toMatch(/[,;]/);
    });

    it("marks a day out of office from the month view's day menu", async () => {
      const server = await show({ view: 'month', date: '2026-12-16' });
      await screen.findByRole('button', { name: /Design review/ });
      const cell = [...document.querySelectorAll<HTMLElement>('.cal-month-cell')].find((item) => item.querySelector('.cal-month-date')?.getAttribute('aria-label')?.includes('December 21'));
      fireEvent.contextMenu(cell!);
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Mark out of office' }));
      const editor = await screen.findByRole('dialog', { name: 'New event' });
      expect(within(editor).getByLabelText<HTMLInputElement>(/^Title/).value).toBe('Out of office');
      fireEvent.click(within(editor).getByRole('button', { name: 'More options' }));
      expect(within(editor).getByRole<HTMLInputElement>('checkbox', { name: /^Out of office/ }).checked).toBe(true);
      fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(server.all('CalendarEvent').some((event) => event.title === 'Out of office')).toBe(true));
      const made = server.all('CalendarEvent').find((event) => event.title === 'Out of office')!;
      expect(made).toMatchObject({ showWithoutTime: true, keywords: { [OUT_OF_OFFICE]: true } });
      expect(made.freeBusyStatus ?? 'busy').toBe('busy');
      expect(String(made.start)).toMatch(/^2026-12-21/);
    });
  });

  describe('free/busy', () => {
    const roadmap = (server: FakeJmap) =>
      server.put('CalendarEvent', [
        {
          id: 'e6',
          '@type': 'Event',
          uid: 'e6@test',
          calendarIds: { cal1: true },
          title: 'Roadmap',
          start: '2026-12-16T15:00:00',
          timeZone: 'UTC',
          duration: 'PT1H',
          organizerCalendarAddress: 'mailto:ana@example.com',
          participants: {
            ana: person('ana@example.com', { name: 'Ana', roles: { owner: true, attendee: true }, participationStatus: 'accepted' }),
            cleo: person('cleo@example.com', { name: 'Cleo', roles: { attendee: true }, participationStatus: 'needs-action' }),
          },
        },
      ]);

    async function findTime() {
      const card = await screen.findByRole('article', { name: 'Roadmap' });
      fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
      const editor = await screen.findByRole('dialog', { name: 'Edit event' });
      fireEvent.click(within(editor).getByRole('button', { name: 'Find a time' }));
      return within(editor).findByRole('table', { name: 'When people are free' });
    }

    it("shows a guest's busy time from the server and suggests five free times", async () => {
      const asked: URL[] = [];
      // The event's own week, so my events there count as busy.
      await show({ view: 'week', date: '2026-12-16', account: 'a1', event: 'e6' }, (s) => {
        roadmap(s);
        s.route('GET', '/api/calendar/freebusy', ({ url }) => {
          asked.push(url);
          return {
            from: url.searchParams.get('from'),
            to: url.searchParams.get('to'),
            people: { 'cleo@example.com': { status: 'ok', busy: [{ start: '2026-12-16T12:30:00Z', end: '2026-12-16T13:30:00Z' }] } },
          };
        });
      });
      const grid = await findTime();
      const cleo = within(grid).getByRole('rowheader', { name: 'Cleo' }).closest('[role=row]') as HTMLElement;
      await waitFor(() => expect(cleo.querySelector('.cal-fb-busy')).toBeTruthy());
      expect(cleo.querySelector('.cal-fb-busy')?.getAttribute('title')).toMatch(/12:30\s*–\s*1:30\s*PM/);
      expect(within(cleo).getByText('Free')).toBeTruthy(); // free at the meeting's own time (3 PM)
      expect(asked[0]?.searchParams.get('people')).toBe('cleo@example.com');
      expect(asked[0]?.searchParams.get('from')).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);

      const editor = screen.getByRole('dialog', { name: 'Edit event' });
      // Suggestions start from now or the day shown, whichever is later: pin "now" before the event's week.
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T08:00:00Z') });
      fireEvent.click(within(editor).getByRole('button', { name: 'Suggested times' }));
      vi.useRealTimers();
      const fb = editor.querySelector('.cal-fb')!;
      const chips = [...fb.querySelectorAll('.kit-chip-main')].map((chip) => (chip.textContent ?? '').replace(/\s+/g, ' ').trim());
      // Wed 16 Dec, 9 to 5 UTC, an hour long, every half hour: Design review (10–11) is mine; Cleo is busy 12:30–1:30.
      expect(chips).toEqual(['Wed, Dec 16, 9:00 AM', 'Wed, Dec 16, 11:00 AM', 'Wed, Dec 16, 11:30 AM', 'Wed, Dec 16, 1:30 PM', 'Wed, Dec 16, 2:00 PM']);
    });

    it("shows a guest the server can't read as not known, never free", async () => {
      const asked: URL[] = [];
      await show({ view: 'week', date: '2026-12-16', account: 'a1', event: 'e6' }, (s) => {
        roadmap(s);
        s.route('GET', '/api/calendar/freebusy', ({ url }) => {
          asked.push(url);
          return { from: url.searchParams.get('from'), to: url.searchParams.get('to'), people: { 'cleo@example.com': { status: 'unavailable', busy: [] } } };
        });
      });
      const grid = await findTime();
      await waitFor(() => expect(asked).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 50));
      const cleo = within(grid).getByRole('rowheader', { name: 'Cleo' }).closest('[role=row]') as HTMLElement;
      expect(within(cleo).getByText('Not known')).toBeTruthy();
      expect(within(cleo).queryByText('Free')).toBeNull();
      expect(cleo.querySelector('.cal-fb-busy')).toBeNull();
    });

    it("says it can't tell when the server has no free/busy yet", async () => {
      await show({ account: 'a1', event: 'e6' }, roadmap);
      const grid = await findTime();
      const cleo = within(grid).getByRole('rowheader', { name: 'Cleo' }).closest('[role=row]') as HTMLElement;
      await waitFor(() => expect(missing.value.has('busy')).toBe(true));
      expect(within(cleo).getByText('Not known')).toBeTruthy();
      expect(screen.getByText("Can't see when these people are busy: 1. Their times show as not known.")).toBeTruthy();
    });
  });

  describe('subscriptions', () => {
    it("says when the server can't subscribe yet, and offers a one-off import", async () => {
      await show(WEEK);
      await addMenu('Subscribe to a calendar link');
      const dialog = await screen.findByRole('dialog', { name: 'Subscribe to a calendar' });
      expect(await within(dialog).findByText("Subscribing to calendar links isn't available on this server yet.")).toBeTruthy();
      expect(within(dialog).queryByRole('button', { name: 'Subscribe' })).toBeNull();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Import once instead' }));
      expect(await screen.findByRole('dialog', { name: 'Import events' })).toBeTruthy();
    });

    it('subscribes to a webcal link, checked on a schedule', async () => {
      const made: Record<string, unknown>[] = [];
      await show(WEEK, (s) => {
        s.route('GET', '/api/calendar/subscriptions', () => ({ subscriptions: made.map((body, index) => ({ id: `sub${index}`, account: 'a1', calendarId: `feed${index}`, lastFetched: null, ...body })) }));
        s.route('POST', '/api/calendar/subscriptions', ({ body }) => {
          made.push(body as Record<string, unknown>);
          return { id: `sub${made.length - 1}`, account: 'a1', calendarId: 'feed', ...(body as object) };
        });
      });
      await addMenu('Subscribe to a calendar link');
      const dialog = await screen.findByRole('dialog', { name: 'Subscribe to a calendar' });
      fireEvent.input(within(dialog).getByLabelText(/^Calendar link/), { target: { value: 'ftp://example.com/team.ics' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Subscribe' }));
      expect(await within(dialog).findByText('Enter a link that starts with https:// or webcal://.')).toBeTruthy();
      fireEvent.input(within(dialog).getByLabelText(/^Calendar link/), { target: { value: 'webcal://example.com/team.ics' } });
      fireEvent.input(within(dialog).getByLabelText(/^Name/), { target: { value: 'Team' } });
      fireEvent.change(within(dialog).getByLabelText('Check for changes'), { target: { value: '60' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Subscribe' }));
      await waitFor(() => expect(made).toHaveLength(1));
      expect(made[0]).toMatchObject({ url: 'https://example.com/team.ics', name: 'Team', refreshMinutes: 60, color: cssColor('teal') });
      await waitFor(() => expect(toasts.value.some((item) => item.message === 'Subscribed. Events appear after the first check.')).toBe(true));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Subscribe to a calendar' })).toBeNull());
    });

    it("lists how each feed's last check went, and words the server's refusals", async () => {
      const feed = { account: 'a1', refreshMinutes: 1440, color: null, lastFetched: null, lastError: null, eventCount: 0, skippedCount: 0, createdCalendar: true };
      const feeds = [
        { ...feed, id: 'sub0', url: 'https://example.com/team.ics', name: 'Team', calendarId: 'f0', state: 'ok', lastFetched: '2026-12-15T09:30:00Z', eventCount: 12, skippedCount: 2 },
        { ...feed, id: 'sub1', url: 'https://example.com/gone.ics', name: 'Gone', calendarId: 'f1', state: 'error', lastError: 'http_404' },
        { ...feed, id: 'sub2', url: 'https://example.com/new.ics', name: 'New', calendarId: 'f2', state: 'pending' },
      ];
      const refuse = (status: number, reply: object): never => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- FakeJmap's way to answer with an error
        throw new Response(JSON.stringify(reply), { status, headers: { 'Content-Type': 'application/json' } });
      };
      let checks = 0;
      await show(WEEK, (s) => {
        s.route('GET', '/api/calendar/subscriptions', () => ({ subscriptions: feeds }));
        s.route('POST', '/api/calendar/subscriptions', () => refuse(409, { error: 'conflict', detail: 'already_subscribed' }));
        s.route('POST', '/api/calendar/subscriptions/sub0/refresh', () => {
          checks += 1;
          return checks > 1 ? refuse(429, { error: 'rate_limited', retryAfter: 40 }) : feeds[0];
        });
      });
      await addMenu('Subscribe to a calendar link');
      const dialog = await screen.findByRole('dialog', { name: 'Subscribe to a calendar' });
      const list = (await within(dialog).findByRole('heading', { name: 'Your subscriptions' })).parentElement!;
      expect(within(list).getByText(/· Events: 12 · Skipped, already in another calendar: 2$/)).toBeTruthy();
      expect(within(list).getByText('Last check failed: Nothing was found at that link.')).toBeTruthy();
      expect(within(list).getByText('Not checked yet')).toBeTruthy();

      fireEvent.click(within(list).getByRole('button', { name: 'Check Team now' }));
      await waitFor(() => expect(toasts.value.some((item) => item.message === 'Checking Team now. Changes show in a moment.')).toBe(true));
      fireEvent.click(within(list).getByRole('button', { name: 'Check Team now' }));
      await waitFor(() => expect(toasts.value.some((item) => item.message === 'Team was checked a moment ago. Try again in a minute.')).toBe(true));

      fireEvent.input(within(dialog).getByLabelText(/^Calendar link/), { target: { value: 'https://example.com/team.ics' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Subscribe' }));
      expect(await within(dialog).findByText('You already subscribe to that link.')).toBeTruthy();
    });
  });

  describe('import and export', () => {
    /** FakeJmap has no CalendarEvent/parse: answer it here, as Stalwart does, for the blob uploaded. */
    function withParse(server: FakeJmap, events: readonly Record<string, unknown>[]): void {
      const base = server.fetch;
      Object.defineProperty(server, 'fetch', {
        value: async (input: RequestInfo | URL, init: RequestInit = {}) => {
          const body = typeof init.body === 'string' ? (JSON.parse(init.body) as { methodCalls?: [string, Record<string, unknown>, string][] }) : null;
          const call = body?.methodCalls?.find(([name]) => name === 'CalendarEvent/parse');
          if (!call) return base(input, init);
          const [, args, id] = call;
          const blobIds = args.blobIds as string[];
          const parsed = Object.fromEntries(blobIds.map((blobId) => [blobId, events]));
          return new Response(JSON.stringify({ methodResponses: [['CalendarEvent/parse', { accountId: args.accountId, parsed, notParsable: [], notFound: [] }, id]], sessionState: 's1' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      });
    }

    it('imports the events chosen from an .ics file, sending no invitations', async () => {
      const server = new StalwartJmap();
      seedCalendar(server);
      withParse(server, [
        { uid: 'offsite@example.com', title: 'Offsite', start: '2026-12-17T09:00:00', timeZone: 'UTC', duration: 'PT3H', iCalendar: { x: 1 }, sequence: 3, participants: { p: person('ben@example.com') } },
        { uid: 'retro@example.com', title: 'Retro', start: '2026-12-18T16:00:00', timeZone: 'UTC', duration: 'PT1H', recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly' } },
      ]);
      startTestEngine({ server });
      await renderScreen(WEEK);
      await addMenu('Import from a file or link');
      const dialog = await screen.findByRole('dialog', { name: 'Import events' });
      const input = dialog.querySelector<HTMLInputElement>('input[type=file]')!;
      const file = new File(['BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'], 'team.ics', { type: 'text/calendar' });
      fireEvent.change(input, { target: { files: [file] } });
      const found = await within(dialog).findByRole('region', { name: 'Events found' });
      expect(within(found).getByRole<HTMLInputElement>('checkbox', { name: /^All \(2\)/ }).checked).toBe(true);
      fireEvent.click(within(found).getByRole('checkbox', { name: /^Retro/ }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Import (1)' }));
      await waitFor(() => expect(server.all('CalendarEvent').some((event) => event.title === 'Offsite')).toBe(true));
      expect(server.all('CalendarEvent').some((event) => event.title === 'Retro')).toBe(false);
      const offsite = server.all('CalendarEvent').find((event) => event.title === 'Offsite')!;
      expect(offsite).toMatchObject({ uid: 'offsite@example.com', calendarIds: { cal1: true }, '@type': 'Event' });
      expect(offsite.iCalendar).toBeUndefined();
      const create = callsOf(server, 'CalendarEvent/set').find(([, args]) => args.create);
      expect(create?.[1].sendSchedulingMessages).toBe(false);
      expect(toasts.value.some((item) => item.message === 'Events imported: 1')).toBe(true);
    });

    it("makes a parsed event a new one: the server's fields dropped, the repeat as Stalwart repeats by it", async () => {
      const { importable } = await import('./ImportDialog');
      const made = importable(
        { id: 'x', uid: 'u1', title: 'Retro', blobId: 'b', created: 'c', updated: 'u', sequence: 2, isOrigin: true, calendarIds: { other: true }, recurrenceRule: { frequency: 'weekly' }, excludedRecurrenceRule: { frequency: 'monthly' }, description: null },
        'cal1',
      );
      expect(made).toEqual({ uid: 'u1', title: 'Retro', '@type': 'Event', calendarIds: { cal1: true }, recurrenceRule: { frequency: 'weekly' }, excludedRecurrenceRule: { frequency: 'monthly' } });
      // An RFC 8984 list (from another server) becomes the one rule Stalwart repeats by.
      expect(importable({ uid: 'u2', recurrenceRules: [{ frequency: 'daily' }] }, 'cal1')).toMatchObject({ recurrenceRule: { frequency: 'daily' } });
      expect(importable({ uid: 'u2', recurrenceRules: [{ frequency: 'daily' }] }, 'cal1')).not.toHaveProperty('recurrenceRules');
      expect(typeof importable({ title: 'No uid' }, 'cal1').uid).toBe('string');
    });

    it('exports a whole calendar as an .ics file', async () => {
      const saved: Blob[] = [];
      vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
        saved.push(blob as Blob);
        return 'blob:test';
      });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      await show(WEEK);
      await screen.findByRole('button', { name: /^Design review/ });
      await calendarMenu('Personal', 'Export as .ics');
      expect(click).toHaveBeenCalled();
      expect(saved).toHaveLength(1);
      const text = await saved[0]!.text();
      expect(text).toMatch(/^BEGIN:VCALENDAR/);
      expect(text).toContain('SUMMARY:Design review');
      expect(text).toContain('SUMMARY:Standup');
      expect(text).toMatch(/RRULE:FREQ=WEEKLY;COUNT=4/);
      expect(text).toContain('Personal');
    });
  });

  describe('time zones', () => {
    it('finds a zone by its city, under either of its names', async () => {
      const { ZonePicker } = await import('./pickers/ZonePicker');
      const picked: (string | null)[] = [];
      render(<ZonePicker label="Time zone" value="UTC" onChange={(zone) => picked.push(zone)} />);
      fireEvent.click(screen.getByRole('button', { name: /^Time zone: UTC/ }));
      const search = screen.getByRole('combobox', { name: 'Search time zones' });
      fireEvent.input(search, { target: { value: 'kolkata' } });
      fireEvent.click(screen.getByRole('option', { name: /^Kolkata · GMT\+05:30/ }));
      expect(picked).toEqual(['Asia/Kolkata']);
      fireEvent.click(screen.getByRole('button', { name: /^Time zone: UTC/ }));
      fireEvent.input(screen.getByRole('combobox', { name: 'Search time zones' }), { target: { value: 'calcutta' } });
      expect(screen.getByRole('option', { name: /^Kolkata · GMT\+05:30/ })).toBeTruthy();
      fireEvent.input(screen.getByRole('combobox', { name: 'Search time zones' }), { target: { value: 'nowhere at all' } });
      expect(screen.getByText('No time zone matches.')).toBeTruthy();
    });

    it('shows times in a pinned zone, and floating times as they are', async () => {
      await show(WEEK, (s) => s.put('CalendarEvent', [{ id: 'e5', '@type': 'Event', uid: 'e5@test', calendarIds: { cal1: true }, title: 'Floating yoga', start: '2026-12-16T07:00:00', duration: 'PT1H' }]));
      expect(await screen.findByRole('button', { name: /^Design review, .*10:00\s*–\s*11:00\s*AM/ })).toBeTruthy();
      expect(screen.getByRole('button', { name: /^Floating yoga, .*7:00\s*–\s*8:00\s*AM/ })).toBeTruthy();
      fireEvent.click(within(aside()).getByRole('button', { name: 'Calendar settings' }));
      const dialog = await screen.findByRole('dialog', { name: 'Calendar settings' });
      fireEvent.click(within(dialog).getByRole('button', { name: /^Show times in: / }));
      fireEvent.input(screen.getByRole('combobox', { name: 'Search time zones' }), { target: { value: 'kolkata' } });
      fireEvent.click(screen.getByRole('option', { name: /^Kolkata · GMT\+05:30/ }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(async () => expect(await getSetting('calendar.zone')).toBe('Asia/Kolkata'));
      // 10:00 UTC is 3:30 PM in Kolkata; the floating 7:00 stays 7:00.
      expect(await screen.findByRole('button', { name: /^Design review, .*3:30\s*–\s*4:30\s*PM/ })).toBeTruthy();
      expect(screen.getByRole('button', { name: /^Floating yoga, .*7:00\s*–\s*8:00\s*AM/ })).toBeTruthy();
    });
  });
});
