// Profile with the Planner on (flag 'planner'): the daily digest in
// Notifications (GET/PUT /api/next/planner/settings, the browser's zone) and
// "Reset link" for the calendar feed in Mail and calendar.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { toasts, Toaster } from '@kit/toast';
import type { PlannerSettings } from '@lib/planner/types';
import ProfileScreen from './ProfileScreen';
import { resetProfileState } from './state';

const signedIn = vi.hoisted((): { me: unknown } => ({ me: null }));
vi.mock('@shell', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), useMe: () => signedIn.me }));

const ANA = {
  username: 'ana',
  displayName: 'Ana Lima',
  role: 'user',
  token: false,
  createdAt: '2026-01-05 10:00:00',
  lastLogin: '2026-12-09T08:30:00+00:00',
  password: { kind: 'local', url: null },
  recovery: null,
  storage: null,
  avatar: null,
  passkeys: false,
  mail: true,
};

const MAIL = {
  address: 'ana@example.test',
  hasMailbox: true,
  quotaBytes: 2 * 1024 ** 3,
  sendPerDay: 10,
  shared: [],
  feedUrl: 'https://aird.example.test/calendar/feed/old.ics',
  webcalUrl: 'webcal://aird.example.test/calendar/feed/old.ics',
  calendarCopies: [],
};

function meWith(flags: Record<string, boolean>) {
  return { user: { username: 'ana', displayName: 'Ana Lima', avatarUrl: '', isAdmin: false }, plugins: { mail: true }, flags };
}

function show(page: string) {
  const { server } = startTestEngine();
  server.route('GET', '/api/account', () => ANA);
  server.route('GET', '/api/account/mail', () => MAIL);
  render(
    <>
      <ProfileScreen params={{ page }} query={{}} />
      <DialogHost />
      <Toaster />
    </>,
  );
  return server;
}

const here = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

beforeEach(() => {
  resetProfileState();
  signedIn.me = meWith({ planner: true });
});

afterEach(() => {
  stopEngine();
  toasts.value = [];
  document.body.innerHTML = '';
});

describe('daily digest', () => {
  it('turns the digest on at 08:00 in this zone, moves it and adds email', async () => {
    const server = show('notifications');
    let stored: PlannerSettings = { digestTime: null, digestEmail: false, zone: 'UTC' };
    const puts: PlannerSettings[] = [];
    server.route('GET', '/api/next/planner/settings', () => stored);
    server.route('PUT', '/api/next/planner/settings', ({ body }) => {
      stored = body as PlannerSettings;
      puts.push(stored);
      return stored;
    });
    const group = (await screen.findByRole('heading', { level: 2, name: 'Daily digest' })).closest('section') as HTMLElement;
    const toggle = await within(group).findByRole<HTMLInputElement>('switch', { name: 'Send me a daily digest' });
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(puts).toEqual([{ digestTime: '08:00', digestEmail: false, zone: here }]));

    const time = await within(group).findByRole('combobox', { name: 'At' });
    fireEvent.input(time, { target: { value: '07:30' } });
    fireEvent.keyDown(time, { key: 'Enter' });
    await waitFor(() => expect(puts.at(-1)).toEqual({ digestTime: '07:30', digestEmail: false, zone: here }));

    fireEvent.click(within(group).getByRole('checkbox', { name: 'Also email me' }));
    await waitFor(() => expect(puts.at(-1)).toEqual({ digestTime: '07:30', digestEmail: true, zone: here }));

    fireEvent.click(within(group).getByRole('switch', { name: 'Send me a daily digest' }));
    await waitFor(() => expect(puts.at(-1)).toEqual({ digestTime: null, digestEmail: true, zone: here }));
    await waitFor(() => expect(within(group).queryByRole('combobox', { name: 'At' })).toBeNull());
  });

  it('puts the switch back and says why when saving fails', async () => {
    const server = show('notifications');
    server.route('GET', '/api/next/planner/settings', () => ({ digestTime: null, digestEmail: false, zone: 'UTC' }));
    server.route('PUT', '/api/next/planner/settings', () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- the fake server answers with an error this way
      throw new Response(JSON.stringify({ error: 'bad_request' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    });
    const toggle = await screen.findByRole<HTMLInputElement>('switch', { name: 'Send me a daily digest' });
    await waitFor(() => expect(toggle.disabled).toBe(false));
    fireEvent.click(toggle);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('switch', { name: 'Send me a daily digest' }).checked).toBe(false);
  });

  it('is not there with the Planner off', async () => {
    signedIn.me = meWith({});
    show('notifications');
    expect(await screen.findByRole('switch', { name: 'Quiet hours' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Daily digest' })).toBeNull();
  });
});

describe('calendar feed link', () => {
  it('resets the link after a confirm and shows the new one', async () => {
    const server = show('mail');
    const reset = vi.fn(() => ({ url: 'https://aird.example.test/calendar/feed/new.ics', webcalUrl: 'webcal://aird.example.test/calendar/feed/new.ics' }));
    server.route('POST', '/api/next/calendar/feed/reset', reset);
    expect(await screen.findByText('webcal://aird.example.test/calendar/feed/old.ics')).toBeTruthy();
    expect(screen.getByText(/Tasks with a due day show there too/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Reset link' }));
    const ask = await screen.findByRole('dialog');
    expect(within(ask).getByText(/now also shows your tasks' titles/)).toBeTruthy();
    fireEvent.click(within(ask).getByRole('button', { name: 'Reset link' }));
    expect(await screen.findByText('webcal://aird.example.test/calendar/feed/new.ics')).toBeTruthy();
    expect(screen.getByText('https://aird.example.test/calendar/feed/new.ics')).toBeTruthy();
    expect(reset).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(toasts.value.map((item) => item.message)).toContain('New link ready. Add it to your calendar apps again.'));
  });

  it('keeps the link when the confirm is cancelled, and has no reset with the Planner off', async () => {
    const server = show('mail');
    const reset = vi.fn(() => ({ url: 'https://aird.example.test/calendar/feed/new.ics' }));
    server.route('POST', '/api/next/calendar/feed/reset', reset);
    fireEvent.click(await screen.findByRole('button', { name: 'Reset link' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(reset).not.toHaveBeenCalled();
    stopEngine();
    document.body.innerHTML = '';

    signedIn.me = meWith({});
    show('mail');
    expect(await screen.findByText('webcal://aird.example.test/calendar/feed/old.ics')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reset link' })).toBeNull();
  });
});
