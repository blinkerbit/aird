// Profile → Security → End-to-end encryption against a fake lib/e2ee and a
// fake server: shown only with the flag; off says what it is and turns on;
// on lists devices (this one marked, rename, remove), approves a new device by
// its six words, adds a passkey and sets a passphrase, shows safety numbers
// and key changes, and says what the server can still see.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { forgetE2EE } from '@kit/e2ee/lib';
import { fakeE2EE, resetFakeE2EE } from '@kit/e2ee/testing';
import { toasts, Toaster } from '@kit/toast';
import type { PendingDevice } from '@lib/e2ee/types';
import type * as ShellApi from '@shell';
import type { AccountOverview } from '../../api';
import { SecurityPage } from '../security';
import type { KeyDevice } from './api';
import { approvedText } from './devices';
import { digitGroups } from './safety';
import { E2EECard } from '.';

vi.mock('@lib/e2ee', () => import('@kit/e2ee/testing').then((m) => m.fakeE2EEModule));

const nav = vi.hoisted(() => ({ urls: [] as string[], signedOut: 0, me: null as Me | null }));
vi.mock('@shell', async (importOriginal) => {
  const real = await importOriginal<typeof ShellApi>();
  return {
    ...real,
    useMe: () => nav.me,
    navigate: (url: string) => {
      nav.urls.push(url);
    },
    signOut: () => {
      nav.signedOut += 1;
      return Promise.resolve();
    },
  };
});

const ME: Me = {
  user: { username: 'ana', displayName: 'Ana Silva', avatarUrl: '', isAdmin: false },
  plugins: {},
  flags: { e2ee: true },
  mail: { primary: 'ana@example.com', shared: [] },
  build: 'test',
};

const ACCOUNT: AccountOverview = {
  username: 'ana',
  displayName: 'Ana Silva',
  role: 'user',
  token: false,
  createdAt: '2026-01-05 10:00:00',
  lastLogin: '2026-12-09T08:30:00+00:00',
  password: { kind: 'local', url: null },
  recovery: null,
  storage: { usedBytes: 0, quotaBytes: 0 },
  avatar: { url: '/api/avatar/ana', hasPhoto: false, color: 2, colors: ['#111111', '#222222', '#333333'] },
  passkeys: false,
  mail: true,
} as unknown as AccountOverview;

const DAY = 86_400_000;
const NOW = Date.now();
const DEVICES: KeyDevice[] = [
  { id: 'dev-this', state: 'active', name: 'Firefox on Linux', platform: 'web', created: NOW - 9 * DAY, approvedAt: NOW - 9 * DAY, approvedBy: 'self:setup', lastSeen: NOW, this: true },
  { id: 'dev-phone', state: 'active', name: 'Android phone', platform: 'android', created: NOW - 3 * DAY, approvedAt: NOW - 3 * DAY, approvedBy: 'dev-this', lastSeen: NOW - DAY },
  { id: 'dev-new', state: 'pending', name: 'Chrome on Windows', platform: 'web', created: NOW - 60_000 },
];

const PENDING: PendingDevice = { id: 'dev-new', user: 'ana', name: 'Chrome on Windows', platform: 'web', created: NOW - 60_000, fingerprint: 'abc' } as PendingDevice;

function on(unlocks: readonly string[] = ['recovery', 'passphrase']) {
  resetFakeE2EE('on', { state: 'on', unlocks: unlocks.map((kind) => ({ kind, id: kind, params: kind === 'passkey' ? { name: 'Laptop key' } : {} })) } as never);
  fakeE2EE.impl.keyChanges = () => Promise.resolve([]);
}

function show() {
  const { server, engine } = startTestEngine();
  fakeE2EE.http = engine.http;
  server.route('GET', '/api/keys/devices', () => DEVICES);
  render(
    <>
      <E2EECard />
      <DialogHost />
      <Toaster />
    </>,
  );
  return server;
}

beforeEach(() => {
  forgetE2EE();
  resetFakeE2EE('off');
  nav.me = ME;
  nav.urls = [];
  nav.signedOut = 0;
  history.replaceState(null, '', '/profile/security');
});

afterEach(() => {
  cleanup();
  stopEngine();
  toasts.value = [];
  nav.me = null;
});

describe('on the Security page', () => {
  it('shows only with the e2ee flag', async () => {
    startTestEngine();
    nav.me = { ...ME, flags: { e2ee: false } };
    const { unmount } = render(<SecurityPage account={ACCOUNT} />);
    expect(screen.queryByText('End-to-end encryption')).toBeNull();
    unmount();
    nav.me = ME;
    render(<SecurityPage account={ACCOUNT} />);
    expect(await screen.findByRole('button', { name: 'Turn on' })).toBeTruthy();
  });
});

