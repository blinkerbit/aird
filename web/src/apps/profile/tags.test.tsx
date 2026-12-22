// Profile → Tags against a fake server: each automatic tag with its meaning,
// count and switch; off with Undo; one the admin turned off; and "Hide
// automatic tags".
import { fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { toasts, Toaster } from '@kit/toast';
import { getSetting } from '@shell';
import type { AccountOverview } from './api';
import type { AutoRule } from './pages/tags';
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
  storage: { usedBytes: 0, quotaBytes: 0 },
  avatar: { url: '/api/avatar/ana', hasPhoto: false, color: 2, colors: ['#111111', '#222222', '#333333'] },
  passkeys: false,
  mail: true,
};

const rule = (key: string, extra: Partial<AutoRule> = {}): AutoRule => ({ key, on: true, adminOff: false, count: 0, color: 'neutral', history: false, computed: false, ...extra });

function show() {
  const { server } = startTestEngine();
  const puts: { key: string; on: unknown }[] = [];
  let rules = [rule('photo', { count: 12 }), rule('video', { on: false, adminOff: true })];
  server.route('GET', '/api/account', () => ANA);
  server.route('GET', '/api/next/tags/auto', () => ({ rules, hidden: false }));
  server.route('PUT', '/api/next/tags/auto/photo', (request) => {
    const on = (request.body as { on?: unknown }).on;
    puts.push({ key: 'photo', on });
    rules = rules.map((item) => (item.key === 'photo' ? { ...item, on: on === true, count: on === true ? 12 : 0 } : item));
    return rules[0];
  });
  render(
    <>
      <ProfileScreen params={{ page: 'tags' }} query={{}} />
      <Toaster />
    </>,
  );
  return puts;
}

beforeEach(() => {
  resetProfileState();
});

afterEach(() => {
  stopEngine();
  toasts.value = [];
  document.body.innerHTML = '';
});

describe('profile automatic tags', () => {
  it('switches one off with Undo, shows the admin’s, and hides them on items', async () => {
    const puts = show();
    const photo = await screen.findByRole('switch', { name: /Photo/ });
    expect(screen.getByText(/Pictures taken with a camera.*On 12 things\./)).toBeTruthy();
    const video = screen.getByRole<HTMLInputElement>('switch', { name: /Video/ });
    expect(video.disabled).toBe(true);
    expect(screen.getByText(/Your admin turned it off for everyone\./)).toBeTruthy();

    fireEvent.click(photo);
    await waitFor(() => expect(puts).toEqual([{ key: 'photo', on: false }]));
    expect(await screen.findByText('“Photo” is off and came off everything.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(puts).toEqual([{ key: 'photo', on: false }, { key: 'photo', on: true }]));

    fireEvent.click(screen.getByRole('switch', { name: /Hide automatic tags/ }));
    await waitFor(() => expect(getSetting('tags.auto.hide')).toBe(true));
  });
});
