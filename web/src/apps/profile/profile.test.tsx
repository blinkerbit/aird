// Profile against a fake server: each page's main path, what it says when the
// server refuses, and the access-token view.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { toasts, Toaster } from '@kit/toast';
import { getSetting } from '@shell';
import type { AccountOverview, AccountSession, AppPasswordList } from './api';
import manifest from './manifest';
import { deviceName } from './pages/sessions';
import ProfileScreen from './ProfileScreen';
import { resetProfileState } from './state';

const ANA: AccountOverview = {
  username: 'ana',
  displayName: 'Ana Lima',
  role: 'user',
  token: false,
  createdAt: '2026-01-05 10:00:00',
  lastLogin: '2026-12-09T08:30:00+00:00',
  password: { kind: 'local', url: null },
  recovery: { email: null, pending: null, domain: 'example.test' },
  storage: { usedBytes: 512 * 1024 * 1024, quotaBytes: 1024 * 1024 * 1024 },
  avatar: { url: '/api/avatar/ana', hasPhoto: false, color: 2, colors: ['#111111', '#222222', '#333333'] },
  passkeys: false,
  mail: true,
};

function refuse(status: number, error: string, detail?: string): never {
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- the fake server answers with an error this way
  throw new Response(JSON.stringify(detail ? { error, detail } : { error }), { status, headers: { 'Content-Type': 'application/json' } });
}

function show(page: string, account: AccountOverview = ANA) {
  const { server } = startTestEngine();
  server.route('GET', '/api/account', () => account);
  render(
    <>
      <ProfileScreen params={{ page }} query={{}} />
      <DialogHost />
      <Toaster />
    </>,
  );
  return server;
}

beforeEach(() => {
  resetProfileState();
});

afterEach(() => {
  stopEngine();
  toasts.value = [];
  document.body.innerHTML = '';
});

describe('profile manifest', () => {
  it('has no nav item, one route, and declares the shared quiet hours', () => {
    expect(manifest.nav).toBeUndefined();
    expect(manifest.routes.map((route) => route.path)).toEqual(['/profile/:page?']);
    expect(manifest.settings).toEqual([{ key: 'notify.quiet_hours', default: null, scope: 'account' }]);
  });
});

