// Shared by the Calendar screen tests: the seeded data, the '@shell' stand-ins
// and the screen rendered with the dialog and toast hosts. Tests make the
// FakeJmap themselves (only *.test.tsx files import '@engine/testing') and
// pass it in. In a test file:
//
//   vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));
import { configure, render } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { vi } from 'vitest';
import { DialogHost } from '@kit/dialog';
import { Toaster } from '@kit/toast';
import type { Me } from '@contracts/wire.generated';
import type * as ShellApi from '@shell';

// The screen's data arrives through the engine and FakeJmap in several
// requests, which can take a few seconds on a busy machine (the server is
// shared): wait up to 4 s for each thing, not 1 s, and give a test 15 s, not 5 s.
configure({ asyncUtilTimeout: 4000 });
vi.setConfig({ testTimeout: 15_000 });

/** Where the screen navigated, and the hook that moves the rendered screen there. */
export const nav = { to: null as ((url: string) => void) | null, urls: [] as string[] };

/** The flags ana has (tests switch the Planner on here; put them back afterwards). */
export const meFlags: Record<string, boolean> = {};

/** '@shell' with navigation recorded and ana signed in. */
export function mockShell(real: typeof ShellApi): typeof ShellApi {
  return {
    ...real,
    navigate: (url: string) => {
      nav.urls.push(url);
      nav.to?.(url);
    },
    useMe: (): Me => ({
      user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false },
      plugins: {},
      flags: { ...meFlags },
      mail: { primary: 'ana@example.com', shared: [] },
      build: 'test',
    }),
  };
}

export const RIGHTS = {
  mayReadFreeBusy: true,
  mayReadItems: true,
  mayWriteAll: true,
  mayWriteOwn: true,
  mayUpdatePrivate: true,
  mayRSVP: true,
  mayShare: true,
  mayDelete: true,
};

export const person = (address: string, extra: Record<string, unknown> = {}) => ({
  '@type': 'Participant',
  calendarAddress: `mailto:${address}`,
  sendTo: { imip: `mailto:${address}` },
  ...extra,
});

type Rows = readonly Record<string, unknown>[];

/** The parts of FakeJmap these helpers use. */
export interface FakeServer {
  put(type: string, records: Rows): void;
  readonly requests: readonly { readonly methodCalls: readonly (readonly [string, Record<string, unknown>, string])[] }[];
}

/**
 * ana's calendar "Personal" (cal1), her identity, and four events in the week
 * of Wed 16 Dec 2026 (UTC): e1 Design review (Wed 10:00), e2 Standup (weekly
 * from Mon 14 Dec 9:00, four times), e3 Budget sync (Thu 14:00, ben invites
 * ana, no answer yet), e4 Send the invoice (Fri, all day, a copy of a list item).
 */
export function seedCalendar(server: FakeServer): void {
  // eslint-disable-next-line no-restricted-syntax -- a calendar's colour as JMAP stores it, not a style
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
      recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly', count: 4 },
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
}

async function screenModule() {
  const { default: manifest } = await import('./manifest');
  const route = manifest.routes[0];
  if (!route) throw new Error('no route');
  return (await route.load()).default;
}

type Screen = Awaited<ReturnType<typeof screenModule>>;

/** Load the screen's code once up front (in beforeAll), so the first test's waits don't time out on it. */
export async function warmUp(): Promise<void> {
  await screenModule();
}

function Routed({ Screen, initial }: Readonly<{ Screen: Screen; initial: Record<string, string> }>) {
  const [query, setQuery] = useState(initial);
  nav.to = (url) => setQuery(Object.fromEntries(new URL(url, 'http://aird.test').searchParams));
  return <Screen params={{}} query={query} />;
}

/** The screen at `initial` (its query), with the dialog and toast hosts. Start the engine first. */
export async function renderScreen(initial: Record<string, string>) {
  const Screen = await screenModule();
  return render(
    <>
      <Routed Screen={Screen} initial={initial} />
      <DialogHost />
      <Toaster />
    </>,
  );
}

/** Every JMAP call of `method` the screen made, with its arguments. */
export const callsOf = (server: FakeServer, method: string) => server.requests.flatMap((request) => request.methodCalls).filter(([name]) => name === method);
