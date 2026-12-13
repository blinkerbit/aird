// Admin against a fake server: the people page (list, add, edit, reset,
// delete, invite), invites, plugins with the old ?p= link, shared mailboxes,
// switches, the non-admin view, and how refusals read.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { fakeSockets, startTestEngine, type FakeSockets } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { toasts, Toaster } from '@kit/toast';
import type * as ShellApi from '@shell';
import AdminScreen from './AdminScreen';
import type { AdminPlugins, AdminSettings, AdminUserDetail, AdminUsers, Decision, Invite, Mailboxes } from './api';
import { codeText, parseStamp } from './common';
import manifest from './manifest';
import { resetAdminState } from './state';

const nav = vi.hoisted(() => ({ urls: [] as string[] }));

vi.mock('@shell', async (importOriginal) => {
  const real = await importOriginal<typeof ShellApi>();
  return {
    ...real,
    navigate: (url: string) => {
      nav.urls.push(url);
    },
  };
});

const SETTINGS: AdminSettings = {
  flags: [
    { name: 'file_upload', group: 'instance', on: true, needs: null },
    { name: 'abac_engine', group: 'instance', on: false, needs: null },
    { name: 'webdav_server', group: 'instance', on: false, needs: 'webdav_package' },
    { name: 'gitlab_integration', group: 'plugin', on: true, needs: null },
    { name: 'mail_client', group: 'next', on: true, needs: null },
  ],
  hosting: { profile: 'open', effective: 'open', locked: false, profiles: ['cloudflare', 'wireguard', 'open'] },
  upload: { maxFileSizeMb: 10240, singleRequestMaxMb: 100, rangeChunkMb: 90, rangeUploadConcurrency: 16, wsChunkMb: 90, allowAllFileTypes: true },
  extensions: { allowed: ['.pdf'], known: ['.pdf', '.txt'] },
  sockets: {
    featureFlagsMaxConnections: 50,
    featureFlagsIdleTimeout: 600,
    fileStreamingMaxConnections: 200,
    fileStreamingIdleTimeout: 300,
    searchMaxConnections: 100,
    searchIdleTimeout: 180,
  },
  authentik: { enabled: false, localLogin: true, usernameHeader: 'X-authentik-username', nameHeader: 'X-authentik-name', logoutUrl: '', passwordUrl: '', secretSet: false },
  ldap: false,
};

const ADAM: AdminUserDetail = {
  id: 1,
  username: 'adam',
  displayName: 'Adam Admin',
  role: 'admin',
  active: true,
  createdAt: '2026-01-02 10:00:00',
  lastLogin: '2026-12-09T08:30:00+00:00Z',
  mustChangePassword: false,
  authentikUsername: '',
  mailbox: 'adam@example.test',
  recoveryEmail: 'adam@home.example',
  recoverySource: 'aird',
  authentik: { state: 'off', name: '', email: '' },
  recoveryDiffers: false,
  email: 'adam@home.example',
};
const BO: AdminUserDetail = {
  ...ADAM,
  id: 2,
  username: 'bo',
  displayName: 'Bo Berg',
  role: 'user',
  lastLogin: null,
  mailbox: 'bo@example.test',
  recoveryEmail: 'bo@mail.example',
  email: 'bo@mail.example',
};
const USERS: AdminUsers = { users: [ADAM, BO], directory: { state: 'off', fetchedAt: null }, passwordUrl: null, createMode: 'local', ldap: false, me: 'adam' };

function refuse(status: number, error: string, detail?: string): never {
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- the fake server answers with an error this way
  throw new Response(JSON.stringify(detail ? { error, detail } : { error }), { status, headers: { 'Content-Type': 'application/json' } });
}

function show(params: Readonly<Record<string, string>>, query: Readonly<Record<string, string>> = {}, settings: AdminSettings = SETTINGS) {
  const { server } = startTestEngine();
  server.route('GET', '/api/admin/settings', () => settings);
  render(
    <>
      <AdminScreen params={params} query={query} />
      <DialogHost />
      <Toaster />
    </>,
  );
  return server;
}

const bodyOf = (mock: { mock: { calls: unknown[][] } }, call = 0) => (mock.mock.calls[call] as [{ body: unknown }])[0].body;

beforeEach(() => {
  resetAdminState();
  nav.urls = [];
});

afterEach(() => {
  cleanup(); // unmount before the engine stops
  stopEngine();
  toasts.value = [];
});

describe('admin manifest', () => {
  it('has no nav item and keeps the old addresses as routes', () => {
    expect(manifest.nav).toBeUndefined();
    expect(manifest.icon).toBe('shield');
    expect(manifest.routes.map((route) => route.path)).toEqual(['/admin/:page?', '/admin/:page/:action/:id?']);
  });
});

describe('features page', () => {
  it('turns one feature off for one person', async () => {
    const grid = {
      features: ['mailReceive', 'mailSend', 'mailbox', 'chat', 'files'],
      users: [
        {
          id: 1,
          username: 'adam',
          displayName: 'Adam',
          features: { mailReceive: true, mailSend: true, mailbox: true, chat: true, files: true },
        },
      ],
    };
    const { server } = startTestEngine();
    server.route('GET', '/api/admin/settings', () => SETTINGS);
    server.route('GET', '/api/admin/features', () => grid);
    const save = vi.fn(() => ({ ...grid.users[0], features: { ...grid.users[0]?.features, chat: false } }));
    server.route('PATCH', '/api/admin/features', save);
    render(
      <>
        <AdminScreen params={{ page: 'features' }} query={{}} />
        <DialogHost />
        <Toaster />
      </>,
    );
    const chat = await screen.findByRole('switch', { name: 'Chat for Adam' });
    fireEvent.click(chat);
    await waitFor(() => expect(bodyOf(save)).toEqual({ username: 'adam', feature: 'chat', enabled: false }));
  });
});

