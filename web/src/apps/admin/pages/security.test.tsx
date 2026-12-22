// Admin → Security against a fake server: listed only while the 'e2ee' flag is
// on; the "require" switch asks first and warns about the Android app; the
// inactive-device days save on leaving the field; the people list filters.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { toasts, Toaster } from '@kit/toast';
import AdminScreen from '../AdminScreen';
import type { AdminSettings } from '../api';
import { resetAdminState } from '../state';
import { type KeysPerson, type KeysSettings, SecurityPage } from './security';

const SETTINGS = (e2ee: boolean): AdminSettings => ({
    flags: [
      { name: 'file_upload', group: 'instance', on: true, needs: null },
      { name: 'e2ee', group: 'next', on: e2ee, needs: null },
    ],
    hosting: { profile: 'open', effective: 'open', locked: false, profiles: ['open'] },
    upload: { maxFileSizeMb: 1, singleRequestMaxMb: 1, rangeChunkMb: 1, rangeUploadConcurrency: 1, wsChunkMb: 1, allowAllFileTypes: true },
    extensions: { allowed: [], known: [] },
    sockets: { featureFlagsMaxConnections: 1, featureFlagsIdleTimeout: 1, fileStreamingMaxConnections: 1, fileStreamingIdleTimeout: 1, searchMaxConnections: 1, searchIdleTimeout: 1 },
    authentik: { enabled: false, localLogin: true, usernameHeader: '', nameHeader: '', logoutUrl: '', passwordUrl: '', secretSet: false },
    ldap: false,
});

const PEOPLE: KeysPerson[] = [
  { user: 'ana', state: 'on', devices: 2, lastSeen: Date.now() - 3_600_000, createdAt: Date.now() - 86_400_000 },
  { user: 'ben', state: 'off', devices: 0, lastSeen: null, createdAt: null },
  { user: 'cy', state: 'on', devices: 1, lastSeen: Date.now() - 60_000, createdAt: Date.now() - 86_400_000 },
];

function serve(settings: KeysSettings = { require: false, inactiveDays: 90 }) {
  const { server } = startTestEngine();
  const put = vi.fn(({ body }: { body: unknown }) => ({ ...settings, ...(body as Partial<KeysSettings>) }));
  server.route('GET', '/api/admin/keys/settings', () => settings);
  server.route('PUT', '/api/admin/keys/settings', put);
  server.route('GET', '/api/admin/keys/people', () => PEOPLE);
  return { server, put };
}

function show(settings?: KeysSettings) {
  const served = serve(settings);
  render(
    <>
      <SecurityPage />
      <DialogHost />
      <Toaster />
    </>,
  );
  return served;
}

beforeEach(() => {
  resetAdminState();
});

afterEach(() => {
  cleanup();
  stopEngine();
  toasts.value = [];
});

describe('Admin → Security', () => {
  it('is listed only while the e2ee flag is on', async () => {
    const { server } = serve();
    server.route('GET', '/api/admin/settings', () => SETTINGS(false));
    const { unmount } = render(<AdminScreen params={{ page: 'overview' }} query={{}} />);
    await screen.findAllByText('Overview');
    expect(screen.queryByRole('link', { name: 'Security' })).toBeNull();
    unmount();
    stopEngine();
    resetAdminState();
    const again = serve();
    again.server.route('GET', '/api/admin/settings', () => SETTINGS(true));
    render(<AdminScreen params={{ page: 'security' }} query={{}} />);
    expect(await screen.findByText('Require it for everyone')).toBeTruthy();
  });

  it('asks before requiring it, and warns about the Android app', async () => {
    const { put } = show();
    expect(await screen.findByText(/Only turn this on once the updated Android app is out/)).toBeTruthy();
    const toggle = screen.getByRole<HTMLInputElement>('switch', { name: /Require it for everyone/ });
    fireEvent.click(toggle);
    let dialog = await screen.findByRole('dialog', { name: 'Require end-to-end encryption?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(put).not.toHaveBeenCalled();
    await waitFor(() => expect(toggle.checked).toBe(false));
    fireEvent.click(toggle);
    dialog = await screen.findByRole('dialog', { name: 'Require end-to-end encryption?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Require it' }));
    await waitFor(() => expect(put).toHaveBeenCalledOnce());
    expect((put.mock.calls[0] as unknown as [{ body: unknown }])[0].body).toEqual({ require: true });
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>('switch', { name: /Require it for everyone/ }).checked).toBe(true));
  });

  it('turns "require" off without asking', async () => {
    const { put } = show({ require: true, inactiveDays: 90 });
    fireEvent.click(await screen.findByRole('switch', { name: /Require it for everyone/ }));
    await waitFor(() => expect(put).toHaveBeenCalledOnce());
    expect((put.mock.calls[0] as unknown as [{ body: unknown }])[0].body).toEqual({ require: false });
  });

  it('saves the inactive days, kept within 7 to 3650', async () => {
    const { put } = show();
    const days = await screen.findByLabelText<HTMLInputElement>('Remove devices not seen for');
    fireEvent.input(days, { target: { value: '2' } });
    fireEvent.blur(days);
    await waitFor(() => expect(put).toHaveBeenCalledOnce());
    expect((put.mock.calls[0] as unknown as [{ body: unknown }])[0].body).toEqual({ inactiveDays: 7 });
    expect(days.value).toBe('7');
  });

  it('lists people, with counts only, and filters them', async () => {
    show();
    expect(await screen.findByText('2 of 3 turned on')).toBeTruthy();
    const table = screen.getByRole('table');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining('ana'), expect.stringContaining('ben'), expect.stringContaining('cy')]);
    expect(rows[1]?.textContent).toContain('Never');
    fireEvent.input(screen.getByRole('searchbox', { name: 'Filter by username' }), { target: { value: 'c' } });
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(2));
  });
});
