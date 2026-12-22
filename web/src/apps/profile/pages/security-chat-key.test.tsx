// Profile → Security: the old "Chat encryption key" card goes once chat says
// its old key is replaced (end-to-end encryption on, chat's key-backup action
// no longer applies), and stays while chat hasn't registered its actions.
import { cleanup, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerActions } from '@actions';
import type { Me } from '@contracts/wire.generated';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import type * as ShellApi from '@shell';
import type { AccountOverview } from '../api';
import { SecurityPage } from './security';

const nav = vi.hoisted((): { me: Me | null } => ({ me: null }));
vi.mock('@shell', async (importOriginal) => ({ ...(await importOriginal<typeof ShellApi>()), useMe: () => nav.me }));

const ME = {
  user: { username: 'ana', displayName: 'Ana Silva', avatarUrl: '', isAdmin: false },
  plugins: { direct_messages: true },
  flags: {},
  mail: { primary: 'ana@example.com', shared: [] },
  build: 'test',
} as unknown as Me;

const ACCOUNT = {
  username: 'ana',
  displayName: 'Ana Silva',
  role: 'user',
  token: false,
  password: { kind: 'sso', url: null },
  recovery: null,
  passkeys: false,
} as unknown as AccountOverview;

afterEach(() => {
  cleanup();
  stopEngine();
  nav.me = null;
});

describe('the old chat key card', () => {
  it("shows until chat's key-backup action no longer applies", async () => {
    startTestEngine();
    nav.me = ME;
    const { unmount } = render(<SecurityPage account={ACCOUNT} />);
    // Chat's actions not registered yet: as before.
    expect(await screen.findByText('Chat encryption key')).toBeTruthy();
    unmount();
    let replaced = false;
    const off = registerActions([{ id: 'chat.key-backup', label: 'chat.action.keyBackup', when: () => !replaced, run: () => Promise.resolve() }]);
    try {
      const first = render(<SecurityPage account={ACCOUNT} />);
      expect(await screen.findByText('Chat encryption key')).toBeTruthy();
      first.unmount();
      replaced = true;
      render(<SecurityPage account={ACCOUNT} />);
      expect(screen.queryByText('Chat encryption key')).toBeNull();
    } finally {
      off();
    }
  });
});
