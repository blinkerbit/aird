// Profile → Security → End-to-end encryption for a managed account (its admin
// can recover it, docs/e2ee-admin-recovery.md §7): neutral words, no "nobody
// can get your encrypted things back", and the admin lock never listed among
// the ways to unlock (for anyone).
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { forgetE2EE } from '@kit/e2ee/lib';
import { fakeE2EE, resetFakeE2EE } from '@kit/e2ee/testing';
import { toasts, Toaster } from '@kit/toast';
import type * as ShellApi from '@shell';
import type { KeyDevice } from './api';
import { approvedText } from './devices';
import { personalUnlocks } from './unlock';
import { E2EECard } from '.';

vi.mock('@lib/e2ee', () => import('@kit/e2ee/testing').then((m) => m.fakeE2EEModule));

const nav = vi.hoisted(() => ({ me: null as Me | null }));
vi.mock('@shell', async (importOriginal) => {
  const real = await importOriginal<typeof ShellApi>();
  return { ...real, useMe: () => nav.me, navigate: () => undefined };
});

const ME = (managed: boolean): Me => ({
  user: { username: 'ana', displayName: 'Ana Silva', avatarUrl: '', isAdmin: false },
  plugins: {},
  flags: { e2ee: true, ...(managed ? { e2eeManaged: true } : {}) },
  mail: { primary: 'ana@example.com', shared: [] },
  build: 'test',
});

function show() {
  const { server, engine } = startTestEngine();
  fakeE2EE.http = engine.http;
  server.route('GET', '/api/keys/devices', () => []);
  render(
    <>
      <E2EECard />
      <DialogHost />
      <Toaster />
    </>,
  );
}

function on(unlocks: readonly string[], managed?: boolean) {
  resetFakeE2EE('on', {
    state: 'on',
    ...(managed === undefined ? {} : { managed }),
    unlocks: unlocks.map((kind) => ({ kind, id: kind === 'admin' ? 'AbCdEfGhIjKlMnOpQrStUv' : kind, params: kind === 'admin' ? { created: 1 } : {} })),
  } as never);
  fakeE2EE.impl.keyChanges = () => Promise.resolve([]);
  fakeE2EE.impl.passkeyPrfSupported = () => Promise.resolve(false);
}

beforeEach(() => {
  forgetE2EE();
  resetFakeE2EE('off');
  nav.me = ME(false);
});

afterEach(() => {
  cleanup();
  stopEngine();
  toasts.value = [];
});

describe('a managed account', () => {
  it('when off, reads neutral words and no "nobody can get them back"', async () => {
    nav.me = ME(true);
    show();
    await screen.findByRole('button', { name: 'Turn on' });
    const text = document.body.textContent ?? '';
    expect(text).toContain("Lock your chats, lists, polls and files on your devices, so the server can't read them.");
    expect(text).not.toContain('so only you and the people you share them with');
    expect(text).not.toContain('not even the admin');
  });

  it("follows /api/keys/me's managed too", async () => {
    resetFakeE2EE('off', { state: 'off', managed: true });
    show();
    await screen.findByRole('button', { name: 'Turn on' });
    expect(document.body.textContent).not.toContain('not even the admin');
  });

  it('sets a passphrase without "Nobody can reset it for you"', async () => {
    nav.me = ME(true);
    on(['recovery', 'admin'], true);
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Set one' }));
    const dialog = await screen.findByRole('dialog', { name: 'Set a passphrase' });
    expect(dialog.textContent).toContain('At least 10 characters. A few unrelated words work well.');
    expect(dialog.textContent).not.toContain('Nobody can reset it for you');
  });
});

describe('everyone else', () => {
  it('keeps the personal words', async () => {
    show();
    await screen.findByRole('button', { name: 'Turn on' });
    expect(document.body.textContent).toContain('not even the admin');
    expect(document.body.textContent).toContain('so only you and the people you share them with can read them');
  });

  it('never lists the admin lock among the ways to unlock', async () => {
    on(['recovery', 'passphrase', 'admin']);
    show();
    const group = (await screen.findByRole('heading', { name: 'Ways to unlock' })).closest('section') as HTMLElement;
    expect(group.querySelectorAll('.settings-item')).toHaveLength(3);
    expect(group.textContent).not.toMatch(/admin/i);
    expect(group.textContent).not.toContain('AbCd');
    expect(personalUnlocks([{ kind: 'passkey' }, { kind: 'admin' }]).map((unlock) => unlock.kind)).toEqual(['passkey']);
  });
});

describe('a device the admin approved', () => {
  it('reads as a plain approval: nothing about admin recovery reaches the person', () => {
    const device: KeyDevice = { id: 'dev-new', state: 'active', name: 'Chrome on Windows', platform: 'web', created: null, approvedAt: null, approvedBy: 'admin:adam', lastSeen: null, this: false };
    expect(approvedText(device, [])).toBe('');
    expect(approvedText({ ...device, approvedAt: Date.UTC(2026, 11, 21) }, [])).not.toMatch(/admin|adam|recovery/i);
  });
});
