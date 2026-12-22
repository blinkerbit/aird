// Admin → Security → Admin recovery against a fake server and a fake lib/e2ee:
// hidden while the server answers 404 (deploy setting off); the key, a new
// key after asking; domain chips refuse what isn't a domain; the account
// list's "Select all shown" and "Clear"; Preview, and a bad pattern marked;
// Save asks first when someone would stop being managed; recovering an
// account through each of its states.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { forgetE2EE } from '@kit/e2ee/lib';
import { resetFakeE2EE } from '@kit/e2ee/testing';
import { toasts, Toaster } from '@kit/toast';
import type { PendingDevice } from '@lib/e2ee';
import type * as ShellApi from '@shell';
import { resetAdminState } from '../state';
import { badPatternIndex, cleanDomain, dropsRules, type ManagedList, type ManagedPerson, type ManagedRules, type RecoveryInfo } from './recovery';
import { type KeysPerson, SecurityPage } from './security';

const extra = vi.hoisted(() => ({ openRecovery: null as null | ((user: string, kit: string) => Promise<unknown>) }));
vi.mock('@lib/e2ee', async () => {
  const { fakeE2EEModule } = await import('@kit/e2ee/testing');
  return {
    ...fakeE2EEModule,
    openRecovery: (user: string, kit: string) => (extra.openRecovery ? extra.openRecovery(user, kit) : Promise.reject(new Error('not faked'))),
  };
});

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

const ZERO_KIT = `${'abandon '.repeat(23)}art`;
const SIX = 'zoo zone youth wrist wrap worth';

const PEOPLE: KeysPerson[] = ['ana', 'ben', 'bob', 'cy'].map((user) => ({ user, state: 'on', devices: 1, lastSeen: null, createdAt: null }));

const MANAGED: ManagedPerson[] = [
  { user: 'ana', email: 'ana@corp.example', state: 'on', lock: 'protected' },
  { user: 'ben', email: 'ben@corp.example', state: 'on', lock: 'waiting' },
  { user: 'cy', state: 'off', lock: 'off' },
];

const INFO = (rules: Partial<ManagedRules> = {}, key = true): RecoveryInfo => ({
  key: key ? { id: 'AbCdEfGhIjKlMnOpQrStUv', by: 'adam', created: Date.UTC(2026, 11, 21), fingerprint: 'AbCd EfGh IjKl MnOp QrSt Uv' } : null,
  history: key ? [{ id: 'OldOldOldOldOldOldOldO', by: 'adam', created: Date.UTC(2026, 11, 1), retiredAt: Date.UTC(2026, 11, 21) }] : [],
  rules: { domains: ['corp.example'], people: ['ana', 'ben'], patterns: [], ...rules },
  counts: { managed: 3, off: 1, protected: 1, waiting: 1 },
});

const list = (people: readonly ManagedPerson[]): ManagedList => ({ total: people.length, people });

function serve(info: RecoveryInfo | null = INFO()) {
  const { server } = startTestEngine();
  server.route('GET', '/api/admin/keys/settings', () => ({ require: false, inactiveDays: 90 }));
  server.route('GET', '/api/admin/keys/people', () => PEOPLE);
  if (info) {
    server.route('GET', '/api/admin/keys/recovery', () => info);
    server.route('GET', '/api/admin/keys/recovery/people', ({ url }) => {
      const q = url.searchParams.get('q') ?? '';
      return list(MANAGED.filter((person) => person.user.includes(q)));
    });
  }
  return server;
}

function show(info?: RecoveryInfo | null) {
  const server = serve(info);
  render(
    <>
      <SecurityPage />
      <DialogHost />
      <Toaster />
    </>,
  );
  return server;
}

/** A group of the section, once its file has loaded (until then a placeholder has the key group's title). */
async function group(title: string): Promise<HTMLElement> {
  await screen.findByRole('heading', { name: 'Recover an account' });
  return screen.getByRole('heading', { name: title }).closest('section') as HTMLElement;
}

beforeEach(() => {
  resetAdminState();
  forgetE2EE();
  resetFakeE2EE('on');
  nav.urls = [];
  extra.openRecovery = null;
});

afterEach(() => {
  cleanup();
  stopEngine();
  toasts.value = [];
});