describe('E2EECard', () => {
  it('when off, explains and turns on', async () => {
    show();
    const turnOn = await screen.findByRole('button', { name: 'Turn on' });
    expect(screen.getByRole('status').textContent).toContain('Off');
    expect(document.body.textContent).toContain('not even the admin');
    fireEvent.click(turnOn);
    expect(nav.urls).toEqual(['/keys/setup']);
  });

  it('when this device waits, links to approving it', async () => {
    resetFakeE2EE('pending');
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve this device' }));
    expect(nav.urls).toEqual(['/keys/approve']);
  });

  it('lists devices with this one marked', async () => {
    on();
    show();
    const list = await waitFor(() => {
      const found = document.querySelector('.e2ee-devices');
      if (!found) throw new Error('no list yet');
      return found as HTMLElement;
    });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[0]?.textContent).toContain('This device');
    expect(rows[0]?.textContent).toContain('when you turned it on');
    expect(rows[1]?.textContent).toContain('Android app');
    expect(rows[1]?.textContent).toContain('by Firefox on Linux');
    expect(rows[2]?.textContent).toContain('Waiting for approval');
  });

  it('renames a device', async () => {
    on();
    const server = show();
    const patch = vi.fn(() => ({ ok: true }));
    server.route('PATCH', '/api/keys/devices/dev-phone', patch);
    fireEvent.click(await screen.findByRole('button', { name: 'Rename Android phone' }));
    const dialog = await screen.findByRole('dialog', { name: 'Rename this device' });
    fireEvent.input(within(dialog).getByLabelText('Device name'), { target: { value: 'Work phone' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Work phone')).toBeTruthy();
    const request = (patch.mock.calls[0] as unknown as [{ body: unknown; headers: Headers }])[0];
    expect(request.body).toEqual({ name: 'Work phone' });
    expect(request.headers.get('X-Aird-Device')).toBe('dev-this');
    // A write: lib/e2ee's keysRequest signs it (the fake signs with 'fake-sig').
    expect(request.headers.get('X-Aird-Device-Sig')).toBe('fake-sig');
  });

  it('removes another device after saying what happens', async () => {
    on();
    const remove = vi.fn(() => Promise.resolve());
    fakeE2EE.impl.removeDevice = remove;
    show();
    const row = (await screen.findByText('Android phone')).closest('li') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: 'Remove' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove Android phone?' });
    expect(dialog.textContent).toContain("can't open your encrypted things anymore");
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith('dev-phone'));
    await waitFor(() => expect(screen.queryByText('Android phone')).toBeNull());
    expect(nav.signedOut).toBe(0);
  });

  it('removing this device signs out', async () => {
    on();
    fakeE2EE.impl.removeDevice = () => Promise.resolve();
    show();
    const row = (await screen.findByText('Firefox on Linux')).closest('li') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: 'Remove' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove Firefox on Linux?' });
    expect(dialog.textContent).toContain('This device gets signed out');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(nav.signedOut).toBe(1));
  });

  it('approves a device by its six words, after showing which one', async () => {
    on();
    const find = vi.fn(() => Promise.resolve(PENDING));
    const approve = vi.fn(() => Promise.resolve());
    fakeE2EE.impl.findPending = find;
    fakeE2EE.impl.approve = approve;
    Object.defineProperty(globalThis.navigator, 'mediaDevices', { configurable: true, value: undefined });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve a device' }));
    const dialog = await screen.findByRole('dialog', { name: 'Approve a device' });
    fireEvent.click(within(dialog).getByRole('tab', { name: 'Type six words' }));
    fireEvent.input(within(dialog).getByLabelText('The six words'), { target: { value: 'zoo zone youth wrist wrap wurth' } });
    expect(await within(dialog).findByText('Word 6, “wurth”, isn\'t one of the code words.')).toBeTruthy();
    fireEvent.input(within(dialog).getByLabelText('The six words'), { target: { value: 'Zoo zone youth wrist wrap worth' } });
    await waitFor(() => expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Find the device' }).disabled).toBe(false));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Find the device' }));
    expect(await within(dialog).findByText('Is this your device?')).toBeTruthy();
    expect(find).toHaveBeenCalledWith({ words: ['zoo', 'zone', 'youth', 'wrist', 'wrap', 'worth'] });
    expect(dialog.textContent).toContain('Chrome on Windows');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(approve).toHaveBeenCalledWith(PENDING));
    expect(await screen.findByText('Approved Chrome on Windows')).toBeTruthy();
  });

  it('says when no device waits with that code', async () => {
    on();
    fakeE2EE.impl.findPending = () => Promise.resolve(null);
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve a device' }));
    const dialog = await screen.findByRole('dialog', { name: 'Approve a device' });
    fireEvent.click(within(dialog).getByRole('tab', { name: 'Type six words' }));
    fireEvent.input(within(dialog).getByLabelText('The six words'), { target: { value: 'zoo zone youth wrist wrap worth' } });
    await waitFor(() => expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Find the device' }).disabled).toBe(false));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Find the device' }));
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(dialog.textContent).toContain('No device is waiting with that code');
  });

  it('adds a passkey and sets a passphrase', async () => {
    on(['recovery']);
    const addPasskey = vi.fn(() => Promise.resolve());
    const setPassphrase = vi.fn(() => Promise.resolve());
    fakeE2EE.impl.addPasskey = addPasskey;
    fakeE2EE.impl.setPassphrase = setPassphrase;
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Add a passkey' }));
    await waitFor(() => expect(addPasskey).toHaveBeenCalledOnce());
    expect(await screen.findByText('Passkey added')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Set one' }));
    const dialog = await screen.findByRole('dialog', { name: 'Set a passphrase' });
    fireEvent.input(within(dialog).getByLabelText('Passphrase'), { target: { value: 'short' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('Use at least 10 characters.')).toBeTruthy();
    expect(setPassphrase).not.toHaveBeenCalled();
    fireEvent.input(within(dialog).getByLabelText('Passphrase'), { target: { value: 'purple tractor Mango 41 seaside' } });
    fireEvent.input(within(dialog).getByLabelText('Type it again'), { target: { value: 'purple tractor Mango 41 seaside' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(setPassphrase).toHaveBeenCalledWith('purple tractor Mango 41 seaside'));
    expect(await screen.findByText('Passphrase set')).toBeTruthy();
  });

  it('opens a new recovery kit', async () => {
    on();
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Make a new recovery kit' }));
    expect(nav.urls).toEqual(['/keys/kit']);
  });

  it('shows the safety number for ?safety=<user>, and clears a key change', async () => {
    on();
    history.replaceState(null, '', '/profile/security?safety=ben');
    const digits = '123451234512345123451234512345123451234512345123451234512345';
    fakeE2EE.impl.safetyNumber = vi.fn(() => Promise.resolve({ digits, qr: 'aird-safety:xyz', changed: true }));
    const accept = vi.fn(() => Promise.resolve());
    fakeE2EE.impl.acceptKeyChange = accept;
    show();
    const number = await screen.findByLabelText('Safety number with ben');
    expect(number.querySelectorAll('span')).toHaveLength(12);
    expect(screen.getByRole('img', { name: 'Safety number with ben as a QR code' })).toBeTruthy();
    const warning = within(number.closest('.e2ee-safety') as HTMLElement).getByRole('alert');
    expect(warning.textContent).toContain("ben's keys changed.");
    expect(within(warning).queryByRole('link')).toBeNull();
    fireEvent.click(within(warning).getByRole('button', { name: 'I checked' }));
    await waitFor(() => expect(accept).toHaveBeenCalledWith('ben'));
  });

  it('lists people whose keys changed', async () => {
    on();
    fakeE2EE.impl.keyChanges = () => Promise.resolve([{ user: 'cy', at: NOW, kind: 'reset' }]);
    fakeE2EE.impl.safetyNumber = () => Promise.resolve({ digits: '1'.repeat(60), qr: 'q', changed: true });
    show();
    expect(await screen.findByText('Keys that changed')).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: 'Check safety number' }));
    expect(await screen.findByLabelText('Safety number with cy')).toBeTruthy();
  });

  it('says what the server can still see', async () => {
    on();
    show();
    expect(await screen.findByText('What the server can still see')).toBeTruthy();
    const text = document.body.textContent ?? '';
    for (const part of ['Who is in each chat', 'Sizes and counts.', 'ordinary Files', 'Public']) expect(text).toContain(part);
  });
});

describe('device lines', () => {
  it('say how each was approved', () => {
    const base = DEVICES[1] as KeyDevice;
    expect(approvedText({ ...base, approvedBy: 'self:recovery', approvedAt: null }, DEVICES)).toBe('with the recovery kit');
    expect(approvedText({ ...base, approvedBy: 'self:unlock', approvedAt: null }, DEVICES)).toBe('by unlocking it there');
    expect(approvedText({ ...base, approvedBy: 'gone', approvedAt: null }, DEVICES)).toBe('');
  });

  it('safety digits come in twelve groups of five', () => {
    expect(digitGroups('12345 67890'.repeat(6))).toHaveLength(12);
  });
});

