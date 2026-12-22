// Profile against a fake server: each page's main path, what it says when the
// server refuses, and the access-token view.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { toasts, Toaster } from '@kit/toast';
import { getSetting, setSetting } from '@shell';
import type { AccountOverview, AccountSession, AppPasswordList, RecoveryEmailState, TwoStepState } from './api';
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
  recovery: { email: null, verified: false, pending: null, domain: 'example.test', confirmWith: 'password' },
  storage: { usedBytes: 512 * 1024 * 1024, quotaBytes: 1024 * 1024 * 1024 },
  avatar: { url: '/api/avatar/ana', hasPhoto: false, color: 2, colors: ['#111111', '#222222', '#333333'] },
  passkeys: false,
  mail: true,
};

function refuse(status: number, error: string, detail?: string): never {
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- the fake server answers with an error this way
  throw new Response(JSON.stringify(detail ? { error, detail } : { error }), { status, headers: { 'Content-Type': 'application/json' } });
}

const TWO_STEP_OFF: TwoStepState = { available: true, on: false, apps: [], backupCodes: null, confirmWith: 'password' };

function show(page: string, account: AccountOverview = ANA) {
  const { server } = startTestEngine();
  server.route('GET', '/api/account', () => account);
  server.route('GET', '/api/account/two-step', () => TWO_STEP_OFF);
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

  it('changes the recovery email with a code, after the password', async () => {
    const server = show('security');
    let state: RecoveryEmailState = { email: null, verified: false, pending: null, domain: 'example.test', confirmWith: 'password' };
    const bodies: unknown[] = [];
    server.route('POST', '/api/account/recovery-email', (request) => {
      bodies.push(request.body);
      state = { ...state, pending: (request.body as { email: string }).email };
      return state;
    });
    server.route('POST', '/api/account/recovery-email/confirm', () => {
      state = { ...state, email: state.pending, verified: true, pending: null };
      return state;
    });
    server.route('GET', '/api/account', () => ({ ...ANA, recovery: state }));
    fireEvent.input(await screen.findByRole('textbox', { name: 'Recovery email' }), { target: { value: 'ana@elsewhere.test' } });
    const send = screen.getByRole('button', { name: 'Send code' });
    expect(send.hasAttribute('disabled')).toBe(true);
    fireEvent.input(screen.getByLabelText('Your Aird password'), { target: { value: 'Old-password-1!' } });
    fireEvent.click(send);
    expect(await screen.findByText('We sent a code to ana@elsewhere.test. Enter it below.')).toBeTruthy();
    expect(bodies).toEqual([{ email: 'ana@elsewhere.test', confirm: 'Old-password-1!' }]);
    fireEvent.input(await screen.findByLabelText('Code from the email'), { target: { value: '12 34 56' } });
    expect(screen.getByLabelText<HTMLInputElement>('Code from the email').value).toBe('123456');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('Your recovery email is now ana@elsewhere.test.')).toBeTruthy();
    expect(await screen.findByText('Verified')).toBeTruthy();
  });

  it('verifies an unproved current address without the password', async () => {
    const recovery: RecoveryEmailState = { email: 'ana@home.test', verified: false, pending: null, domain: 'example.test', confirmWith: 'password' };
    const server = show('security', { ...ANA, recovery });
    const bodies: unknown[] = [];
    server.route('POST', '/api/account/recovery-email', (request) => {
      bodies.push(request.body);
      return { ...recovery, pending: 'ana@home.test' };
    });
    expect(await screen.findByText(/won't send a link until you verify/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Verify it' }));
    expect(await screen.findByText('We sent a code to ana@home.test. Enter it below.')).toBeTruthy();
    expect(bodies).toEqual([{ email: 'ana@home.test' }]);
  });

  it('asks for the authenticator code, not the password, once two-step is on', async () => {
    show('security', { ...ANA, recovery: { email: 'ana@home.test', verified: true, pending: null, domain: 'example.test', confirmWith: 'code' } });
    fireEvent.input(await screen.findByRole('textbox', { name: 'New recovery email' }), { target: { value: 'new@else.test' } });
    expect(screen.getByLabelText('Code from your authenticator app')).toBeTruthy();
    expect(screen.queryByLabelText('Your Aird password')).toBeNull();
  });

  it('shows how many tries a wrong code leaves', async () => {
    const server = show('security', { ...ANA, recovery: { email: null, verified: false, pending: 'ana@elsewhere.test', domain: 'example.test', confirmWith: 'password' } });
    server.route('POST', '/api/account/recovery-email/confirm', () => refuse(400, 'bad_request', 'code_wrong:2'));
    fireEvent.input(await screen.findByLabelText('Code from the email'), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText("That code isn't right. 2 tries left.")).toBeTruthy();
  });
});

