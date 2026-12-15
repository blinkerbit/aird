// The Calendar screen against the engine and a fake JMAP server: the week with
// a repeat expanded, an event opened from a link (as notifications do), an
// invitation answered, a new event saved, and Aird's own copies shown as links.
import { fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests drive the engine against FakeJmap (engine/testing/index.ts); the rule lacks the test exception for sections
import { FakeJmap, startTestEngine } from '@engine/testing';
import { toasts } from '@kit/toast';
import { callsOf, nav, renderScreen, seedCalendar } from './fixtures';
import manifest from './manifest';

vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));

async function show(initial: Record<string, string>, prepare?: (server: FakeJmap) => void) {
  const server = new FakeJmap();
  seedCalendar(server);
  prepare?.(server);
  startTestEngine({ server });
  await renderScreen(initial);
  return server;
}

const setCalls = (server: FakeJmap) => callsOf(server, 'CalendarEvent/set');

describe('calendar screen', () => {
  beforeEach(() => {
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    stopEngine();
  });

  it('has its route, a heading, and the week with the repeat expanded', async () => {
    // Only an invitation still to come waits for an answer: keep "now" before the seeded week.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T08:00:00Z') });
    expect(manifest.routes[0]?.path).toBe('/calendar');
    await show({ view: 'week', date: '2026-12-16' });
    expect(screen.getByRole('heading', { level: 1, name: 'Calendar' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: /Design review/ })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^Standup/ })).toHaveLength(1);
    // In the week, and waiting for my answer in the side column.
    expect(screen.getAllByRole('button', { name: /Budget sync/ })).toHaveLength(2);
    expect(within(screen.getByRole('navigation', { name: 'Calendars and invitations' })).getByRole('button', { name: /Budget sync/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Send the invoice/ })).toBeTruthy();
  });

  it('opens an event from its link and answers the invitation', async () => {
    const server = await show({ account: 'a1', event: 'e3' });
    const card = await screen.findByRole('article', { name: 'Budget sync' });
    expect(within(card).getByText(/Ben/)).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: 'Yes' }));
    await waitFor(() => {
      const participants = server.get('CalendarEvent', 'e3')?.participants as Record<string, { participationStatus?: string }> | undefined;
      expect(participants?.ana?.participationStatus).toBe('accepted');
    });
    // The organiser gets the answer by email.
    expect(setCalls(server).some(([, args]) => (args as { sendSchedulingMessages?: boolean }).sendSchedulingMessages === true)).toBe(true);
  });

  it('saves a new event', async () => {
    const server = await show({ view: 'week', date: '2026-12-16' });
    await screen.findByRole('button', { name: /Design review/ });
    fireEvent.click(screen.getAllByRole('button', { name: 'New event' })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'New event' });
    fireEvent.input(within(dialog).getByLabelText('Title'), { target: { value: 'Planning' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(server.all('CalendarEvent').some((event) => event.title === 'Planning')).toBe(true));
    const created = server.all('CalendarEvent').find((event) => event.title === 'Planning')!;
    expect(created.calendarIds).toEqual({ cal1: true });
  });

  it('opens a new event asked for before the calendars arrived, once they have', async () => {
    let release = () => undefined as void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await show({ view: 'week', date: '2026-12-16' }, (server) => {
      server.route('GET', '/api/mail/jmap', async () => {
        await gate;
        return server.session();
      });
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'New event' })[0]!);
    expect(screen.queryByRole('dialog', { name: 'New event' })).toBeNull();
    release();
    expect(await screen.findByRole('dialog', { name: 'New event' })).toBeTruthy();
    // Not "you don't have a calendar": it only had to wait.
    expect(toasts.value).toHaveLength(0);
  });

  it("shows a list item's copy as a link to Lists, not as an event to edit", async () => {
    await show({ account: 'a1', event: 'e4' });
    const card = await screen.findByRole('article', { name: 'Send the invoice' });
    expect(within(card).getByText("This comes from an item in Lists. Change it there.")).toBeTruthy();
    expect(within(card).queryByRole('button', { name: 'Edit' })).toBeNull();
    fireEvent.click(within(card).getByRole('link', { name: 'Open in Lists' }));
    expect(nav.urls).toContain('/lists?note=abcdefghijklmnop');
  });
});
