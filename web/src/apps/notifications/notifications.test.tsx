// The Notifications section against a fake server: the list (days, merged
// items, opening, filters, read state, muting, paging, live updates), the
// panel's way to the full page, and the manifest.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EngineModule from '@engine';
import { closePanel, navigate, openLink, setBadge } from '@shell';
import { toasts, Toaster } from '@kit/toast';
import { changes, unread } from './data/store';
import manifest from './manifest';
import NotificationsScreen from './NotificationsScreen';
import { FakeNotifications, notification } from './test-server';

const engine = vi.hoisted(() => ({ http: null as EngineModule.Http | null, watch: () => ({ close: () => undefined }) }));
vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof EngineModule>()), getEngine: () => engine }));
vi.mock('@shell', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  navigate: vi.fn(),
  openLink: vi.fn(),
  closePanel: vi.fn(),
  setBadge: vi.fn(),
}));

// 19 Dec 2026, 15:00 local time.
const NOW = new Date(2026, 11, 19, 15, 0).getTime();
const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 0).getTime();

let server: FakeNotifications;

function seed() {
  return [
    notification({
      id: 'n_groceries',
      kind: 'list.changes',
      group: 'list:groceries',
      title: 'Groceries',
      body: 'Asha checked Milk and Eggs and added Bread',
      url: '/lists?id=groceries',
      actors: [
        { username: 'asha', name: 'Asha Rao' },
        { username: 'ravi', name: 'Ravi K' },
      ],
      actorCount: 5,
      count: 7,
      at: NOW - 5 * 60_000,
    }),
    notification({ id: 'n_mention', kind: 'mention', group: 'chat:design', title: 'Design', body: 'Ravi mentioned you', url: '/chat?c=design', actors: [{ username: 'ravi', name: 'Ravi K' }], at: at(18, 10) }),
    notification({ id: 'n_meet', kind: 'meet.invite', group: 'meet:review', title: 'Design review', body: 'Mon 10:00', url: '/meet?id=review', actors: [], actorCount: 0, at: at(12, 9), readAt: at(12, 10) }),
    notification({ id: 'n_new', kind: 'blink.reply', group: '', title: 'Something new', body: 'A kind this app does not know', url: '/', actors: [], actorCount: 0, at: at(11, 9) }),
  ];
}

function showPage() {
  return render(
    <>
      <NotificationsScreen params={{}} query={{}} />
      <Toaster />
    </>,
  );
}

const row = (title: string) => screen.getByText(title).closest('li') as HTMLElement;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  server = new FakeNotifications(seed());
  engine.http = server.http;
  unread.value = 0;
  vi.mocked(navigate).mockClear();
  vi.mocked(openLink).mockClear();
  vi.mocked(closePanel).mockClear();
  vi.mocked(setBadge).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  toasts.value = [];
});

describe('notifications manifest', () => {
  it('is for everyone, with a page, a badge, its setting and an always-on part', () => {
    expect(manifest).toMatchObject({ id: 'notifications', icon: 'bell', plugin: null, nav: { path: '/notifications', badge: 'notifications' } });
    expect(manifest.routes.map((route) => route.path)).toEqual(['/notifications']);
    expect(manifest.settings).toEqual([{ key: 'notify.kinds', default: {}, scope: 'account' }]);
    expect(manifest.alwaysOn).toBeTypeOf('function');
  });
});

