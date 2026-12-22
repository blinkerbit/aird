// Profile → Mail → "Encrypt my stored mail" against a fake lib/e2ee and a
// fake server: shown only with the flag; asks for keys first; off warns about
// other mail apps and turns on only with the word typed; on shows the key and
// turns off after a confirm; both say drafts aren't encrypted. Making and sealing the key is in
// web/tests/mail-e2ee.test.ts.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountMail, Me } from '@contracts/wire.generated';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { forgetE2EE } from '@kit/e2ee/lib';
import { fakeE2EE, resetFakeE2EE } from '@kit/e2ee/testing';
import { toasts, Toaster } from '@kit/toast';
import type * as ShellApi from '@shell';
import { MailPage } from '../mail';
import type * as SetupModule from './setup';
import type { MailSwitch } from './setup';
import { groupedFp, MailE2EECard } from '.';

const moving = vi.hoisted((): { status: unknown } => ({ status: null }));
// The kit's fake has no migrationStatus: this card shows the mail migration's progress from it.
vi.mock('@lib/e2ee', async () => {
  const { signal } = await import('@preact/signals');
  moving.status = signal({ running: false, section: null, done: 0, total: null, failed: [], finished: false });
  return { ...(await import('@kit/e2ee/testing')).fakeE2EEModule, migrationStatus: moving.status };
});

const nav = vi.hoisted(() => ({ urls: [] as string[], me: null as Me | null, turnOn: [] as unknown[], turnOff: 0 }));
vi.mock('@shell', async (importOriginal) => ({
  ...(await importOriginal<typeof ShellApi>()),
  useMe: () => nav.me,
  navigate: (url: string) => {
    nav.urls.push(url);
  },
}));

const OFF: MailSwitch = { state: 'off', ready: true, available: true, mailbox: true, address: 'ana@example.net', fp: '', keyType: '', warnings: [], existing: false, onAt: null, offAt: null, keys: [] };
const FP = 'ab12'.repeat(16);
const ON: MailSwitch = { ...OFF, state: 'on', fp: FP, keyType: 'openPgp', onAt: Date.UTC(2026, 11, 20), keys: [{ fp: FP, algo: 'curve25519-v6', publicKey: 'pk', sealed: 'e2e1.1.x', created: 1, used: true }] };

vi.mock('./setup', async (importOriginal) => ({
  ...(await importOriginal<typeof SetupModule>()),
  turnOn: (_lib: unknown, _state: unknown, options: unknown) => {
    nav.turnOn.push(options);
    return Promise.resolve(ON);
  },
  turnOff: () => {
    nav.turnOff += 1;
    return Promise.resolve({ ...OFF, keys: ON.keys });
  },
}));

const ME: Me = { user: { username: 'ana', displayName: 'Ana Silva', avatarUrl: '', isAdmin: false }, plugins: {}, flags: { e2ee: true }, mail: { primary: 'ana@example.net', shared: [] }, build: 'test' };

function show(state: MailSwitch) {
  const { server, engine } = startTestEngine();
  fakeE2EE.http = engine.http;
  server.route('GET', '/api/mail/e2ee', () => state);
  render(
    <>
      <MailE2EECard />
      <DialogHost />
      <Toaster />
    </>,
  );
  return server;
}

beforeEach(() => {
  forgetE2EE();
  resetFakeE2EE('on');
  nav.me = ME;
  nav.urls = [];
  nav.turnOn = [];
  nav.turnOff = 0;
});

afterEach(() => {
  cleanup();
  stopEngine();
  toasts.value = [];
  nav.me = null;
});

describe('on the Mail page', () => {
  const MAIL: AccountMail = { address: 'ana@example.net', hasMailbox: true, quotaBytes: 1, sendPerDay: 100, shared: [], feedUrl: 'https://x/feed', webcalUrl: 'webcal://x/feed', calendarCopies: [] };

  it('shows only with the e2ee flag', async () => {
    const { server, engine } = startTestEngine();
    fakeE2EE.http = engine.http;
    server.route('GET', '/api/account/mail', () => MAIL);
    server.route('GET', '/api/mail/e2ee', () => OFF);
    nav.me = { ...ME, flags: { e2ee: false } };
    const first = render(<MailPage />);
    await screen.findByText('ana@example.net');
    expect(screen.queryByText('Encrypt my stored mail')).toBeNull();
    first.unmount();
    nav.me = ME;
    render(<MailPage />);
    expect(await screen.findByText('Encrypt my stored mail')).toBeTruthy();
  });
});

describe('MailE2EECard', () => {
  it('asks for end-to-end encryption first', async () => {
    resetFakeE2EE('off');
    show(OFF);
    fireEvent.click(await screen.findByRole('button', { name: /Password and security/ }));
    expect(nav.urls).toEqual(['/profile/security']);
  });

  it('warns, and turns on only with the word typed', async () => {
    show(OFF);
    const notes = await screen.findAllByRole('note');
    expect(notes[0]!.textContent).toMatch(/Outlook, the Outlook proxy, phone mail apps and IMAP stop showing new mail/);
    // Next to Turn on: drafts are the one thing it doesn't encrypt.
    expect(notes[1]!.textContent).toBe("Drafts aren't encrypted while you write them: the server can read a draft until it's sent.");
    expect(document.body.textContent).toContain('Mail you send is encrypted in Sent once Undo is over');
    expect(document.body.textContent).toContain("Shared mailboxes aren't encrypted");
    expect(document.body.textContent).toContain("It isn't post-quantum yet");
    fireEvent.click(screen.getByRole('checkbox', { name: /Also encrypt the mail I already have/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    const field = await screen.findByRole('textbox', { name: /Type ENCRYPT/ });
    fireEvent.input(field, { target: { value: 'encrypt' } });
    const dialogs = () => screen.getAllByRole('button', { name: 'Turn on' });
    fireEvent.click(dialogs()[dialogs().length - 1]!);
    expect(await screen.findByText('Type ENCRYPT in capitals.')).toBeTruthy();
    expect(nav.turnOn).toEqual([]);
    fireEvent.input(field, { target: { value: 'ENCRYPT' } });
    fireEvent.click(dialogs()[dialogs().length - 1]!);
    await waitFor(() => expect(nav.turnOn).toEqual([{ user: 'ana', name: 'Ana Silva', existing: true }]));
    expect(await screen.findByText(/On since/)).toBeTruthy();
  });

  it("can't turn on while the mail server can't be changed", async () => {
    show({ ...OFF, available: false });
    const button = await screen.findByRole('button', { name: 'Turn on' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(document.body.textContent).toContain("can't be changed right now");
  });

  it('when on, shows the key and turns off after a confirm', async () => {
    show(ON);
    expect(await screen.findByText(`Key ${groupedFp(FP)}`)).toBeTruthy();
    expect(screen.getByRole('note').textContent).toMatch(/^Drafts aren't encrypted while you write them/);
    (moving.status as { value: unknown }).value = { running: true, section: 'mail', done: 50, total: 200, failed: [], finished: false };
    expect(await screen.findByText('Encrypting your mail: 50 of 200')).toBeTruthy();
    expect(groupedFp('abcd1234')).toBe('ABCD 1234');
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    const confirm = await screen.findAllByRole('button', { name: 'Turn off' });
    fireEvent.click(confirm[confirm.length - 1]!);
    await waitFor(() => expect(nav.turnOff).toBe(1));
    expect(await screen.findByRole('button', { name: 'Turn on' })).toBeTruthy();
  });
});