describe('account page', () => {
  it('shows who you are and your storage, and suggests someone for an invite', async () => {
    const server = show('account');
    const sent = vi.fn((request: { body: unknown }) => ({ email: (request.body as { email: string }).email.toLowerCase() }));
    server.route('POST', '/api/account/nominations', sent);
    expect(await screen.findByText('Ana Lima')).toBeTruthy();
    expect(screen.getByText('Member')).toBeTruthy();
    expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('50');
    fireEvent.input(screen.getByLabelText('Their email address'), { target: { value: 'Bo@Example.org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Suggest' }));
    expect(await screen.findByText('Suggested bo@example.org. An admin will decide.')).toBeTruthy();
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it('says why a suggestion was refused', async () => {
    const server = show('account');
    server.route('POST', '/api/account/nominations', () => refuse(409, 'conflict', 'email_taken'));
    fireEvent.input(await screen.findByLabelText('Their email address'), { target: { value: 'bo@example.org' } });
    fireEvent.keyDown(screen.getByLabelText('Their email address'), { key: 'Enter' });
    expect(await screen.findByText('That email address is already in use.')).toBeTruthy();
  });

  it('saves the colour behind your initials', async () => {
    const server = show('account');
    const style = vi.fn(() => ({ ok: true, url: '/api/avatar/ana', photo: false }));
    server.route('POST', '/api/profile/avatar/style', style);
    const colours = await screen.findByRole('radiogroup', { name: 'Colour behind your initials' });
    fireEvent.click(within(colours).getByRole('radio', { name: 'Colour 1' }));
    await waitFor(() => expect(style).toHaveBeenCalledTimes(1));
    const form = (style.mock.calls[0] as unknown as [{ body: FormData }])[0].body;
    expect(form.get('action')).toBe('color');
    expect(form.get('color')).toBe('0');
  });

  it('shows only a note for an access-token sign-in, and no security pages', async () => {
    show('account', { ...ANA, token: true, password: { kind: 'none', url: null }, recovery: null, storage: null, avatar: null, mail: false });
    expect(await screen.findByText('Signed in with an access token')).toBeTruthy();
    const nav = screen.getByRole('navigation');
    expect(within(nav).queryByText('Password and security')).toBeNull();
    expect(within(nav).getByText('Appearance')).toBeTruthy();
  });
});

describe('security page', () => {
  it('changes the password and says how many devices were signed out', async () => {
    const server = show('security');
    const change = vi.fn(() => ({ signedOutOthers: 1 }));
    server.route('POST', '/api/account/password', change);
    fireEvent.input(await screen.findByLabelText('Current password'), { target: { value: 'Old-password-1!' } });
    fireEvent.input(screen.getByLabelText('New password'), { target: { value: 'New-password-2?' } });
    fireEvent.input(screen.getByLabelText('New password again'), { target: { value: 'New-password-2?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
    expect(await screen.findByText('Password changed. 1 other device was signed out.')).toBeTruthy();
    expect((change.mock.calls[0] as unknown as [{ body: unknown }])[0].body).toEqual({ current: 'Old-password-1!', new: 'New-password-2?' });
    expect(screen.getByLabelText<HTMLInputElement>('Current password').value).toBe('');
  });

  it('says what was wrong and keeps the form', async () => {
    const server = show('security');
    server.route('POST', '/api/account/password', () => refuse(400, 'bad_request', 'password_wrong'));
    fireEvent.input(await screen.findByLabelText('Current password'), { target: { value: 'nope' } });
    fireEvent.input(screen.getByLabelText('New password'), { target: { value: 'New-password-2?' } });
    fireEvent.input(screen.getByLabelText('New password again'), { target: { value: 'New-password-2?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
    expect(await screen.findByText("Your current password isn't right.")).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('New password').value).toBe('New-password-2?');
  });

  it('flags new passwords that differ before sending', async () => {
    const server = show('security');
    const change = vi.fn(() => ({ signedOutOthers: 0 }));
    server.route('POST', '/api/account/password', change);
    fireEvent.input(await screen.findByLabelText('Current password'), { target: { value: 'a' } });
    fireEvent.input(screen.getByLabelText('New password'), { target: { value: 'New-password-2?' } });
    fireEvent.input(screen.getByLabelText('New password again'), { target: { value: 'New-password-3?' } });
    expect(screen.getAllByText('The two new passwords are different.').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
    await waitFor(() => expect(change).not.toHaveBeenCalled());
  });

  it('sends people with an Aird account (Authentik) there instead', async () => {
    show('security', { ...ANA, password: { kind: 'authentik', url: '/if/flow/default-password-change/' } });
    const link = await screen.findByRole('link', { name: /Change it in your Aird account/ });
    expect(link.getAttribute('href')).toBe('/if/flow/default-password-change/');
    expect(screen.queryByLabelText('Current password')).toBeNull();
  });

  it('changes the recovery email with a code', async () => {
    const server = show('security');
    let state = { email: null as string | null, pending: null as string | null, domain: 'example.test' };
    server.route('POST', '/api/account/recovery-email', (request) => {
      state = { ...state, pending: (request.body as { email: string }).email };
      return state;
    });
    server.route('POST', '/api/account/recovery-email/confirm', () => {
      state = { ...state, email: state.pending, pending: null };
      return state;
    });
    server.route('GET', '/api/account', () => ({ ...ANA, recovery: state }));
    fireEvent.input(await screen.findByRole('textbox', { name: 'Recovery email' }), { target: { value: 'ana@elsewhere.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }));
    expect(await screen.findByText('We sent a code to ana@elsewhere.test. Enter it below.')).toBeTruthy();
    fireEvent.input(await screen.findByLabelText('Code from the email'), { target: { value: '12 34 56' } });
    expect(screen.getByLabelText<HTMLInputElement>('Code from the email').value).toBe('123456');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('Your recovery email is now ana@elsewhere.test.')).toBeTruthy();
  });

  it('shows how many tries a wrong code leaves', async () => {
    const server = show('security', { ...ANA, recovery: { email: null, pending: 'ana@elsewhere.test', domain: 'example.test' } });
    server.route('POST', '/api/account/recovery-email/confirm', () => refuse(400, 'bad_request', 'code_wrong:2'));
    fireEvent.input(await screen.findByLabelText('Code from the email'), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText("That code isn't right. 2 tries left.")).toBeTruthy();
  });
});

const SESSIONS: readonly AccountSession[] = [
  {
    handle: 'a'.repeat(32),
    client: 'web',
    device: 'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0',
    ip: '192.0.2.10',
    createdAt: '2026-12-09T08:00:00+00:00',
    lastActiveAt: '2026-12-10T08:00:00+00:00',
    expiresAt: null,
    current: true,
  },
  {
    handle: 'b'.repeat(32),
    client: 'android',
    device: 'okhttp/4',
    ip: null,
    createdAt: '2026-11-01T08:00:00+00:00',
    lastActiveAt: '2026-12-01T08:00:00+00:00',
    expiresAt: null,
    current: false,
  },
];

describe('sessions page', () => {
  it('names devices', () => {
    expect(deviceName(SESSIONS[0]!)).toBe('Firefox on Linux');
    expect(deviceName(SESSIONS[1]!)).toBe('Aird app on Android');
    expect(deviceName({ client: 'web', device: '' })).toBe('Unknown device');
  });

  it('lists devices and signs another one out', async () => {
    const server = show('sessions');
    server.route('GET', '/api/account/sessions', () => ({ items: SESSIONS }));
    const ended = vi.fn(() => ({ signedOut: false }));
    server.route('DELETE', `/api/account/sessions/${'b'.repeat(32)}`, ended);
    const phone = (await screen.findByText('Aird app on Android')).closest('li')!;
    expect(screen.getByText('This device')).toBeTruthy();
    fireEvent.click(within(phone).getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(screen.queryByText('Aird app on Android')).toBeNull());
    expect(ended).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Aird app on Android signed out.')).toBeTruthy();
  });

  it('signs out everywhere else after asking', async () => {
    const server = show('sessions');
    server.route('GET', '/api/account/sessions', () => ({ items: SESSIONS }));
    const others = vi.fn(() => ({ signedOut: 1 }));
    server.route('POST', '/api/account/sessions/sign-out-others', others);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out everywhere else' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sign out everywhere else' }));
    expect(await screen.findByText('1 device signed out.')).toBeTruthy();
    expect(others).toHaveBeenCalledTimes(1);
  });
});

describe('app passwords page', () => {
  const LIST: AppPasswordList = { hasMailbox: true, reachable: true, login: 'ana@example.test', items: [{ id: 'p1', label: 'Phone', createdAt: '2026-02-03' }] };

  it('makes one and shows it once', async () => {
    const server = show('mail-apps');
    server.route('GET', '/api/account/app-passwords', () => LIST);
    server.route('POST', '/api/account/app-passwords', () => ({ label: 'Laptop', secret: 'abcd-efgh-ijkl', login: 'ana@example.test' }));
    fireEvent.input(await screen.findByLabelText('Which app or device?'), { target: { value: 'Laptop' } });
    fireEvent.click(screen.getByRole('button', { name: 'Make it' }));
    expect(await screen.findByText('abcd-efgh-ijkl')).toBeTruthy();
    expect(screen.getByText("Copy it into the mail app now. It's shown only this once.")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: "I've copied it" }));
    await waitFor(() => expect(screen.queryByText('abcd-efgh-ijkl')).toBeNull());
  });

  it('revokes one after asking', async () => {
    const server = show('mail-apps');
    server.route('GET', '/api/account/app-passwords', () => LIST);
    const revoke = vi.fn(() => ({}));
    server.route('DELETE', '/api/account/app-passwords/p1', revoke);
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('"Phone" is signed out of mail.')).toBeTruthy();
  });

  it('says when there is no mailbox yet', async () => {
    const server = show('mail-apps');
    server.route('GET', '/api/account/app-passwords', () => ({ ...LIST, hasMailbox: false, items: [] }));
    expect(await screen.findByText('No mailbox yet')).toBeTruthy();
  });
});

describe('mail page', () => {
  it('shows the calendar feed and adds a calendar copy', async () => {
    const server = show('mail-calendar');
    server.route('GET', '/api/account/mail', () => ({
      address: 'ana@example.test',
      hasMailbox: true,
      quotaBytes: 2 * 1024 ** 3,
      sendPerDay: 10,
      shared: [{ address: 'team@example.test', name: 'Team' }],
      feedUrl: 'https://aird.example.test/calendar/feed/tok.ics',
      webcalUrl: 'webcal://aird.example.test/calendar/feed/tok.ics',
      calendarCopies: [],
    }));
    server.route('POST', '/api/account/calendar-copies', () => ({ id: 7, label: 'Work', host: 'cal.example.org' }));
    expect(await screen.findByText('webcal://aird.example.test/calendar/feed/tok.ics')).toBeTruthy();
    expect(screen.getByText(/of storage and 10 sent messages a day/)).toBeTruthy();
    expect(screen.getByText('Team')).toBeTruthy();
    fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'Work' } });
    fireEvent.input(screen.getByLabelText('Calendar address'), { target: { value: 'https://cal.example.org/dav/' } });
    fireEvent.input(screen.getByLabelText('User name for that calendar'), { target: { value: 'ana' } });
    fireEvent.input(screen.getByLabelText('Password for that calendar'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add calendar' }));
    expect(await screen.findByText('cal.example.org')).toBeTruthy();
  });
});

describe('notifications page', () => {
  it('turns quiet hours on in this time zone', async () => {
    show('notifications');
    const quiet = await screen.findByRole('switch', { name: 'Quiet hours' });
    fireEvent.click(quiet);
    await waitFor(() => expect(getSetting<{ start: string; end: string; timeZone: string } | null>('notify.quiet_hours')).toMatchObject({ start: '22:00', end: '07:00' }));
    expect(await screen.findByLabelText('From')).toBeTruthy();
  });
});

describe('page addresses', () => {
  it('opens Password and security for the old recovery-email address', async () => {
    show('recovery-email');
    expect(await screen.findByRole('heading', { name: 'Password and security' })).toBeTruthy();
  });

  it('opens Mail app passwords for the old app-passwords address', async () => {
    const server = show('app-passwords');
    server.route('GET', '/api/account/app-passwords', () => ({ hasMailbox: true, reachable: true, login: 'ana@example.test', items: [] }));
    expect(await screen.findByRole('heading', { name: 'Mail app passwords' })).toBeTruthy();
  });
});

describe('passkeys', () => {
  it('lists passkeys and removes one after asking', async () => {
    const server = show('security', { ...ANA, passkeys: true });
    server.route('GET', '/api/webauthn/credentials', () => ({
      credentials: [{ id: 3, credentialId: 'cred-3', nickname: 'Work laptop', createdAt: '2026-11-02T10:00:00', lastUsedAt: null }],
    }));
    const removed = vi.fn(() => ({ ok: true }));
    server.route('DELETE', '/api/webauthn/credentials/3', removed);
    const row = (await screen.findByText('Work laptop')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Remove' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/"Work laptop" won't sign you in any more/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByText('Passkey removed.')).toBeTruthy();
    expect(removed).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Work laptop')).toBeNull();
  });
});
