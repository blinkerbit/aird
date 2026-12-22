// End-to-end notifications (docs/e2ee-format.md §8): the list shows the
// server's fallback until this device opens the sealed text, opens it with the
// place's push key, keeps the fallback when it can't, and the security kinds
// from the keys server (a new device, a reset).
import type { Signal } from '@preact/signals';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EngineModule from '@engine';
import { navigate } from '@shell';
import { forgetE2EE } from '@kit/e2ee/lib';
import { toasts, Toaster } from '@kit/toast';
import { toItem } from './data/api';
import { forgetOpened, shownText } from './data/sealed';
import { kindIcon } from './data/format';
import { unread } from './data/store';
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

const lib = vi.hoisted(() => ({
  state: null as unknown as Signal<string>,
  opened: new Map<string, { title: string; body: string; url?: string }>(),
  spaces: [] as string[],
}));
vi.mock('@lib/e2ee', async () => {
  const { signal: make } = await import('@preact/signals');
  lib.state = make('on');
  return {
    e2ee: { state: lib.state, me: make(null), deviceId: make('dev') },
    space: (id: string) => {
      lib.spaces.push(id);
      return {
        id,
        openPush: (push: { iv: string }) => {
          const text = lib.opened.get(push.iv);
          return text ? Promise.resolve(text) : Promise.reject(new Error('no_key'));
        },
      };
    },
  };
});

const sealedOf = (iv: string, space = 'list:groceries') => ({ v: 1 as const, space, e: 2, iv, ct: 'Q2lwaGVydGV4dEhlcmVXaXRoVGFn' });

let server: FakeNotifications;

function showPage() {
  return render(
    <>
      <NotificationsScreen params={{}} query={{}} />
      <Toaster />
    </>,
  );
}

beforeEach(async () => {
  await import('@lib/e2ee'); // the mock above makes lib.state
  forgetE2EE();
  forgetOpened();
  lib.opened.clear();
  lib.spaces = [];
  lib.state.value = 'on';
  unread.value = 0;
  vi.mocked(navigate).mockClear();
  server = new FakeNotifications([
    notification({
      id: 'n_sealed',
      kind: 'list.reminder',
      group: 'list:groceries:remind',
      title: 'Aird',
      body: 'A list reminder is due',
      url: '/notifications',
      actors: [],
      actorCount: 0,
      e2e: sealedOf('aaaaaaaaaaaaaaaa'),
    }),
    notification({ id: 'n_plain', kind: 'mention', group: 'chat:design', title: 'Design', body: 'Ravi mentioned you', url: '/chat?c=design' }),
  ]);
  engine.http = server.http;
});

afterEach(() => {
  toasts.value = [];
});

describe('reading sealed items', () => {
  it('keeps a valid sealed push and drops anything else', () => {
    const base = { id: 'n1', kind: 'mention', title: 'Aird', body: '', url: '/', createdAt: 1, updatedAt: 1 };
    expect(toItem({ ...base, e2e: sealedOf('aaaaaaaaaaaaaaaa') })?.e2e?.space).toBe('list:groceries');
    expect(toItem({ ...base, e2e: { ...sealedOf('aaaaaaaaaaaaaaaa'), v: 2 } })?.e2e).toBeUndefined();
    expect(toItem({ ...base, e2e: { ...sealedOf('aaaaaaaaaaaaaaaa'), space: 'nope' } })?.e2e).toBeUndefined();
    expect(toItem({ ...base, e2e: 'required-app-update' })?.e2e).toBeUndefined();
    const plain = toItem(base)!;
    expect(shownText(plain)).toEqual({ title: 'Aird', body: '', url: '/', sealed: null });
  });
});

describe('the list opens sealed text on the device', () => {
  it('shows the detailed text once opened, and opens its own url', async () => {
    lib.opened.set('aaaaaaaaaaaaaaaa', { title: 'Groceries', body: 'Reminder: buy milk', url: '/lists?id=groceries' });
    showPage();
    expect(await screen.findByText('Reminder: buy milk')).toBeTruthy();
    expect(screen.getByText('Groceries')).toBeTruthy();
    expect(screen.queryByText('A list reminder is due')).toBeNull();
    expect(lib.spaces).toContain('list:groceries');
    const row = screen.getByText('Groceries').closest('li') as HTMLElement;
    expect(row.dataset['sealed']).toBe('opened');
    expect(row.querySelector('a')?.getAttribute('href')).toBe('/lists?id=groceries');
    fireEvent.click(row.querySelector('a')!);
    expect(navigate).toHaveBeenCalledWith('/lists?id=groceries');
    // The plain item is untouched.
    expect(screen.getByText('Ravi mentioned you')).toBeTruthy();
  });

  it('keeps the fallback when this device has no key, marked locked', async () => {
    showPage();
    expect(await screen.findByText('A list reminder is due')).toBeTruthy();
    await waitFor(() => expect((screen.getByText('Aird').closest('li') as HTMLElement).dataset['sealed']).toBe('locked'));
    expect(screen.getByText('A list reminder is due')).toBeTruthy();
  });

  it('waits for the keys to start, then opens', async () => {
    lib.state.value = 'locked';
    lib.opened.set('aaaaaaaaaaaaaaaa', { title: 'Groceries', body: 'Reminder: buy milk' });
    showPage();
    expect(await screen.findByText('A list reminder is due')).toBeTruthy();
    expect((screen.getByText('Aird').closest('li') as HTMLElement).dataset['sealed']).toBe('opening');
    await act(async () => {
      lib.state.value = 'on';
      await Promise.resolve();
    });
    expect(await screen.findByText('Reminder: buy milk')).toBeTruthy();
  });

  it('never loads the keys code for plain items', async () => {
    server.items = server.items.filter((item) => !item.e2e);
    showPage();
    expect(await screen.findByText('Ravi mentioned you')).toBeTruthy();
    expect(lib.spaces).toEqual([]);
  });
});

describe('security alerts', () => {
  it('have their own icons and no mute entry', async () => {
    expect(kindIcon('keys.device')).toBe('shield');
    expect(kindIcon('keys.reset')).toBe('shield-alert');
    server.items = [
      notification({ id: 'n_dev', kind: 'keys.device', group: 'keys:device:d1', title: 'A new device can open your encrypted things', body: 'Chrome on Windows', url: '/profile/security', readAt: 1 }),
    ];
    showPage();
    expect(await screen.findByText('Chrome on Windows')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /More for/ })).toBeNull();
  });
});