describe('two-step sign-in', () => {
  it('walks through turning it on: app, password, scan, code, backup codes', async () => {
    const server = show('security');
    const asked: unknown[] = [];
    let state = TWO_STEP_OFF;
    server.route('GET', '/api/account/two-step', () => state);
    server.route('POST', '/api/account/two-step/setup', (request) => {
      asked.push(request.body);
      if ((request.body as { secret: string }).secret !== 'Old-password-1!') refuse(400, 'bad_request', 'secret_wrong');
      return { otpauth: 'otpauth://totp/Aird:ana?secret=JBSWY3DPEHPK3PXP&issuer=Aird', key: 'JBSWY3DPEHPK3PXP', account: 'ana' };
    });
    server.route('POST', '/api/account/two-step/setup/verify', (request) => {
      if ((request.body as { code: string }).code !== '246810') refuse(400, 'bad_request', 'code_wrong_app');
      state = {
        available: true,
        on: true,
        apps: [{ id: '4', name: 'Microsoft Authenticator', createdAt: '2026-12-17T10:00:00Z', lastUsedAt: null }],
        backupCodes: 10,
        confirmWith: 'code',
      };
      return { codes: ['aaaa1111', 'bbbb2222'], state };
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }));
    const box = within(await screen.findByRole('dialog'));
    fireEvent.click(await box.findByRole('radio', { name: /Microsoft Authenticator/ }));
    expect(box.getByRole('radio', { name: /Microsoft Authenticator/ }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(box.getByRole('button', { name: 'I have the app' }));

    fireEvent.input(await box.findByLabelText('Your Aird password'), { target: { value: 'wrong' } });
    fireEvent.click(box.getByRole('button', { name: 'Continue' }));
    expect(await box.findByText("That isn't right. Check it and try again.")).toBeTruthy();
    fireEvent.input(box.getByLabelText('Your Aird password'), { target: { value: 'Old-password-1!' } });
    fireEvent.click(box.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(asked).toHaveLength(2));
    expect(asked).toEqual([
      { secret: 'wrong', app: 'microsoft' },
      { secret: 'Old-password-1!', app: 'microsoft' },
    ]);

    expect(await box.findByText(/Open Microsoft Authenticator, tap \+, choose Other account/)).toBeTruthy();
    fireEvent.click(box.getByRole('button', { name: "Can't scan the code?" }));
    expect(box.getByText('JBSW Y3DP EHPK 3PXP')).toBeTruthy();
    fireEvent.click(box.getByRole('button', { name: 'Next' }));

    fireEvent.input(await box.findByLabelText('6-digit code'), { target: { value: '111 111' } });
    fireEvent.click(box.getByRole('button', { name: 'Turn on' }));
    expect(await box.findByText(/That code didn't match/)).toBeTruthy();
    fireEvent.input(box.getByLabelText('6-digit code'), { target: { value: '246810' } });
    fireEvent.click(box.getByRole('button', { name: 'Turn on' }));

    expect(await box.findByText('aaaa1111')).toBeTruthy();
    const done = box.getByRole('button', { name: 'Done' });
    expect(done.hasAttribute('disabled')).toBe(true);
    fireEvent.click(box.getByLabelText("I've saved my backup codes"));
    fireEvent.click(done);
    expect(await screen.findByText('Microsoft Authenticator')).toBeTruthy();
    expect(await screen.findByText(/10 codes left/)).toBeTruthy();
  });

  it('removes an app only with a code from it', async () => {
    const server = show('security');
    const on: TwoStepState = {
      available: true,
      on: true,
      apps: [{ id: '4', name: 'Google Authenticator', createdAt: '2026-12-17T10:00:00Z', lastUsedAt: null }],
      backupCodes: 3,
      confirmWith: 'code',
    };
    server.route('GET', '/api/account/two-step', () => on);
    const removed = vi.fn(() => ({ ...on, on: false, apps: [], backupCodes: null, confirmWith: 'password' }));
    server.route('POST', '/api/account/two-step/apps/4/remove', removed);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    fireEvent.click(await within(await screen.findByRole('dialog', { name: 'Remove Google Authenticator?' })).findByRole('button', { name: 'Remove' }));
    const ask = within(await screen.findByRole('dialog', { name: "Confirm it's you" }));
    fireEvent.input(await ask.findByLabelText('Code from your authenticator app'), { target: { value: '123 456' } });
    fireEvent.click(ask.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Two-step sign-in is off.')).toBeTruthy();
    expect(removed).toHaveBeenCalledTimes(1);
  });

  it('points phones at their own store', async () => {
    const { platform } = await import('./pages/two-step');
    expect(platform('Mozilla/5.0 (Linux; Android 14; Pixel 8)', 5)).toBe('android');
    expect(platform('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 5)).toBe('ios');
    expect(platform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5)).toBe('ios');
    expect(platform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 0)).toBe('desktop');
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
    const server = show('app-passwords');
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
    const server = show('app-passwords');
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
    const server = show('app-passwords');
    server.route('GET', '/api/account/app-passwords', () => ({ ...LIST, hasMailbox: false, items: [] }));
    expect(await screen.findByText('No mailbox yet')).toBeTruthy();
  });
});

describe('mail page', () => {
  it('shows the calendar feed and adds a calendar copy', async () => {
    const server = show('mail');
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

  it('says quiet hours now hold back every push but calls and chat', async () => {
    show('notifications');
    expect(await screen.findByText(/holds back pushes to your devices for mail, calendar, lists, meetings, polls, shares and bookings/)).toBeTruthy();
    expect(screen.getByText(/Calls and chat messages aren't held back/)).toBeTruthy();
  });

  it('saves per kind what shows in Notifications and what also pushes', async () => {
    await setSetting('notify.kinds', { polls: 'off', bogus: 'loud' });
    show('notifications');
    const block = (await screen.findByRole('heading', { level: 2, name: 'Notifications' })).closest('section') as HTMLElement;
    const rows = within(block).getAllByRole('listitem');
    expect(rows.map((row) => row.querySelector('.settings-item-main > span')?.textContent)).toEqual(['Lists', 'Mentions', 'Calls', 'Meetings', 'Calendar and bookings', 'Shares', 'Polls']);

    const lists = within(block).getByRole<HTMLSelectElement>('combobox', { name: 'Lists' });
    expect([...lists.options].map((option) => option.textContent)).toEqual(['In Aird and push', 'In Aird only', 'Off']);
    expect(lists.value).toBe('push');
    expect(within(block).getByRole<HTMLSelectElement>('combobox', { name: 'Polls' }).value).toBe('off');
    fireEvent.change(lists, { target: { value: 'app' } });
    await waitFor(() => expect(getSetting('notify.kinds')).toEqual({ polls: 'off', lists: 'app' }));

    // Mentions and calls only show or don't: Chat's own settings decide their pushes.
    expect(within(block).queryByRole('combobox', { name: 'Mentions' })).toBeNull();
    const mentions = within(block).getByRole<HTMLInputElement>('switch', { name: 'Mentions' });
    expect(mentions.checked).toBe(true);
    expect(mentions.getAttribute('aria-describedby')).toBeTruthy();
    expect(within(block).getAllByText("Shown in Notifications or not. Chat's own settings decide their pushes.")).toHaveLength(2);
    fireEvent.click(mentions);
    await waitFor(() => expect(getSetting('notify.kinds')).toEqual({ polls: 'off', lists: 'app', mentions: 'off' }));
    fireEvent.click(within(block).getByRole('switch', { name: 'Calls' }));
    fireEvent.click(within(block).getByRole('switch', { name: 'Mentions' }));
    await waitFor(() => expect(getSetting('notify.kinds')).toEqual({ polls: 'off', lists: 'app', mentions: 'push', calls: 'off' }));
  });
});

describe('page addresses', () => {
  it('opens Password and security for the old recovery-email address', async () => {
    show('recovery-email');
    expect(await screen.findByRole('heading', { name: 'Password and security' })).toBeTruthy();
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
