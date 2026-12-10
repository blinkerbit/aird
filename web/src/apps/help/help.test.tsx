// Help against a fake server: the topics, the mail settings people copy into
// other apps, and what shows while Aird mail is off.
import { fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { toasts, Toaster } from '@kit/toast';
import type { HelpFacts } from './api';
import HelpScreen from './HelpScreen';
import manifest from './manifest';

const FACTS: HelpFacts = {
  support: 'admin@example.test',
  mail: {
    address: 'ana@example.test',
    domain: 'example.test',
    imap: { host: 'mail.example.test', port: 993, security: 'ssl' },
    smtp: { host: 'mail.example.test', port: 465, security: 'ssl' },
    caldav: 'https://mail.example.test/.well-known/caldav',
    quotaBytes: 2 * 1024 ** 3,
    sendPerDay: 10,
  },
};

afterEach(() => {
  stopEngine();
  toasts.value = [];
  vi.restoreAllMocks();
});

describe('help section', () => {
  it('has no nav item and answers /help', () => {
    expect(manifest.nav).toBeUndefined();
    expect(manifest.routes.map((route) => route.path)).toEqual(['/help']);
    expect(manifest.plugin).toBeNull();
  });

  it('shows the topics and the mail settings, and copies a value', async () => {
    const { server } = startTestEngine();
    server.route('GET', '/api/account/help', () => FACTS);
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(
      <>
        <HelpScreen params={{}} query={{}} />
        <Toaster />
      </>,
    );

    expect(screen.getByRole('heading', { level: 1, name: 'Help' })).toBeTruthy();
    expect(await screen.findByRole('heading', { name: 'Your mailbox' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Mail and calendar in other apps' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Support' })).toBeTruthy();
    expect(screen.getByText('mail.example.test, port 993, SSL/TLS')).toBeTruthy();
    expect(screen.getByText('Sending: 10 messages a day. More wait until the next day.')).toBeTruthy();
    // The old page said there was no webmail; the new one sends people to Mail.
    expect(screen.queryByText(/webmail/i)).toBeNull();
    expect(screen.getByRole('link', { name: 'Open Mail' }).getAttribute('href')).toBe('/mail');

    fireEvent.click(screen.getByRole('button', { name: 'Copy Incoming mail (IMAP)' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('mail.example.test, port 993, SSL/TLS'));
    expect(await screen.findByText('Copied.')).toBeTruthy();
  });

  it('leaves the mail topics out while Aird mail is off', async () => {
    const { server } = startTestEngine();
    server.route('GET', '/api/account/help', () => ({ support: 'admin@example.test', mail: null }));
    render(<HelpScreen params={{}} query={{}} />);

    expect(await screen.findByRole('heading', { name: 'Support' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Your mailbox' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Mail and calendar in other apps' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Getting around' })).toBeTruthy();
  });

  it('offers a retry when the facts cannot load', async () => {
    const { server } = startTestEngine();
    let calls = 0;
    server.route('GET', '/api/account/help', () => {
      calls += 1;
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- the fake server answers with an error this way
      if (calls === 1) throw new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      return FACTS;
    });
    render(<HelpScreen params={{}} query={{}} />);

    fireEvent.click(await screen.findByRole('button', { name: /Try again/ }));
    expect(await screen.findByRole('heading', { name: 'Your mailbox' })).toBeTruthy();
  });
});
