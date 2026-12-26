// The frame's notifications bell: above Account in the rail (opening the list
// beside the screen), an ordinary item in the phone's bottom bar, and its
// count on More when the bar has no room for it.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { LocationProvider } from 'preact-iso/router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RouteProps, SectionManifest } from '@contracts/section';
import type { Me } from '@contracts/wire.generated';
import { BreakpointScope, type Breakpoint } from '@kit/layout/breakpoint';
import { AppFrame } from './frame';
import { badges, manifests, me, panel, setBadge } from './state';

const view = (name: string) => () => Promise.resolve({ default: () => <p>{name} screen</p> });
const section = (id: string, order: number, extra: Partial<SectionManifest> = {}): SectionManifest => ({
  id,
  title: 'core.shell.nav',
  icon: 'mail',
  plugin: null,
  nav: { order, path: `/${id}` },
  routes: [{ path: `/${id}`, load: view(id) }],
  ...extra,
});

function PanelList({ query }: Readonly<RouteProps>) {
  return <p>{`list as ${query['view'] ?? 'page'}`}</p>;
}

const BELL: SectionManifest = {
  id: 'notifications',
  title: 'notifications.title',
  icon: 'bell',
  plugin: null,
  nav: { order: 35, path: '/notifications', badge: 'notifications' },
  routes: [{ path: '/notifications', load: () => Promise.resolve({ default: PanelList }) }],
};

const ME: Me = {
  user: { username: 'ana', displayName: 'Ana Silva', avatarUrl: '', isAdmin: false },
  plugins: {},
  flags: {},
  mail: { primary: 'ana@example.com', shared: [] },
  build: 'test',
};

function show(size: Breakpoint) {
  return render(
    <LocationProvider>
      <BreakpointScope.Provider value={size}>
        <AppFrame>
          <p>Screen</p>
        </AppFrame>
      </BreakpointScope.Provider>
    </LocationProvider>,
  );
}

beforeEach(() => {
  me.value = ME;
  history.replaceState(null, '', '/files');
});

afterEach(() => {
  panel.value = null;
  badges.value = new Map();
});

describe('the bell in the rail', () => {
  beforeEach(() => {
    manifests.value = [section('files', 10), section('mail', 20), BELL];
  });

  it('places the home link in the site banner on the rail', () => {
    for (const size of ['desktop', 'tablet'] as const) {
      const view = show(size);
      const banner = screen.getByRole('banner');
      expect(within(banner).getByRole('link', { name: 'Aird' }).getAttribute('href')).toBe('/');
      expect(within(banner).getByRole('navigation', { name: 'Sections' })).toBeTruthy();
      view.unmount();
    }
  });

  it('sits above Account with its count, not among the sections', () => {
    show('desktop');
    const nav = screen.getByRole('navigation', { name: 'Sections' });
    expect([...nav.querySelectorAll('a')].map((link) => link.getAttribute('href'))).toEqual(['/files', '/mail']);
    const bell = screen.getByRole('button', { name: 'Notifications' });
    const account = screen.getByRole('button', { name: 'Account' });
    expect(bell.closest('.shell-rail-end')).toBe(account.closest('.shell-rail-end'));
    // Just above Account.
    expect(bell.closest('.kit-tooltip-anchor')?.nextElementSibling).toBe(account);
    act(() => setBadge('notifications', 4));
    expect(screen.getByRole('button', { name: 'Notifications, 4' }).textContent).toBe('4');
    act(() => setBadge('notifications', 150));
    expect(screen.getByRole('button', { name: 'Notifications, 99+' })).toBeTruthy();
  });

  it('opens the list beside the screen, and closes it again', async () => {
    show('desktop');
    const bell = screen.getByRole('button', { name: 'Notifications' });
    expect(bell.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(bell);
    const side = await screen.findByRole('complementary', { name: 'Notifications' });
    expect(await within(side).findByText('list as panel')).toBeTruthy();
    expect(bell.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(bell);
    await waitFor(() => expect(screen.queryByRole('complementary')).toBeNull());
  });

  it('is there on tablets too', () => {
    show('tablet');
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeTruthy();
  });
});

describe('the bell on a phone', () => {
  it('is a bottom-bar item with its count', () => {
    manifests.value = [section('files', 10), section('mail', 20), BELL];
    show('phone');
    act(() => setBadge('notifications', 2));
    const bar = screen.getByRole('navigation', { name: 'Sections' });
    const link = within(bar).getByRole('link', { name: 'Notifications, 2' });
    expect(link.getAttribute('href')).toBe('/notifications');
    expect(screen.queryByRole('button', { name: /^Notifications/ })).toBeNull();
    expect(within(bar).getByRole('button', { name: 'More' })).toBeTruthy();
  });

  it('puts its count on More when the bar has no room for it', async () => {
    manifests.value = [section('files', 10), section('mail', 20), section('calendar', 30), section('chat', 31), BELL, section('lists', 50)];
    show('phone');
    const bar = screen.getByRole('navigation', { name: 'Sections' });
    expect(within(bar).queryByRole('link', { name: /Notifications/ })).toBeNull();
    act(() => setBadge('notifications', 3));
    const more = within(bar).getByRole('button', { name: 'More, 3' });
    expect(within(more).getByText('3')).toBeTruthy();
    fireEvent.click(more);
    const sheet = await screen.findByRole('dialog', { name: 'More' });
    expect(within(sheet).getByRole('link', { name: 'Notifications, 3' })).toBeTruthy();
    act(() => setBadge('notifications', 0));
    expect(within(bar).getByRole('button', { name: 'More' })).toBeTruthy();
  });
});