describe('the list', () => {
  it('groups by day and shows merged items with their people and count', async () => {
    showPage();
    expect(await screen.findByText('Groceries')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Notifications' })).toBeTruthy();
    const days = screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
    expect(days).toEqual(['Today', 'Yesterday', 'Earlier']);
    expect(within(screen.getByRole('region', { name: 'Today' })).getByText('Groceries')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Yesterday' })).getByText('Design')).toBeTruthy();

    const groceries = row('Groceries');
    expect(within(groceries).getByText('7 updates')).toBeTruthy();
    expect(within(groceries).getByText('Asha Rao, Ravi K and 3 others')).toBeTruthy();
    expect(within(groceries).getByText('+3')).toBeTruthy();
    expect(groceries.querySelectorAll('.kit-avatar')).toHaveLength(2);
    expect(within(groceries).getByText('Asha checked Milk and Eggs and added Bread')).toBeTruthy();
    expect(within(groceries).getByText('Unread')).toBeTruthy();
    expect(groceries.querySelector('[data-icon="list-checks"]')).toBeTruthy();
    // One update by one person: no count.
    expect(within(row('Design')).queryByText(/updates?$/)).toBeNull();
    // Read: no dot. No people: the kind's icon. A kind this app doesn't know: the bell.
    expect(within(row('Design review')).queryByText('Unread')).toBeNull();
    expect(row('Design review').querySelector('[data-icon="calendar-clock"]')).toBeTruthy();
    expect(row('Something new').querySelector('[data-icon="bell"]')).toBeTruthy();
    expect(within(row('Something new')).getByText('A kind this app does not know')).toBeTruthy();
    // The unread count from the page reaches the badge.
    expect(setBadge).toHaveBeenLastCalledWith('notifications', 3);
  });

  it('opens an item with the router and marks it read', async () => {
    showPage();
    fireEvent.click(await screen.findByText('Groceries'));
    expect(navigate).toHaveBeenCalledWith('/lists?id=groceries');
    await waitFor(() => expect(server.writes()).toEqual([{ path: '/api/next/notifications/read', body: { ids: ['n_groceries'] } }]));
    await waitFor(() => expect(within(row('Groceries')).queryByText('Unread')).toBeNull());
    expect(setBadge).toHaveBeenLastCalledWith('notifications', 2);
    // An item already read just opens.
    fireEvent.click(screen.getByText('Design review'));
    expect(navigate).toHaveBeenLastCalledWith('/meet?id=review');
    expect(server.writes()).toHaveLength(1);
  });

  it('puts the dot back and says so when marking read fails', async () => {
    showPage();
    await screen.findByText('Groceries');
    server.failNext();
    fireEvent.click(screen.getByText('Design'));
    expect(navigate).toHaveBeenCalledWith('/chat?c=design');
    expect(await screen.findByText("Couldn't mark that read. Try again.")).toBeTruthy();
    expect(within(row('Design')).getByText('Unread')).toBeTruthy();
  });

  it('filters by kind', async () => {
    showPage();
    await screen.findByText('Groceries');
    const filters = screen.getByRole('group', { name: 'Show' });
    expect(within(filters).getAllByRole('button').map((chip) => chip.textContent)).toEqual(['All', 'Mentions', 'Lists', 'Meetings', 'Calendar']);
    expect(within(filters).getByRole('button', { name: 'All' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(filters).getByRole('button', { name: 'Mentions' }));
    await waitFor(() => expect(screen.queryByText('Groceries')).toBeNull());
    expect(screen.getByText('Design')).toBeTruthy();
    expect(within(filters).getByRole('button', { name: 'Mentions' }).getAttribute('aria-pressed')).toBe('true');
    expect(server.requests.filter((request) => request.path === '/api/next/notifications').map((request) => request.query['filter'])).toEqual(['all', 'mentions']);
    // Nothing for a filter: what would show there, and a way back.
    fireEvent.click(within(filters).getByRole('button', { name: 'Calendar' }));
    expect(await screen.findByText('Calendar invitations and bookings from other people show up here.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(await screen.findByText('Groceries')).toBeTruthy();
  });

  it('marks everything read', async () => {
    showPage();
    await screen.findByText('Groceries');
    expect(screen.getAllByText('Unread')).toHaveLength(3);
    const button = screen.getByRole('button', { name: 'Mark all read' });
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryAllByText('Unread')).toHaveLength(0));
    await waitFor(() => expect(server.writes()).toEqual([{ path: '/api/next/notifications/read', body: { all: true } }]));
    expect(setBadge).toHaveBeenLastCalledWith('notifications', 0);
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Mark all read' }).disabled).toBe(true));
  });

  it('turns pushes off for a list, then on again', async () => {
    showPage();
    await screen.findByText('Groceries');
    fireEvent.click(within(row('Groceries')).getByRole('button', { name: 'More for Groceries' }));
    expect(await screen.findByRole('menuitem', { name: 'Mark as read' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Turn off for this list' }));
    await waitFor(() => expect(server.writes()).toEqual([{ path: '/api/next/notifications/mute', body: { group: 'list:groceries', muted: true } }]));
    expect(await screen.findByText('No more pushes for this list. Its updates still show here.')).toBeTruthy();
    expect(within(row('Groceries')).getByRole('img', { name: 'Pushes off' })).toBeTruthy();

    fireEvent.click(within(row('Groceries')).getByRole('button', { name: 'More for Groceries' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Turn on again' }));
    await waitFor(() => expect(server.writes().at(-1)).toEqual({ path: '/api/next/notifications/mute', body: { group: 'list:groceries', muted: false } }));
    await waitFor(() => expect(within(row('Groceries')).queryByRole('img', { name: 'Pushes off' })).toBeNull());
  });

  it('names a meeting when turning one off, and knows groups already muted', async () => {
    server.muted.add('chat:design');
    showPage();
    await screen.findByText('Groceries');
    await waitFor(() => expect(within(row('Design')).getByRole('img', { name: 'Pushes off' })).toBeTruthy());
    fireEvent.click(within(row('Design review')).getByRole('button', { name: 'More for Design review' }));
    expect(await screen.findByRole('menuitem', { name: 'Turn off for this meeting' })).toBeTruthy();
    // Read already: no "Mark as read".
    expect(screen.queryByRole('menuitem', { name: 'Mark as read' })).toBeNull();
  });

  it('pages back with the cursor', async () => {
    server.pageSize = 2;
    showPage();
    await screen.findByText('Groceries');
    expect(screen.queryByText('Design review')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show older' }));
    expect(await screen.findByText('Design review')).toBeTruthy();
    expect(screen.getByText('Something new')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
    expect(server.requests.filter((request) => request.path === '/api/next/notifications').map((request) => request.query['before'] ?? null)).toEqual([null, 'c2']);
  });

  it('fetches the first page again on a live update, keeping older pages', async () => {
    server.pageSize = 2;
    showPage();
    await screen.findByText('Groceries');
    fireEvent.click(screen.getByRole('button', { name: 'Show older' }));
    await screen.findByText('Something new');
    server.items.push(notification({ id: 'n_poll', kind: 'poll.votes', group: 'poll:lunch', title: 'Lunch?', body: '4 new votes', url: '/polls?id=lunch', at: NOW - 60_000 }));
    act(() => {
      changes.value += 1;
    });
    expect(await screen.findByText('Lunch?')).toBeTruthy();
    expect(screen.getByText('Something new')).toBeTruthy();
    expect(screen.getByText('Design review')).toBeTruthy();
    expect(screen.getAllByText('Groceries')).toHaveLength(1);
    expect(row('Lunch?').querySelector('[data-icon="vote"]')).toBeTruthy();
  });

  it('invites rather than apologises when there is nothing yet', async () => {
    server.items = [];
    showPage();
    expect(await screen.findByText('Updates from other people gather here')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Choose what shows up' }));
    expect(navigate).toHaveBeenCalledWith('/profile/notifications');
  });

  it('offers to try again when the list cannot load', async () => {
    server.failNext();
    showPage();
    expect(await screen.findByText("Couldn't load your notifications")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Groceries')).toBeTruthy();
  });
});

describe('the panel', () => {
  it('shows only the list, opens items where they belong and goes to the full page', async () => {
    render(<NotificationsScreen params={{}} query={{ view: 'panel' }} />);
    await screen.findByText('Groceries');
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    expect(screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual(['Today', 'Yesterday', 'Earlier']);
    fireEvent.click(screen.getByText('Design'));
    expect(openLink).toHaveBeenCalledWith('/chat?c=design');
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open full page' }));
    expect(closePanel).toHaveBeenCalledWith('notifications');
    expect(navigate).toHaveBeenCalledWith('/notifications');
  });
});