describe('Admin recovery', () => {
  it('is not there while the server answers 404, and the hints stay as they were', async () => {
    show(null);
    expect(await screen.findByText("Everyone's keys are made and kept on their own devices. Admins can't read encrypted things or get them back for anyone.")).toBeTruthy();
    expect(await screen.findByText('4 of 4 turned on')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Admin recovery key' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Recover an account' })).toBeNull();
  });

  it('shows the key, and asks before making a new one', async () => {
    show();
    const key = await group('Admin recovery key');
    expect(within(key).getByText('AbCd EfGh IjKl MnOp QrSt Uv')).toBeTruthy();
    expect(key.textContent).toContain('Made by adam on');
    expect(screen.getByText(/Managed accounts can be recovered with the admin recovery kit; other accounts can't be recovered by anyone/)).toBeTruthy();
    expect(within(key).getByText('OldOldOldOldOldOldOldO')).toBeTruthy();
    const renew = within(key).getByRole<HTMLButtonElement>('button', { name: 'Make a new key' });
    await waitFor(() => expect(renew.disabled).toBe(false));
    fireEvent.click(renew);
    let dialog = await screen.findByRole('dialog', { name: 'Make a new recovery key?' });
    expect(dialog.textContent).toContain('the old kit stops working');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(nav.urls).toEqual([]);
    fireEvent.click(renew);
    dialog = await screen.findByRole('dialog', { name: 'Make a new recovery key?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Make a new key' }));
    await waitFor(() => expect(nav.urls).toEqual(['/keys/admin-key?new=1']));
  });

  it("opens the kit guide when there's no key, once this admin's own encryption is on here", async () => {
    resetFakeE2EE('pending');
    show(INFO({}, false));
    const key = await group('Admin recovery key');
    expect(key.textContent).toContain("There's no recovery key yet.");
    expect(await within(key).findByText(/your own end-to-end encryption must be on/)).toBeTruthy();
    expect(within(key).getByRole<HTMLButtonElement>('button', { name: 'Create recovery key' }).disabled).toBe(true);
    cleanup();
    stopEngine();
    forgetE2EE();
    resetFakeE2EE('on');
    show(INFO({}, false));
    const create = within(await group('Admin recovery key')).getByRole<HTMLButtonElement>('button', { name: 'Create recovery key' });
    await waitFor(() => expect(create.disabled).toBe(false));
    fireEvent.click(create);
    expect(nav.urls).toEqual(['/keys/admin-key']);
    expect((await group('Recover an account')).textContent).toContain('Create the recovery key first.');
  });

  it('adds domains as chips, and refuses what is not a domain', async () => {
    show(INFO({ domains: [] }));
    const rules = await group('Managed accounts');
    const field = within(rules).getByLabelText<HTMLInputElement>('Add a domain');
    fireEvent.input(field, { target: { value: 'nodot' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(await within(rules).findByText('Type a domain like example.com.')).toBeTruthy();
    fireEvent.input(field, { target: { value: '@Sales.Example.COM' } });
    fireEvent.click(within(rules).getAllByRole('button', { name: 'Add' })[0] as HTMLElement);
    expect(await within(rules).findByText('sales.example.com')).toBeTruthy();
    expect(field.value).toBe('');
    fireEvent.input(field, { target: { value: 'sales.example.com' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(await within(rules).findByText('sales.example.com is already on the list.')).toBeTruthy();
    fireEvent.click(within(rules).getByRole('button', { name: 'Remove sales.example.com' }));
    await waitFor(() => expect(within(rules).queryByText('sales.example.com')).toBeNull());
    expect([cleanDomain('a.b'), cleanDomain('-bad.example'), cleanDomain('ex ample.com'), cleanDomain('x.example.')]).toEqual(['a.b', null, null, 'x.example']);
  });

  it('selects all shown accounts, and clears them', async () => {
    show(INFO({ people: [] }));
    const rules = await group('Managed accounts');
    const checks = () => within(rules).getAllByRole<HTMLInputElement>('checkbox');
    await waitFor(() => expect(checks()).toHaveLength(4));
    expect(within(rules).getByText('0 selected')).toBeTruthy();
    fireEvent.input(within(rules).getByRole('searchbox', { name: 'Filter accounts' }), { target: { value: 'b' } });
    await waitFor(() => expect(checks().map((box) => box.closest('.kit-check')?.textContent)).toEqual(['ben', 'bob']));
    fireEvent.click(within(rules).getByRole('button', { name: 'Select all shown' }));
    expect(await within(rules).findByText('2 selected')).toBeTruthy();
    fireEvent.input(within(rules).getByRole('searchbox', { name: 'Filter accounts' }), { target: { value: '' } });
    await waitFor(() => expect(checks().filter((box) => box.checked).map((box) => box.closest('.kit-check')?.textContent)).toEqual(['ben', 'bob']));
    fireEvent.click(within(rules).getByRole('button', { name: 'Clear' }));
    expect(await within(rules).findByText('0 selected')).toBeTruthy();
    expect(checks().some((box) => box.checked)).toBe(false);
  });

  it('previews who matches, and marks a pattern the server refuses', async () => {
    const server = show(INFO({ patterns: ['.*@corp\\.example'] }));
    const preview = vi.fn(({ body }: { body: unknown }) => {
      const rules = body as ManagedRules;
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- the fake server answers with an error this way
      if (rules.patterns.includes('([')) throw new Response(JSON.stringify({ error: 'bad_pattern', index: 1 }), { status: 422, headers: { 'Content-Type': 'application/json' } });
      return { total: 2, people: MANAGED.slice(0, 2) };
    });
    server.route('POST', '/api/admin/keys/recovery/preview', preview);
    const rules = await group('Managed accounts');
    fireEvent.click(within(rules).getByRole('button', { name: 'Preview' }));
    expect(await within(rules).findByText('2 accounts match.')).toBeTruthy();
    const table = within(within(rules).getByRole('region', { name: 'Preview' })).getByRole('table');
    expect(within(table).getAllByRole('row').slice(1).map((row) => row.textContent)).toEqual([expect.stringContaining('Protected'), expect.stringContaining('Waiting for their device')]);
    expect((preview.mock.calls[0] as unknown as [{ body: unknown }])[0].body).toEqual({ domains: ['corp.example'], people: ['ana', 'ben'], patterns: ['.*@corp\\.example'] });

    fireEvent.input(within(rules).getByLabelText('Add a pattern'), { target: { value: '([' } });
    fireEvent.keyDown(within(rules).getByLabelText('Add a pattern'), { key: 'Enter' });
    // A change makes the preview old news.
    await waitFor(() => expect(within(rules).queryByRole('region', { name: 'Preview' })).toBeNull());
    fireEvent.click(within(rules).getByRole('button', { name: 'Preview' }));
    expect(await within(rules).findByText("Pattern 2 isn't a valid regular expression.")).toBeTruthy();
    const bad = within(rules).getByText('([').closest('li') as HTMLElement;
    expect(bad.classList.contains('is-bad')).toBe(true);
    expect(bad.textContent).toContain("This pattern isn't a valid regular expression.");
    expect(within(rules).getByText('.*@corp\\.example').closest('li')?.classList.contains('is-bad')).toBe(false);
  });

  it('asks before saving rules that stop managing someone, and saves additions straight away', async () => {
    const server = show();
    const put = vi.fn(({ body }: { body: unknown }) => ({ ...INFO(body as ManagedRules), counts: { managed: 2, off: 1, protected: 1, waiting: 0 } }));
    server.route('PUT', '/api/admin/keys/recovery/rules', put);
    server.route('POST', '/api/admin/keys/recovery/preview', ({ body }) => {
      const rules = body as ManagedRules;
      return list(MANAGED.filter((person) => person.user === 'cy' || rules.people.includes(person.user)));
    });
    const rules = await group('Managed accounts');
    const box = (name: string) => within(rules).getByRole<HTMLInputElement>('checkbox', { name });
    const saveButton = () => within(rules).getByRole('button', { name: 'Save' });
    await waitFor(() => expect(box('ben').checked).toBe(true));

    // Adding someone can't stop managing anyone: no question.
    fireEvent.click(box('bob'));
    fireEvent.click(within(rules).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(put).toHaveBeenCalledOnce());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await within(rules).findByText('Saved. 2 accounts are managed.')).toBeTruthy();

    // Taking ben out stops managing him: asked first, and Cancel saves nothing.
    fireEvent.click(box('ben'));
    fireEvent.click(within(rules).getByRole('button', { name: 'Save' }));
    let dialog = await screen.findByRole('dialog', { name: 'Stop managing 1 account?' });
    expect(dialog.textContent).toContain('ben will no longer be managed');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // The button is busy until the cancelled save has finished.
    await waitFor(() => expect(saveButton().getAttribute('data-phase')).not.toBe('busy'));
    expect(put).toHaveBeenCalledOnce();
    fireEvent.click(saveButton());
    dialog = await screen.findByRole('dialog', { name: 'Stop managing 1 account?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save and stop managing' }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    expect((put.mock.calls[1] as unknown as [{ body: unknown }])[0].body).toEqual({ domains: ['corp.example'], people: ['ana', 'bob'], patterns: [] });
  });

  it('lists the managed accounts with their lock and the counts, and filters them on the server', async () => {
    show();
    const status = await group('Who is managed');
    expect(status.textContent).toContain('3 managed · 1 protected · 1 waiting · 1 with encryption off');
    const table = await within(status).findByRole('table');
    expect(within(table).getAllByRole('row').slice(1).map((row) => row.textContent)).toEqual([
      expect.stringContaining('Protected'),
      expect.stringContaining('Waiting for their device'),
      expect.stringContaining('Encryption off'),
    ]);
    fireEvent.input(within(status).getByRole('searchbox', { name: 'Filter managed accounts' }), { target: { value: 'cy' } });
    await waitFor(() => expect(within(within(status).getByRole('table')).getAllByRole('row')).toHaveLength(2));
  });

  it('checks the pure parts', () => {
    expect(dropsRules({ domains: ['a.b'], people: ['Ana'], patterns: [] }, { domains: ['a.b', 'c.d'], people: ['ana'], patterns: ['x'] })).toBe(false);
    expect(dropsRules({ domains: ['a.b'], people: [], patterns: [] }, { domains: [], people: [], patterns: [] })).toBe(true);
    expect(badPatternIndex(new Error('bad_pattern'), ['ok', '(', 'fine'])).toBe(1);
    expect(badPatternIndex(new Error('bad_pattern'), ['ok'])).toBeNull();
  });
});

describe('recovering an account', () => {
  const DEVICE: PendingDevice = { id: 'dev-new', user: 'ana', name: 'Chrome on Windows', platform: 'web', created: Date.now() - 60_000, fingerprint: 'f', record: {} as never };

  const recovery = (pending: readonly PendingDevice[], find: (input: { qr?: string; words?: string[] }) => PendingDevice | null = (input) => (input.words?.join(' ') === SIX ? (pending[0] ?? null) : null)) => ({
    user: 'ana',
    pending,
    find: vi.fn(find),
    approve: vi.fn(() => Promise.resolve()),
    close: vi.fn(),
  });

  async function toKit() {
    const recover = await group('Recover an account');
    fireEvent.click(await within(recover).findByRole('radio', { name: /ana/ }));
    // Only protected accounts are offered.
    expect(within(recover).queryByRole('radio', { name: /ben/ })).toBeNull();
    fireEvent.click(within(recover).getByRole('button', { name: 'Next' }));
    fireEvent.input(await within(recover).findByLabelText("The admin recovery kit's 24 words"), { target: { value: ZERO_KIT } });
    expect(await within(recover).findByText('All 24 words look right.')).toBeTruthy();
    return recover;
  }

  it('says when the kit is wrong, then that no device is waiting, then approves the one that is', async () => {
    const empty = recovery([]);
    const waiting = recovery([DEVICE]);
    const open = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('e2ee: kit_wrong'), { name: 'E2EEError', code: 'kit_wrong' }))
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce(waiting);
    extra.openRecovery = open;
    show();
    const recover = await toKit();
    const openButton = within(recover).getByRole<HTMLButtonElement>('button', { name: "Open ana's account" });
    await waitFor(() => expect(openButton.disabled).toBe(false));
    fireEvent.click(openButton);
    expect(await within(recover).findByText("Those words don't open this account. Check them against the admin recovery kit.")).toBeTruthy();
    expect(open).toHaveBeenCalledWith('ana', ZERO_KIT);

    fireEvent.click(openButton);
    expect(await within(recover).findByText('No new device is waiting for ana.')).toBeTruthy();
    expect(recover.textContent).toContain('Ask them to sign in on the new device and open Aird first.');
    fireEvent.click(within(recover).getByRole('button', { name: 'Check again' }));
    expect(await within(recover).findByText('Devices waiting for ana')).toBeTruthy();
    expect(empty.close).toHaveBeenCalledOnce();
    expect(open).toHaveBeenLastCalledWith('ana', ZERO_KIT);

    fireEvent.click(within(recover).getByRole('tab', { name: 'Type six words' }));
    fireEvent.input(within(recover).getByLabelText('The six words'), { target: { value: 'zoo zone youth wrist wrap wrap' } });
    const findButton = within(recover).getByRole<HTMLButtonElement>('button', { name: 'Find the device' });
    await waitFor(() => expect(findButton.disabled).toBe(false));
    fireEvent.click(findButton);
    expect(await within(recover).findByText(/No device is waiting with that code/)).toBeTruthy();
    fireEvent.input(within(recover).getByLabelText('The six words'), { target: { value: SIX } });
    await waitFor(() => expect(findButton.disabled).toBe(false));
    fireEvent.click(findButton);
    expect(await within(recover).findByText("Is this ana's new device?")).toBeTruthy();
    expect(recover.textContent).toContain('Chrome on Windows');
    fireEvent.click(within(recover).getByRole('button', { name: 'Approve' }));
    expect(await within(recover).findByText('Approved Chrome on Windows for ana')).toBeTruthy();
    expect(waiting.approve).toHaveBeenCalledWith(DEVICE);
    expect(waiting.close).toHaveBeenCalledOnce();
    fireEvent.click(within(recover).getByRole('button', { name: 'Recover another account' }));
    expect(await within(recover).findByRole('radio', { name: /ana/ })).toBeTruthy();
  });

  it('says when the account has no lock for the current key', async () => {
    extra.openRecovery = () => Promise.reject(Object.assign(new Error('e2ee: no_lock'), { name: 'E2EEError', code: 'no_lock' }));
    show();
    const recover = await toKit();
    const openButton = within(recover).getByRole<HTMLButtonElement>('button', { name: "Open ana's account" });
    await waitFor(() => expect(openButton.disabled).toBe(false));
    fireEvent.click(openButton);
    expect(await within(recover).findByText(/ana has no lock for the current key yet/)).toBeTruthy();
  });

  it("refuses a device whose code doesn't match, and wipes the keys on leaving", async () => {
    const mismatch = recovery([DEVICE], () => {
      throw Object.assign(new Error('e2ee: fingerprint_mismatch'), { name: 'E2EEError', code: 'fingerprint_mismatch' });
    });
    extra.openRecovery = () => Promise.resolve(mismatch);
    show();
    const recover = await toKit();
    const openButton = within(recover).getByRole<HTMLButtonElement>('button', { name: "Open ana's account" });
    await waitFor(() => expect(openButton.disabled).toBe(false));
    fireEvent.click(openButton);
    fireEvent.click(await within(recover).findByRole('tab', { name: 'Type six words' }));
    fireEvent.input(within(recover).getByLabelText('The six words'), { target: { value: SIX } });
    const findButton = within(recover).getByRole<HTMLButtonElement>('button', { name: 'Find the device' });
    await waitFor(() => expect(findButton.disabled).toBe(false));
    fireEvent.click(findButton);
    expect(await within(recover).findByText("That device's code doesn't match. Don't approve it, and ask for a new code on it.")).toBeTruthy();
    expect(mismatch.approve).not.toHaveBeenCalled();
    // Leaving the page wipes the opened keys (Preact runs effect cleanups after paint).
    cleanup();
    await waitFor(() => expect(mismatch.close).toHaveBeenCalledOnce());
  });

  it("needs this admin's own encryption on here", async () => {
    resetFakeE2EE('locked');
    show();
    const recover = await group('Recover an account');
    expect(await within(recover).findByText(/your own end-to-end encryption must be on/)).toBeTruthy();
    // It says what this group needs it for: recovering, not making the key.
    expect(within(recover).getByText(/^To recover an account,/)).toBeTruthy();
    expect(within(recover).queryByText(/create or change the key/)).toBeNull();
    expect(within(recover).queryByRole('radio')).toBeNull();
  });
});