describe('who sees it', () => {
  it('tells someone who is not an admin, without showing any page', async () => {
    const { server } = startTestEngine();
    server.route('GET', '/api/admin/settings', () => refuse(403, 'forbidden', 'admin_only'));
    render(<AdminScreen params={{ page: 'users' }} query={{}} />);
    expect(await screen.findByText('Only for admins')).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('shows the LDAP page only while LDAP sign-in is on', async () => {
    show({ page: 'overview' });
    const pages = await screen.findByRole('navigation');
    expect(await within(pages).findByText('Users')).toBeTruthy();
    expect(within(pages).queryByText('LDAP')).toBeNull();
    cleanup();
    stopEngine();
    resetAdminState();
    show({ page: 'overview' }, {}, { ...SETTINGS, ldap: true });
    expect(await within(await screen.findByRole('navigation')).findByText('LDAP')).toBeTruthy();
  });
});

describe('users page', () => {
  function people(params: Readonly<Record<string, string>> = { page: 'users' }) {
    const server = show(params);
    server.route('GET', '/api/admin/users', () => USERS);
    return server;
  }

  it("lists each person with their mailbox and email address", async () => {
    people();
    expect(await screen.findByText('Bo Berg')).toBeTruthy();
    expect(screen.getByText('bo@example.test')).toBeTruthy();
    expect(screen.getByText('bo@mail.example')).toBeTruthy();
    expect(screen.getByText('adam@example.test')).toBeTruthy();
    expect(screen.getByText(/Only Aird creates mailboxes/)).toBeTruthy();
  });

  it('adds a person from the old /admin/users/create address', async () => {
    const server = people({ page: 'users', action: 'create' });
    const create = vi.fn(() => ({ user: { ...BO, id: 3, username: 'cy' }, serviceToken: null }));
    server.route('POST', '/api/admin/users', create);
    const dialog = await screen.findByRole('dialog', { name: 'Add a person' });
    fireEvent.input(within(dialog).getByLabelText(/^Username/), { target: { value: 'cy' } });
    fireEvent.input(within(dialog).getByLabelText(/^Password/), { target: { value: 'Secret-pass-1' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await screen.findByText('cy was added.')).toBeTruthy();
    expect(bodyOf(create)).toMatchObject({ username: 'cy', password: 'Secret-pass-1', role: 'user' });
    expect(nav.urls).toContain('/admin/users');
  });

  it('says why a new person was refused, in the form', async () => {
    const server = people({ page: 'users', action: 'create' });
    server.route('POST', '/api/admin/users', () => refuse(409, 'conflict', 'username_taken'));
    const dialog = await screen.findByRole('dialog', { name: 'Add a person' });
    fireEvent.input(within(dialog).getByLabelText(/^Username/), { target: { value: 'bo' } });
    fireEvent.input(within(dialog).getByLabelText(/^Password/), { target: { value: 'Secret-pass-1' } });
    fireEvent.keyDown(within(dialog).getByLabelText(/^Password/), { key: 'Enter' });
    expect(await within(dialog).findByText('Someone already has that username.')).toBeTruthy();
  });

  it('adds a person to the Aird account as well, with its type, roles and attributes', async () => {
    const server = show({ page: 'users', action: 'create' });
    server.route('GET', '/api/admin/users', () => ({ ...USERS, createMode: 'directory' }));
    server.route('GET', '/api/admin/users/create-options', () => ({
      mode: 'directory',
      groups: [{ id: 'g1', name: 'staff', superuser: false }],
      roles: [{ id: 'r1', name: 'helpdesk' }],
      error: null,
    }));
    const create = vi.fn(() => ({ user: { ...BO, id: 3, username: 'robot' }, serviceToken: 'token-123' }));
    server.route('POST', '/api/admin/users', create);
    const dialog = await screen.findByRole('dialog', { name: 'Add a person' });
    fireEvent.input(within(dialog).getByLabelText(/^Username/), { target: { value: 'robot' } });
    fireEvent.input(within(dialog).getByLabelText(/^Password/), { target: { value: 'Secret-pass-1!' } });
    fireEvent.change(within(dialog).getByLabelText('Authentik type'), { target: { value: 'service_account' } });
    fireEvent.click(await within(dialog).findByLabelText('staff'));
    fireEvent.click(within(dialog).getByLabelText('helpdesk'));
    const attributes = within(dialog).getByLabelText('Attributes (JSON)');
    fireEvent.input(attributes, { target: { value: '[1]' } });
    expect(within(dialog).getByText(/Attributes must be a JSON object/)).toBeTruthy();
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Add' }).disabled).toBe(true);
    fireEvent.input(attributes, { target: { value: '{"team": "ops"}' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await screen.findByText('robot was added.')).toBeTruthy();
    expect(bodyOf(create)).toEqual({
      username: 'robot',
      password: 'Secret-pass-1!',
      role: 'user',
      name: '',
      email: '',
      type: 'service_account',
      path: 'users',
      active: true,
      groups: ['g1'],
      roles: ['r1'],
      attributes: { team: 'ops' },
      confirmSuperuser: false,
    });
    expect(await screen.findByText('token-123')).toBeTruthy();
  });

  it('edits a person from the old /admin/users/edit/<id> address and sends only what changed', async () => {
    const server = people({ page: 'users', action: 'edit', id: '2' });
    server.route('GET', '/api/admin/users/2', () => BO);
    const save = vi.fn(() => ({ ...BO, displayName: 'Bo Ng' }));
    server.route('PATCH', '/api/admin/users/2', save);
    const dialog = await screen.findByRole('dialog', { name: 'Edit bo' });
    expect(within(dialog).getByText(/bo@example\.test/)).toBeTruthy();
    fireEvent.input(within(dialog).getByLabelText('Display name'), { target: { value: 'Bo Ng' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('bo was saved.')).toBeTruthy();
    expect(bodyOf(save)).toEqual({ displayName: 'Bo Ng' });
  });

  it('resets a password after asking and shows the new one once', async () => {
    const server = people();
    const reset = vi.fn(() => ({ username: 'bo', password: 'tmp-Pass-42' }));
    server.route('POST', '/api/admin/users/2/reset-password', reset);
    await screen.findByText('Bo Berg');
    // Only bo has the button: nobody resets their own password here.
    fireEvent.click(screen.getByRole('button', { name: 'Reset password' }));
    const ask = await screen.findByRole('dialog', { name: "Reset bo's password?" });
    fireEvent.click(within(ask).getByRole('button', { name: 'Reset password' }));
    const shown = await screen.findByRole('dialog', { name: 'New password for bo' });
    expect(within(shown).getByText('tmp-Pass-42')).toBeTruthy();
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('deletes a person after asking, naming their mailbox', async () => {
    const server = people();
    const remove = vi.fn(() => ({ deleted: true, username: 'bo' }));
    server.route('DELETE', '/api/admin/users/2', remove);
    await screen.findByText('Bo Berg');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const ask = await screen.findByRole('dialog', { name: 'Delete bo?' });
    expect(within(ask).getByText(/bo@example\.test is removed/)).toBeTruthy();
    fireEvent.click(within(ask).getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('bo was deleted.')).toBeTruthy();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('invites someone by email, and says when the address is taken', async () => {
    const server = people();
    const invite = vi.fn(() => ({ invite: null }));
    server.route('POST', '/api/admin/invites', invite);
    fireEvent.input(await screen.findByLabelText('Email address'), { target: { value: 'dee@example.org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send invite' }));
    expect(await screen.findByText('Invite sent to dee@example.org.')).toBeTruthy();
    expect(bodyOf(invite)).toEqual({ email: 'dee@example.org', fullAccount: true });

    server.route('POST', '/api/admin/invites', () => refuse(409, 'conflict', 'email_taken'));
    fireEvent.input(screen.getByLabelText('Email address'), { target: { value: 'bo@mail.example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send invite' }));
    expect(await screen.findByText('That email address already belongs to someone in Aird.')).toBeTruthy();
  });
});

describe('invites page', () => {
  const PENDING: Invite = {
    id: 5,
    email: 'eve@example.org',
    status: 'pending',
    nominatedBy: 'bo',
    authentikUsername: '',
    fullAccount: false,
    expiresAt: null,
    createdAt: '2026-12-08 09:00:00',
    updatedAt: null,
    canResend: false,
    canWithdraw: false,
  };
  const SENT: Invite = { ...PENDING, id: 6, email: 'fay@example.org', status: 'sent', nominatedBy: 'adam', canResend: true, canWithdraw: true, expiresAt: '2026-12-15T09:00:00+00:00' };
  const DIRECTORY = {
    enabled: true,
    ready: true,
    baseUrl: 'https://auth.example.test',
    flowId: 'enroll',
    fromAddress: 'invites@example.test',
    publicBase: 'https://example.test',
    tokenSet: true,
    webhookTokenSet: true,
    relayUsername: 'relay',
    relayPasswordSet: true,
    relayPort: 2525,
  };

  it('approves a suggestion as a sharing-only account and withdraws a sent invite', async () => {
    const server = show({ page: 'invites' });
    server.route('GET', '/api/admin/invites', () => ({ invites: [PENDING, SENT], directory: DIRECTORY }));
    const approve = vi.fn(() => ({ invite: { ...PENDING, status: 'sent' } }));
    const withdraw = vi.fn(() => ({ invite: { ...SENT, status: 'withdrawn' } }));
    server.route('POST', '/api/admin/invites/5/approve', approve);
    server.route('POST', '/api/admin/invites/6/withdraw', withdraw);

    expect(await screen.findByText('eve@example.org')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Full account', { selector: 'input' }));
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Invite sent to eve@example.org.')).toBeTruthy();
    expect(bodyOf(approve)).toEqual({ fullAccount: false });

    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }));
    const ask = await screen.findByRole('dialog', { name: 'Withdraw the invite to fay@example.org?' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Withdraw' }));
    expect(await screen.findByText('The invite to fay@example.org was withdrawn.')).toBeTruthy();
    expect(withdraw).toHaveBeenCalledTimes(1);
  });
});

describe('plugins page', () => {
  const PLUGINS: AdminPlugins = {
    plugins: [
      { id: 'gitlab', label: 'GitLab', flag: 'gitlab_integration', flagOn: true, available: true, audience: 'user', href: '/gitlab', scope: 'all', usernames: [] },
      { id: 'polls', label: 'Polls', flag: 'polls', flagOn: false, available: true, audience: 'user', href: null, scope: 'none', usernames: [] },
    ],
    usernames: ['adam', 'bo'],
    onedrive: {
      rootPath: '/Aird',
      syncIntervalMinutes: 60,
      authSource: 'device',
      clientId: '',
      tenant: 'common',
      tokenEnvVar: '',
      tokenConfigured: false,
      tokenStatus: '',
      storedTokenSet: false,
      devicePending: false,
      deviceCode: null,
      deviceUrl: null,
    },
    onedriveBrowser: { clientId: '', tenant: 'common' },
    gitlab: { defaultHost: 'https://gitlab.com', boards: [], tokenSource: 'env', tokenEnvVar: 'GITLAB_TOKEN', tokenConfigured: true, tokenStatus: '', storedTokenSet: false },
  };

  it('lists plugins with links in the old ?p= form', async () => {
    const server = show({ page: 'plugins' });
    server.route('GET', '/api/admin/plugins', () => PLUGINS);
    const link = await screen.findByRole('link', { name: /GitLab/ });
    expect(link.getAttribute('href')).toBe('/admin/plugins?p=gitlab');
    expect(screen.getByText('Switched off')).toBeTruthy();
  });

  it('opens one plugin from /admin/plugins?p=<id> and saves who may use it', async () => {
    const server = show({ page: 'plugins' }, { p: 'gitlab' });
    server.route('GET', '/api/admin/plugins', () => PLUGINS);
    const access = vi.fn(() => ({ plugin: { ...PLUGINS.plugins[0], scope: 'users', usernames: ['bo'] }, unknown: [] }));
    server.route('PUT', '/api/admin/plugins/gitlab/access', access);
    const group = await screen.findByRole('region', { name: 'GitLab' });
    expect(screen.getByLabelText('GitLab address')).toBeTruthy();
    fireEvent.click(within(group).getByLabelText('Only the people I pick'));
    fireEvent.click(within(group).getByLabelText('bo'));
    fireEvent.click(within(group).getByRole('button', { name: 'Save' }));
    expect(await within(group).findByText('Saved.')).toBeTruthy();
    expect(bodyOf(access)).toEqual({ scope: 'users', usernames: ['bo'] });
  });

  it('backs the server up now, saves every backup rule, and adds a folder pair', async () => {
    const server = show({ page: 'plugins' }, { p: 'onedrive' });
    const onedrive = { id: 'onedrive', label: 'OneDrive host backup', flag: 'onedrive_backup', flagOn: true, available: true, audience: 'admin', href: null, scope: 'none', usernames: [] };
    server.route('GET', '/api/admin/plugins', () => ({ ...PLUGINS, plugins: [...PLUGINS.plugins, onedrive] }));
    server.route('GET', '/api/onedrive-host/status', () => ({ runtime: { paused: false, in_progress: false, queued: 2, failed: [] }, last_run: null }));
    server.route('GET', '/api/onedrive-host/maps', () => ({ maps: [] }));
    const rules = { paths: ['docs'], include_untracked: false, include_aird_config: true, sync_paused: false };
    server.route('GET', '/api/onedrive-host/rules', () => rules);
    const sync = vi.fn(() => ({ ok: true }));
    server.route('POST', '/api/onedrive-host/sync', sync);
    const saveRules = vi.fn(() => ({ ...rules, sync_paused: true }));
    server.route('PUT', '/api/onedrive-host/rules', saveRules);
    const addMap = vi.fn(() => ({ ok: true }));
    server.route('PUT', '/api/onedrive-host/maps', addMap);

    const backup = await screen.findByRole('region', { name: 'Server backup' });
    expect(within(backup).getByText(/2 waiting, 0 failed/)).toBeTruthy();
    fireEvent.click(within(backup).getByRole('button', { name: 'Back up now' }));
    expect(await screen.findByText('Backup started.')).toBeTruthy();
    expect(sync).toHaveBeenCalledTimes(1);

    fireEvent.click(within(backup).getByLabelText('Pause backups'));
    fireEvent.click(within(backup).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveRules).toHaveBeenCalledTimes(1));
    expect(bodyOf(saveRules)).toEqual({ sync_paused: true, paths: ['docs'], include_untracked: false, include_aird_config: true });

    fireEvent.input(within(backup).getByLabelText('Server folder'), { target: { value: '/srv/team' } });
    fireEvent.input(within(backup).getByLabelText('OneDrive folder'), { target: { value: 'Backups/team' } });
    fireEvent.click(within(backup).getByRole('button', { name: 'Add pair' }));
    await waitFor(() => expect(addMap).toHaveBeenCalledTimes(1));
    expect(bodyOf(addMap)).toEqual({ username: 'admin', local_path: '/srv/team', remote_path: 'Backups/team' });
  });

  it('says which board is incomplete', async () => {
    const server = show({ page: 'plugins' }, { p: 'gitlab' });
    server.route('GET', '/api/admin/plugins', () => PLUGINS);
    server.route('PUT', '/api/admin/plugins/gitlab', () => refuse(400, 'bad_request', 'board_invalid:1'));
    const gitlab = await screen.findByRole('region', { name: 'GitLab settings' });
    fireEvent.click(within(gitlab).getByRole('button', { name: 'Add board' }));
    fireEvent.click(within(gitlab).getByRole('button', { name: 'Save' }));
    expect(await within(gitlab).findByText(/Board 1 isn't complete/)).toBeTruthy();
  });
});

describe('mailboxes page', () => {
  const MAILBOXES: Mailboxes = {
    configured: true,
    domain: 'example.test',
    reachable: true,
    people: [
      { username: 'adam', address: 'adam@example.test' },
      { username: 'bo', address: 'bo@example.test' },
    ],
    shared: [
      {
        address: 'support@example.test',
        name: 'Support',
        createdBy: 'adam',
        createdAt: '2026-11-01 10:00:00',
        usage: '',
        missing: false,
        members: [{ username: 'bo', mailbox: 'bo@example.test', state: 'ok', addedBy: 'adam', addedAt: null }],
        candidates: [{ username: 'adam', address: 'adam@example.test' }],
      },
    ],
  };

  it('makes a shared mailbox and says when a member could not be added', async () => {
    const server = show({ page: 'mailboxes' });
    server.route('GET', '/api/admin/mailboxes', () => MAILBOXES);
    const make = vi.fn(() => ({ address: 'office@example.test', failed: [{ username: 'bo', reason: 'member_no_mailbox' }] }));
    server.route('POST', '/api/admin/mailboxes', make);
    expect(await screen.findByText('Support')).toBeTruthy();
    fireEvent.input(screen.getByLabelText('Address'), { target: { value: 'Office' } });
    const people = screen.getByRole('group', { name: 'Who can use it' });
    fireEvent.click(within(people).getByLabelText(/^bo/));
    fireEvent.click(screen.getByRole('button', { name: 'Make mailbox' }));
    expect(await screen.findByText('office@example.test is ready, but not everyone could be added: bo: this person has no mailbox yet')).toBeTruthy();
    expect(bodyOf(make)).toEqual({ local: 'office', name: '', members: ['bo'] });
  });

  it('deletes a shared mailbox only when its address is typed', async () => {
    const server = show({ page: 'mailboxes' });
    server.route('GET', '/api/admin/mailboxes', () => MAILBOXES);
    const remove = vi.fn((request: { url: URL }) => ({ deleted: true, address: request.url.searchParams.get('confirm') }));
    server.route('DELETE', '/api/admin/mailboxes/support%40example.test', remove);
    await screen.findByText('Support');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const ask = await screen.findByRole('dialog', { name: 'Delete support@example.test?' });
    fireEvent.input(within(ask).getByLabelText('Type support@example.test to confirm'), { target: { value: 'support@example.test' } });
    fireEvent.click(within(ask).getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('support@example.test was deleted.')).toBeTruthy();
    expect((remove.mock.calls[0] as unknown as [{ url: URL }])[0].url.searchParams.get('confirm')).toBe('support@example.test');
  });

  it('gives a member access on the mail server again', async () => {
    const server = show({ page: 'mailboxes' });
    const support = MAILBOXES.shared[0]!;
    const broken: Mailboxes = {
      ...MAILBOXES,
      shared: [{ ...support, members: [{ username: 'bo', mailbox: 'bo@example.test', state: 'not-on-server', addedBy: 'adam', addedAt: null }] }],
    };
    server.route('GET', '/api/admin/mailboxes', () => broken);
    const add = vi.fn(() => MAILBOXES);
    server.route('POST', '/api/admin/mailboxes/support%40example.test/members', add);
    fireEvent.click(await screen.findByRole('button', { name: 'Fix access' }));
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    expect(bodyOf(add)).toEqual({ username: 'bo' });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Fix access' })).toBeNull());
  });

  it('says when this server has no mail', async () => {
    const server = show({ page: 'mailboxes' });
    server.route('GET', '/api/admin/mailboxes', () => ({ ...MAILBOXES, configured: false }));
    expect(await screen.findByText("Aird doesn't run mail here")).toBeTruthy();
  });
});

describe('overview page', () => {
  it('turns a switch off at once, and asks before turning on the policy engine', async () => {
    const server = show({ page: 'overview' });
    const flag = vi.fn((request: { body: unknown }) => ({ name: 'file_upload', on: (request.body as { on: boolean }).on, notice: null }));
    server.route('PUT', '/api/admin/flags/file_upload', flag);
    const abac = vi.fn(() => ({ name: 'abac_engine', on: true, notice: null }));
    server.route('PUT', '/api/admin/flags/abac_engine', abac);

    fireEvent.click(await screen.findByLabelText('Upload files'));
    await waitFor(() => expect(flag).toHaveBeenCalledTimes(1));
    expect(bodyOf(flag)).toEqual({ on: false });
    expect(screen.getByText("This server lacks the WebDAV package, so this switch does nothing yet.")).toBeTruthy();

    fireEvent.click(screen.getByLabelText(/^Policy engine/));
    const ask = await screen.findByRole('dialog', { name: 'Turn on the policy engine?' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(abac).not.toHaveBeenCalled();
  });

  it('shows a range error next to the upload limits', async () => {
    const server = show({ page: 'overview' });
    server.route('PUT', '/api/admin/settings/upload', () => refuse(400, 'bad_request', 'number_range:rangeChunkMb'));
    fireEvent.input(await screen.findByLabelText('HTTP piece size (MB)'), { target: { value: '500' } });
    const uploads = screen.getByRole('region', { name: 'Uploads' });
    fireEvent.click(within(uploads).getByRole('button', { name: 'Save' }));
    expect(await within(uploads).findByText('HTTP piece size (MB) is outside the range it allows.')).toBeTruthy();
  });
});

describe('reading the server', () => {
  it('turns reason codes into sentences, with the field or number they name', async () => {
    startTestEngine();
    render(<AdminScreen params={{ page: 'nothing' }} query={{}} />);
    // The catalog loads with the screen.
    await waitFor(() => expect(codeText('username_taken')).toBe('Someone already has that username.'));
    expect(codeText('number_range:port')).toBe('Port is outside the range it allows.');
    expect(codeText('value_invalid:somethingNew')).toBe("somethingNew isn't valid.");
    expect(codeText('board_invalid:2')).toMatch(/^Board 2 isn't complete/);
    expect(codeText('message:Authentik says no')).toBe('Authentik says no');
    expect(codeText('not a code')).toBeNull();
    expect(codeText('never_heard_of_it')).toBeNull();
  });

  it('reads the times the server sends, including the old "+00:00Z" ones', () => {
    expect(parseStamp('2026-12-09T08:30:00+00:00Z')?.toISOString()).toBe('2026-12-09T08:30:00.000Z');
    expect(parseStamp('2026-12-09 08:30:00')?.toISOString()).toBe('2026-12-09T08:30:00.000Z');
    expect(parseStamp('2026-12-09T08:30:00+02:00')?.toISOString()).toBe('2026-12-09T06:30:00.000Z');
    expect(parseStamp('')).toBeNull();
    expect(parseStamp('soon')).toBeNull();
  });
});

describe('path rules page', () => {
  const RULES = {
    tags: [{ id: 1, tag: 'finance', glob_pattern: 'finance/**', priority: 10, created_at: '2026-11-01 10:00:00', created_by: 'adam' }],
    colors: { finance: '#6366f1' },
  };

  it('adds a rule, renames a tag, and says the engine is off', async () => {
    const server = show({ page: 'tags' });
    server.route('GET', '/admin/api/abac/tags', () => RULES);
    const add = vi.fn(() => ({ id: 2 }));
    server.route('POST', '/admin/api/abac/tags', add);
    const rename = vi.fn(() => ({ rules_updated: 1 }));
    server.route('POST', '/admin/api/abac/tag-rename', rename);

    expect(await screen.findByText('finance/**')).toBeTruthy();
    expect(screen.getByText(/The policy engine is off/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Browse files' }).getAttribute('href')).toBe('/tagged/finance');

    fireEvent.input(screen.getByLabelText('Tag'), { target: { value: 'legal' } });
    fireEvent.input(screen.getByLabelText('Path pattern'), { target: { value: 'legal/**' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add rule' }));
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    expect(bodyOf(add)).toEqual({ tag: 'legal', glob_pattern: 'legal/**', priority: 0, auto_color: true });

    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    const ask = await screen.findByRole('dialog', { name: 'Rename finance' });
    fireEvent.input(within(ask).getByLabelText('New name'), { target: { value: 'money' } });
    fireEvent.click(within(ask).getByRole('button', { name: 'Rename' }));
    await waitFor(() => expect(rename).toHaveBeenCalledTimes(1));
    expect(bodyOf(rename)).toEqual({ old_tag: 'finance', new_tag: 'money' });
  });

  it("shares a tag's files with picked people and shows the link and token once", async () => {
    const server = show({ page: 'tags' });
    server.route('GET', '/admin/api/abac/tags', () => RULES);
    const share = vi.fn(() => ({ url: '/shared/abc', id: 'abc', secret_token: 'tok-9' }));
    server.route('POST', '/share/create', share);
    fireEvent.click(await screen.findByRole('button', { name: 'Share' }));
    const dialog = await screen.findByRole('dialog', { name: 'Share files tagged finance' });
    fireEvent.input(within(dialog).getByLabelText('Only these people (optional)'), { target: { value: 'bo, cy' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Make share' }));
    expect(await within(dialog).findByText('tok-9')).toBeTruthy();
    expect(within(dialog).getByText(`${globalThis.location.origin}/shared/abc`)).toBeTruthy();
    expect(bodyOf(share)).toEqual({ share_type: 'tag', tag_name: 'finance', paths: [], allowed_users: ['bo', 'cy'], expiry_date: null, disable_token: false });
  });
});

describe('policies page', () => {
  const POLICY = {
    id: 1,
    name: 'default-user-permit',
    description: 'Everyone may read.',
    effect: 'permit' as const,
    target_actions: ['file.read'],
    condition: {},
    priority: 10,
    enabled: true,
  };

  it('turns a policy off with its whole definition', async () => {
    const server = show({ page: 'policies' });
    server.route('GET', '/admin/api/abac/policies', () => ({ policies: [POLICY] }));
    const save = vi.fn(() => ({ updated: true, id: 1 }));
    server.route('POST', '/admin/api/abac/policies/1', save);
    fireEvent.click(await screen.findByLabelText('default-user-permit is on'));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(bodyOf(save)).toEqual({
      name: 'default-user-permit',
      description: 'Everyone may read.',
      effect: 'permit',
      target_actions: ['file.read'],
      condition: {},
      priority: 10,
      enabled: false,
    });
  });

  it('checks the condition is JSON before saving a new policy', async () => {
    const server = show({ page: 'policies' });
    server.route('GET', '/admin/api/abac/policies', () => ({ policies: [] }));
    const create = vi.fn(() => ({ id: 2 }));
    server.route('POST', '/admin/api/abac/policies', create);
    fireEvent.click(await screen.findByRole('button', { name: 'New policy' }));
    const dialog = await screen.findByRole('dialog', { name: 'New policy' });
    fireEvent.input(within(dialog).getByLabelText(/^Name/), { target: { value: 'pii-office-hours' } });
    fireEvent.click(within(dialog).getByLabelText('file.read'));
    fireEvent.click(within(dialog).getByLabelText(/^Refuse/));
    const condition = within(dialog).getByLabelText('Condition');
    fireEvent.input(condition, { target: { value: '{"tag_present": "pii"' } });
    expect(await within(dialog).findByText("That isn't valid JSON.")).toBeTruthy();
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
    fireEvent.input(condition, { target: { value: '{"tag_present": "pii"}' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('pii-office-hours was saved.')).toBeTruthy();
    expect(bodyOf(create)).toEqual({
      name: 'pii-office-hours',
      description: null,
      effect: 'deny',
      target_actions: ['file.read'],
      condition: { tag_present: 'pii' },
      priority: 100,
      enabled: true,
    });
  });
});

describe('user attributes page', () => {
  it("sets an attribute for a person, and shows the old pages' own words when refused", async () => {
    const server = show({ page: 'user-attributes' });
    server.route('GET', '/admin/api/abac/user-attributes', () => ({ attrs: [{ id: 1, username: 'bo', key: 'clearance', value: 'internal', updated_at: null }] }));
    server.route('GET', '/api/admin/users', () => USERS);
    const set = vi.fn(() => ({ ok: true }));
    server.route('POST', '/admin/api/abac/user-attributes', set);

    expect(await screen.findByText('internal')).toBeTruthy();
    const person = await screen.findByLabelText('Person');
    await waitFor(() => expect(within(person).getByRole('option', { name: 'bo' })).toBeTruthy());
    fireEvent.change(person, { target: { value: 'bo' } });
    fireEvent.input(screen.getByLabelText('Key'), { target: { value: 'managed_device' } });
    fireEvent.input(screen.getByLabelText('Value'), { target: { value: 'true' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set' }));
    expect(await screen.findByText('managed_device set for bo.')).toBeTruthy();
    expect(bodyOf(set)).toEqual({ username: 'bo', key: 'managed_device', value: 'true' });

    server.route('POST', '/admin/api/abac/user-attributes', () => refuse(400, 'Email is changed from the user edit page'));
    fireEvent.input(screen.getByLabelText('Key'), { target: { value: 'email' } });
    fireEvent.input(screen.getByLabelText('Value'), { target: { value: 'bo@example.org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set' }));
    expect(await screen.findByText('Email is changed from the user edit page')).toBeTruthy();
  });
});

describe('audit log page', () => {
  const stored = {
    id: 3,
    at: '2026-12-09T09:00:00+00:00Z',
    username: 'bo',
    action: 'file.read',
    resource: 'pii/list.csv',
    decision: 'deny' as const,
    reason: 'outside hours',
    policyId: 2,
    policyName: 'time-gated-pii',
    ip: 'home',
  };
  /** A decision as /ws/policy-decisions sends it. */
  const frame = (resource: string, decision: 'permit' | 'deny') => ({
    type: 'policy_decision',
    username: 'cleo',
    action: 'file.write',
    resource,
    decision,
    reason: 'owner',
    policy_id: null,
    policy_name: null,
    ip: '192.0.2.7',
    decided_at: 1_765_000_000,
  });
  let sockets: FakeSockets;

  beforeEach(() => {
    sockets = fakeSockets();
  });

  afterEach(() => {
    sockets.restore();
  });

  /** Opens the Policy decisions tab; `reply` answers GET /api/admin/decisions. */
  async function decisionsTab(reply: () => object) {
    const server = show({ page: 'audit' });
    server.route('GET', '/api/admin/audit', () => ({ entries: [], total: 0, limit: 100, offset: 0, actions: [] }));
    server.route('GET', '/api/admin/decisions', reply);
    fireEvent.click(await screen.findByRole('tab', { name: 'Policy decisions' }));
  }

  /** The resources of the decision rows, top to bottom, in the list that shows `text`. */
  function resources(text: string) {
    const list = screen.getByText(text).closest('ul');
    if (!list) throw new Error(`${text} is not in a list`);
    return within(list)
      .getAllByRole('listitem')
      .map((row) => row.querySelectorAll('code')[1]?.textContent);
  }

  const isNew = (text: string) => screen.getByText(text).closest('li')?.classList.contains('admin-decision-new');

  it('adds decisions as they happen, newest first and filtered like the rest, and closes the feed with the tab', async () => {
    await decisionsTab(() => ({ decisions: [stored], limit: 100, offset: 0, engine: true, storing: false }));
    expect(await screen.findByText('pii/list.csv')).toBeTruthy();
    expect(screen.getByText('Connecting…')).toBeTruthy();
    const socket = await waitFor(() => sockets.last('/ws/policy-decisions'));
    socket.accept();
    expect(await screen.findByText('Live')).toBeTruthy();

    socket.push(frame('team/plan.md', 'permit'));
    socket.push({ type: 'feature_flag' });
    socket.push(null);
    socket.push(frame('team/budget.xlsx', 'deny'));
    expect(await screen.findByText('team/budget.xlsx')).toBeTruthy();
    expect(resources('team/budget.xlsx')).toEqual(['team/budget.xlsx', 'team/plan.md', 'pii/list.csv']);
    expect([isNew('team/budget.xlsx'), isNew('team/plan.md'), isNew('pii/list.csv')]).toEqual([true, true, false]);

    // This server doesn't record decisions, so the live ones stay; the filter applies to them too.
    fireEvent.change(screen.getByLabelText('Decision'), { target: { value: 'deny' } });
    await waitFor(() => expect(screen.queryByText('team/plan.md')).toBeNull());
    expect(resources('team/budget.xlsx')).toEqual(['team/budget.xlsx', 'pii/list.csv']);

    fireEvent.click(screen.getByRole('tab', { name: 'Actions' }));
    expect(socket.closedWith).toBe(1000);
  });

  it('lets the recorded list take over the live rows on Refresh where decisions are recorded', async () => {
    let recorded: Decision[] = [stored];
    await decisionsTab(() => ({ decisions: recorded, limit: 100, offset: 0, engine: true, storing: true }));
    const socket = await waitFor(() => sockets.last('/ws/policy-decisions'));
    socket.accept();
    socket.push(frame('team/plan.md', 'permit'));
    expect(await screen.findByText('team/plan.md')).toBeTruthy();
    expect(isNew('team/plan.md')).toBe(true);

    recorded = [{ ...stored, id: 4, username: 'cleo', action: 'file.write', resource: 'team/plan.md', decision: 'permit' }, stored];
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(isNew('team/plan.md')).toBe(false));
    expect(resources('team/plan.md')).toEqual(['team/plan.md', 'pii/list.csv']);
  });

  it('says when the feed drops, reconnects, and stops for good when the server refuses it', async () => {
    await decisionsTab(() => ({ decisions: [], limit: 100, offset: 0, engine: true, storing: true }));
    const first = await waitFor(() => sockets.last('/ws/policy-decisions'));
    first.accept();
    expect(await screen.findByText('Live')).toBeTruthy();
    first.drop(1006);
    expect(await screen.findByText('Reconnecting…')).toBeTruthy();
    await waitFor(() => expect(sockets.opened).toHaveLength(2), { timeout: 3000 });
    const second = sockets.last('/ws/policy-decisions');
    second.accept();
    expect(await screen.findByText('Live')).toBeTruthy();
    second.drop(1008, 'admin only');
    expect(await screen.findByText('Live updates stopped')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(sockets.opened).toHaveLength(2);
  });

  it('listens while the policy engine is off too, so decisions show as soon as it is turned on', async () => {
    await decisionsTab(() => ({ decisions: [], limit: 100, offset: 0, engine: false, storing: false }));
    expect(await screen.findByText('No decisions recorded.')).toBeTruthy();
    const socket = await waitFor(() => sockets.last('/ws/policy-decisions'));
    socket.accept();
    expect(await screen.findByText('Live')).toBeTruthy();
    socket.push(frame('team/plan.md', 'permit'));
    expect(await screen.findByText('team/plan.md')).toBeTruthy();
    expect(screen.queryByText('No decisions recorded.')).toBeNull();
  });

  it('pages through the log, filters by action, downloads the CSV from the old address, and shows policy decisions', async () => {
    const server = show({ page: 'audit' });
    const log = vi.fn((request: { url: URL }) => ({
      entries: [{ id: 9, at: '2026-12-09T08:30:00+00:00Z', username: 'adam', action: request.url.searchParams.get('action') ?? 'admin_create_user', details: 'user=bo', ip: 'office' }],
      total: 150,
      limit: 100,
      offset: Number(request.url.searchParams.get('offset') ?? 0),
      actions: ['admin_create_user', 'feature_flag'],
    }));
    server.route('GET', '/api/admin/audit', log);
    server.route('GET', '/api/admin/decisions', () => ({
      decisions: [stored],
      limit: 100,
      offset: 0,
      engine: true,
      storing: true,
    }));

    expect(await screen.findByText('user=bo')).toBeTruthy();
    expect(screen.getByText('1–100 of 150')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    expect(await screen.findByText('101–150 of 150')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Action'), { target: { value: 'feature_flag' } });
    await waitFor(() => expect(log.mock.calls.at(-1)?.[0].url.searchParams.get('action')).toBe('feature_flag'));
    expect(log.mock.calls.at(-1)?.[0].url.searchParams.get('offset')).toBe('0');

    expect(screen.getByRole('link', { name: 'Download CSV' }).getAttribute('href')).toBe('/admin/audit?format=csv');

    fireEvent.click(screen.getByRole('tab', { name: 'Policy decisions' }));
    expect(await screen.findByText('pii/list.csv')).toBeTruthy();
    expect(screen.getByText(/time-gated-pii · outside hours/)).toBeTruthy();
  });
});

describe('network shares and user paths', () => {
  it('makes a WebDAV share and says when the port is taken', async () => {
    const server = show({ page: 'network-shares' });
    server.route('GET', '/api/admin/network-shares', () => ({ shares: [], protocols: { smb: false, webdav: true, smbInstalled: false, webdavInstalled: true }, host: 'files.example.test' }));
    server.route('POST', '/api/admin/network-shares', () => refuse(409, 'conflict', 'port_taken'));
    fireEvent.input(await screen.findByLabelText(/^Name/), { target: { value: 'team' } });
    fireEvent.input(screen.getByLabelText(/^Folder on the server/), { target: { value: '/srv/team' } });
    fireEvent.input(screen.getByLabelText(/^Username/), { target: { value: 'team' } });
    fireEvent.input(screen.getByLabelText(/^Password/), { target: { value: 'Share-pass-1234!' } });
    fireEvent.click(screen.getByRole('button', { name: 'Make share' }));
    expect(await screen.findByText('Another share already uses that port.')).toBeTruthy();

    const made = vi.fn(() => ({
      share: { id: 's1', name: 'team', folderPath: '/srv/team', protocol: 'webdav', port: 8443, username: 'team', enabled: true, readOnly: false, running: true, createdAt: null },
      started: true,
    }));
    server.route('POST', '/api/admin/network-shares', made);
    fireEvent.click(screen.getByRole('button', { name: 'Make share' }));
    expect(await screen.findByText('team is running.')).toBeTruthy();
    expect(bodyOf(made)).toEqual({ name: 'team', folderPath: '/srv/team', protocol: 'webdav', port: 8443, username: 'team', password: 'Share-pass-1234!', readOnly: false });
  });

  it('shows a server folder in the Files of the people picked', async () => {
    const server = show({ page: 'paths' });
    server.route('GET', '/api/admin/paths', () => ({ paths: [], users: ['adam', 'bo'] }));
    const add = vi.fn(() => ({ created: 1, mountName: 'team' }));
    server.route('POST', '/api/admin/paths', add);
    fireEvent.input(await screen.findByLabelText('Folder on the server'), { target: { value: '/srv/team' } });
    fireEvent.click(screen.getByLabelText('For everyone'));
    fireEvent.click(screen.getByLabelText('bo'));
    fireEvent.click(screen.getByRole('button', { name: 'Add path' }));
    expect(await screen.findByText('team added for 1 person.')).toBeTruthy();
    expect(bodyOf(add)).toEqual({ hostPath: '/srv/team', mountName: '', everyone: false, usernames: ['bo'], writable: true });
  });
});

describe('LDAP page', () => {
  it('lists directories, turns one off, and offers no sync', async () => {
    const server = show({ page: 'ldap' }, {}, { ...SETTINGS, ldap: true });
    server.route('GET', '/api/admin/ldap', () => ({
      configs: [{ id: 4, name: 'Office', server: 'ldaps://ldap.example.test', baseDn: 'dc=example,dc=test', memberAttribute: 'member', userTemplate: '', active: true, createdAt: null }],
      syncs: [],
    }));
    const patch = vi.fn(() => ({ id: 4, active: false }));
    server.route('PATCH', '/api/admin/ldap/4', patch);
    expect(await screen.findByText('ldaps://ldap.example.test')).toBeTruthy();
    expect(screen.getByText(/Syncing people from LDAP isn't offered/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Sync/ })).toBeNull();
    fireEvent.click(screen.getByLabelText('Office is in use'));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(bodyOf(patch)).toEqual({ active: false });
  });
});
