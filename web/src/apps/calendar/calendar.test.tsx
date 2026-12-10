// The Calendar screen against the engine and a fake JMAP server: the week with
// a repeat expanded, an event opened from a link (as notifications do), an
// invitation answered, a new event saved, and Aird's own copies shown as links.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests drive the engine against FakeJmap (engine/testing/index.ts); the rule lacks the test exception for sections
import { FakeJmap, startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { toasts, Toaster } from '@kit/toast';
import type * as ShellApi from '@shell';
import manifest from './manifest';

const nav = vi.hoisted(() => ({ to: null as ((url: string) => void) | null, urls: [] as string[] }));

vi.mock('@shell', async (importOriginal) => {
  const real = await importOriginal<typeof ShellApi>();
  return {
    ...real,
    navigate: (url: string) => {
      nav.urls.push(url);
      nav.to?.(url);
    },
    useMe: () => ({
      user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false },
      plugins: {},
      flags: {},
      mail: { primary: 'ana@example.com', shared: [] },
    }),
  };
});

const RIGHTS = {
  mayReadFreeBusy: true,
  mayReadItems: true,
  mayWriteAll: true,
  mayWriteOwn: true,
  mayUpdatePrivate: true,
  mayRSVP: true,
  mayShare: true,
  mayDelete: true,
};

const person = (address: string, extra: Record<string, unknown> = {}) => ({
  '@type': 'Participant',
  calendarAddress: `mailto:${address}`,
  sendTo: { imip: `mailto:${address}` },
  ...extra,
});

function seed(): FakeJmap {
  const server = new FakeJmap();
  server.put('Calendar', [{ id: 'cal1', name: 'Personal', color: '#3b82f6', isDefault: true, isSubscribed: true, isVisible: true, sortOrder: 0, myRights: RIGHTS }]);
  server.put('ParticipantIdentity', [{ id: 'pi1', name: 'Ana', calendarAddress: 'mailto:ana@example.com', isDefault: true }]);
  server.put('CalendarEvent', [
    { id: 'e1', '@type': 'Event', uid: 'e1@test', calendarIds: { cal1: true }, title: 'Design review', start: '2026-12-16T10:00:00', timeZone: 'UTC', duration: 'PT1H' },
    {
      id: 'e2',
      '@type': 'Event',
      uid: 'e2@test',
      calendarIds: { cal1: true },
      title: 'Standup',
      start: '2026-12-14T09:00:00',
      timeZone: 'UTC',
      duration: 'PT15M',
      recurrenceRules: [{ '@type': 'RecurrenceRule', frequency: 'weekly', count: 4 }],
    },
    {
      id: 'e3',
      '@type': 'Event',
      uid: 'e3@test',
      calendarIds: { cal1: true },
      title: 'Budget sync',
      start: '2026-12-17T14:00:00',
      timeZone: 'UTC',
      duration: 'PT30M',
      organizerCalendarAddress: 'mailto:ben@example.com',
      participants: {
        ben: person('ben@example.com', { name: 'Ben', roles: { owner: true, attendee: true }, participationStatus: 'accepted' }),
        ana: person('ana@example.com', { name: 'Ana', roles: { attendee: true }, participationStatus: 'needs-action', expectReply: true }),
      },
    },
    {
      id: 'e4',
      '@type': 'Event',
      uid: 'aird-list-abcdefghijklmnop-ana@example.com',
      calendarIds: { cal1: true },
      title: 'Send the invoice',
      start: '2026-12-18T00:00:00',
      showWithoutTime: true,
      duration: 'P1D',
    },
  ]);
  return server;
}

async function screenModule() {
  const route = manifest.routes[0];
  if (!route) throw new Error('no route');
  return (await route.load()).default;
}

function Routed({ Screen, initial }: Readonly<{ Screen: Awaited<ReturnType<typeof screenModule>>; initial: Record<string, string> }>) {
  const [query, setQuery] = useState(initial);
  nav.to = (url) => setQuery(Object.fromEntries(new URL(url, 'http://aird.test').searchParams));
  return <Screen params={{}} query={query} />;
}

async function show(initial: Record<string, string>, prepare?: (server: FakeJmap) => void) {
  const server = seed();
  prepare?.(server);
  startTestEngine({ server });
  const Screen = await screenModule();
  render(
    <>
      <Routed Screen={Screen} initial={initial} />
      <DialogHost />
      <Toaster />
    </>,
  );
  return server;
}

const setCalls = (server: FakeJmap) => server.requests.flatMap((request) => request.methodCalls).filter(([name]) => name === 'CalendarEvent/set');

describe('calendar screen', () => {
  beforeEach(() => {
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
  });
  afterEach(() => {
    stopEngine();
  });

  it('has its route, a heading, and the week with the repeat expanded', async () => {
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

  it("shows a list item's copy as a link to Lists, not as an event to edit", async () => {
    await show({ account: 'a1', event: 'e4' });
    const card = await screen.findByRole('article', { name: 'Send the invoice' });
    expect(within(card).getByText("This comes from an item in Lists. Change it there.")).toBeTruthy();
    expect(within(card).queryByRole('button', { name: 'Edit' })).toBeNull();
    fireEvent.click(within(card).getByRole('link', { name: 'Open in Lists' }));
    expect(nav.urls).toContain('/lists?note=abcdefghijklmnop');
  });
});
