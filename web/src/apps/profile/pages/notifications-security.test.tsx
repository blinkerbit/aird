// Profile → Notifications with end-to-end encryption: a Security row for new
// devices and encryption resets, which says it is always on and offers
// nothing to turn off; without the e2ee flag the list is as before.
import { render, screen, within } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import type * as ShellApi from '@shell';
import { NotificationsPage } from './notifications';

const who = vi.hoisted((): { me: unknown } => ({ me: null }));
vi.mock('@shell', async (importOriginal) => {
  const real = await importOriginal<typeof ShellApi>();
  return { ...real, useMe: () => who.me };
});

function meWith(flags: Record<string, boolean>): Me {
  return { user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false }, plugins: {}, flags } as unknown as Me;
}

async function kindRows() {
  startTestEngine();
  render(<NotificationsPage />);
  const block = (await screen.findByRole('heading', { level: 2, name: 'Notifications' })).closest('section') as HTMLElement;
  return { block, rows: within(block).getAllByRole('listitem') };
}

afterEach(() => {
  stopEngine();
  document.body.innerHTML = '';
});

describe('the Security notices', () => {
  it('are listed, always on, with nothing to turn off', async () => {
    who.me = meWith({ e2ee: true });
    const { block, rows } = await kindRows();
    const security = rows[rows.length - 1]!;
    expect(security.querySelector('.settings-item-main > span')?.textContent).toBe('Security');
    expect(within(security).getByText("New devices on your account and encryption resets. These can't be turned off.")).toBeTruthy();
    expect(within(security).getByText('Always in Aird and push')).toBeTruthy();
    expect(within(security).queryByRole('combobox')).toBeNull();
    expect(within(security).queryByRole('switch')).toBeNull();
    expect(within(block).queryByRole('combobox', { name: 'Security' })).toBeNull();
  });

  it('are not there without the e2ee flag', async () => {
    who.me = meWith({});
    const { rows } = await kindRows();
    expect(rows.map((row) => row.querySelector('.settings-item-main > span')?.textContent)).not.toContain('Security');
  });
});
