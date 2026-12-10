// Share's signed-in screens against a fake server (the old /share endpoints
// and /api/share), and the rules behind them.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionContext } from '@contracts/actions';
import type * as Engine from '@engine';
import type { EngineStatus, Http } from '@engine';
import { DialogHost } from '@kit/dialog';
import { toasts, Toaster } from '@kit/toast';
import { readRaw, writeRaw } from '@lib/storage';
import { FakePeer, FakeSignal } from '../../public/share/p2p/fakes';
import { P2PSession } from '../../public/share/p2p/session';
import actions, { selectedPaths } from './actions';
import { addToShare } from './AddToShare';
import manifest from './manifest';
import { covers, matches, shareMenu } from './MineList';
import type { Share } from './model';
import { accessFields, accessOf, parsePatterns, settingsProblem, shareName, toShare } from './model';
import { release, sessionFor, stopKept } from './P2PScreen';
import { accountSearch, personHit } from './people';
import { itemMenu } from './ReceivedPane';
import { changesOf } from './ShareDetail';
import { expiryOf, formOf, newForm } from './ShareForm';
import ShareScreen, { PREFILL_KEY, shareUrl, takePrefill } from './ShareScreen';
import { received, resetStore } from './store';
import { FakeServer } from './test-server';

const engine = vi.hoisted(() => ({
  http: null as Http | null,
  status: { ready: true, online: true, auth: 'ok', leader: true, storage: 'memory', live: true, pending: 0 } as EngineStatus,
}));
// useEngineStatus reads the engine inside the engine package, so it is faked too.
vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof Engine>()), getEngine: () => engine, useEngineStatus: () => engine.status }));

let server: FakeServer;

const ROW = {
  id: 's1',
  created: '2026-12-01T10:00:00',
  created_by: 'ana',
  paths: ['Work/report.pdf', 'Work/plan.txt'],
  allowed_users: [],
  modify_users: [],
  has_token: true,
  secret_token: 'CODE1234',
  share_type: 'static',
  allow_list: [],
  avoid_list: [],
  expiry_date: '2099-01-01T00:00:00',
  download_count: 3,
  is_owner: true,
  can_manage: true,
  can_edit_paths: true,
};

function shareOf(more: Record<string, unknown> = {}): Share {
  const share = toShare({ ...ROW, ...more });
  if (!share) throw new Error('bad row');
  return share;
}

const ctx = (selection: ActionContext['selection']): ActionContext => ({ selection, section: 'files', route: '/files/' });

beforeEach(() => {
  server = new FakeServer();
  engine.http = server.http;
  resetStore();
  toasts.value = [];
  server.route('GET', '/share/list', () => ({ shares: { s1: ROW }, shared_with_me: [] }));
  server.route('GET', '/api/share/details_by_id', (request) => ({ share: { ...ROW, id: request.query.get('id') } }));
  server.route('GET', '/api/share/received', () => ({ items: [], truncated: false, mail: 'off' }));
});

afterEach(() => {
  stopKept();
  writeRaw(PREFILL_KEY, null, 'session');
  vi.unstubAllGlobals();
});

describe('the section', () => {
  it('has /share and /p2p, and Share… and Add to a share… for files', async () => {
    expect(manifest.routes.map((route) => route.path)).toEqual(['/share', '/p2p']);
    const list = await manifest.actions?.();
    expect(list?.map((action) => action.id)).toEqual(['share.create', 'share.add']);
    expect(actions.every((action) => action.when?.(ctx([{ kind: 'files.path', id: 'a.txt' }])) !== false)).toBe(true);
    expect(actions.every((action) => action.when?.(ctx([{ kind: 'mail.email', id: 'm1' }])) === false)).toBe(true);
  });

  it('reads the selection Files hands over', () => {
    expect(
      selectedPaths(
        ctx([
          { kind: 'files.path', id: '/Work/report.pdf' },
          { kind: 'files.path', id: 'Photos', url: '/files/Photos/' },
          { kind: 'files.path', id: 'Back\\slash.txt' },
        ]),
      ),
    ).toEqual([
      { path: 'Work/report.pdf', isDir: null },
      { path: 'Photos', isDir: true },
      { path: 'Back/slash.txt', isDir: null },
    ]);
    expect(selectedPaths(ctx([]))).toEqual([]);
  });

  it("takes the old Files page's paths once, and not when stale", () => {
    writeRaw(PREFILL_KEY, JSON.stringify({ paths: ['a.txt', 3, 'b'], created_at: Date.now() }), 'session');
    expect(takePrefill()).toEqual(['a.txt', 'b']);
    expect(readRaw(PREFILL_KEY, 'session')).toBeNull();
    writeRaw(PREFILL_KEY, JSON.stringify({ paths: ['a.txt'], created_at: Date.now() - 11 * 60_000 }), 'session');
    expect(takePrefill()).toEqual([]);
    writeRaw(PREFILL_KEY, '{nope', 'session');
    expect(takePrefill()).toEqual([]);
    expect(shareUrl({ view: 'received', id: 's1', path: 'a b' })).toBe('/share?view=received&id=s1&path=a+b');
  });
});

describe('share rules', () => {
  it('reads who can open a share', () => {
    expect(accessOf(shareOf())).toBe('code');
    expect(accessOf(shareOf({ has_token: false, secret_token: '', allowed_users: ['ben'] }))).toBe('people');
    expect(accessOf(shareOf({ has_token: false, secret_token: '' }))).toBe('anyone');
    expect(shareName(shareOf())).toMatchObject({ name: 'Work' });
  });

  it('never saves an empty people list (the old page made that public)', () => {
    const base = { viewers: [], editors: [], kind: 'static' as const, expires: '', allow: [], avoid: [] };
    expect(settingsProblem({ ...base, access: 'people' })).toBe('share.form.needPeople');
    expect(settingsProblem({ ...base, access: 'anyone', editors: ['ben'] })).toBe('share.form.editorsNeedSignIn');
    expect(accessFields({ ...base, access: 'people', viewers: ['ben'] })).toEqual({ allowed_users: ['ben'], modify_users: [], disable_token: true });
    expect(accessFields({ ...base, access: 'code', viewers: ['ben'] })).toMatchObject({ disable_token: false });
  });

  it('sends only what changed', () => {
    const share = shareOf();
    const form = formOf(share);
    expect(changesOf(share, form)).toBeNull();
    const change = changesOf(share, { ...form, access: 'people', viewers: [personHit('ben')] });
    expect(change).toEqual({ allowed_users: ['ben'], disable_token: true });
  });

  it('sends a live folder, and never a type or paths for a tag share', () => {
    const share = shareOf();
    expect(changesOf(share, { ...formOf(share), live: true })).toEqual({ share_type: 'dynamic' });
    const tagged = shareOf({ share_type: 'tag', tag_name: 'invoices', paths: [] });
    expect(changesOf(tagged, formOf(tagged))).toBeNull();
    expect(changesOf(tagged, { ...formOf(tagged), access: 'anyone' })).toEqual({ disable_token: true });
  });

  it('reads expiry choices and file patterns', () => {
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    expect(expiryOf({ ...newForm(), expiry: '7' }, now)).toBe(new Date(now + 7 * 86_400_000).toISOString());
    expect(expiryOf({ ...newForm(), expiry: 'never' }, now)).toBe('');
    expect(expiryOf({ ...newForm(), expiry: 'date' }, now)).toBeNull();
    expect(parsePatterns('*.pdf, *.docx\n\n  notes/*  ')).toEqual(['*.pdf', '*.docx', 'notes/*']);
  });

  it('finds Aird accounts from two letters', async () => {
    server.route('GET', '/api/users/search', (request) => ({ users: [{ username: 'ben', display_name: 'Ben B' }, { username: '' }], q: request.query.get('q') }));
    const signal = new AbortController().signal;
    expect(await accountSearch.search(null, 'b', { limit: 5, signal })).toEqual([]);
    const hits = await accountSearch.search(null, 'be', { limit: 5, signal });
    expect(hits.map((hit) => [hit.ref.id, hit.title, hit.subtitle])).toEqual([['ben', 'Ben B', 'ben']]);
    expect(server.requests.at(-1)?.query.get('q')).toBe('be');
  });

  it('offers the right row menu', () => {
    const ids = (entries: ReturnType<typeof shareMenu>) => entries.map((entry) => ('id' in entry ? entry.id : '-'));
    expect(ids(shareMenu(shareOf(), vi.fn()))).toEqual(['manage', 'copy', 'code', 'open', '-', 'revoke']);
    expect(ids(shareMenu(shareOf({ is_owner: false, can_manage: false, secret_token: '' }), vi.fn()))).toEqual(['manage', 'copy', 'open']);
  });

  it('finds shares by name, person and path', () => {
    const share = shareOf({ allowed_users: ['ben'] });
    expect(matches(share, 'BEN')).toBe(true);
    expect(matches(share, 'plan')).toBe(true);
    expect(matches(share, 'zzz')).toBe(false);
    expect(covers(share, 'Work/report.pdf')).toBe(true);
    expect(covers(share, 'Work')).toBe(true);
    expect(covers(share, 'Other')).toBe(false);
  });
});

describe('the Share screen', () => {
  it('lists your shares and opens one with its link and code', async () => {
    render(
      <>
        <ShareScreen params={{}} query={{ id: 's1' }} />
        <DialogHost />
      </>,
    );
    const list = await screen.findByRole('list', { name: 'Shared by me' });
    expect(within(list).getByText('Link and code')).toBeTruthy();
    const detail = await screen.findByRole('article', { name: /Work/ });
    expect(within(detail).getByDisplayValue('CODE1234')).toBeTruthy();
    expect(within(detail).getByRole<HTMLInputElement>('textbox', { name: 'Link' }).value).toMatch(/\/shared\/s1$/);
    expect(within(detail).getByText('3')).toBeTruthy();
  });

  it('stops sharing after asking', async () => {
    server.route('POST', '/share/revoke', () => ({ ok: true }));
    render(
      <>
        <ShareScreen params={{}} query={{ id: 's1' }} />
        <DialogHost />
        <Toaster />
      </>,
    );
    const detail = await screen.findByRole('article', { name: /Work/ });
    fireEvent.click(within(detail).getByRole('button', { name: 'Stop sharing' }));
    const dialog = await screen.findByRole('dialog', { name: 'Stop sharing?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop sharing' }));
    await waitFor(() => expect(server.writes()).toEqual([{ method: 'POST', path: '/share/revoke', query: 'id=s1', body: undefined }]));
    await waitFor(() => expect(toasts.value.map((toast) => toast.message)).toContain('Link turned off'));
  });

  it('saves a change of who can open it', async () => {
    server.route('POST', '/share/update', () => ({ success: true }));
    render(
      <>
        <ShareScreen params={{}} query={{ id: 's1' }} />
        <DialogHost />
        <Toaster />
      </>,
    );
    const detail = await screen.findByRole('article', { name: /Work/ });
    fireEvent.click(within(detail).getByRole('radio', { name: /Anyone with the link/ }));
    fireEvent.click(within(detail).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(server.writes()).toEqual([{ method: 'POST', path: '/share/update', query: '', body: { share_id: 's1', disable_token: true } }]));
  });

  it('shows what others sent you, by where it came from', async () => {
    server.route('GET', '/api/share/received', () => ({
      items: [
        { key: 'chat:m1:0', source: 'chat', name: 'photo.jpg', sender: 'ben', senderName: 'Ben', size: 10, when: '2026-12-02T10:00:00Z', detail: 'Lunch', href: '/files/@ben/photo.jpg', tagIds: [], messageId: 'm1' },
        { key: 'share:s9:abc', source: 'share', name: 'Plans', sender: 'cleo', size: 0, when: '2026-12-01T10:00:00Z', detail: '', href: '/shared/s9', tagIds: [], kind: 'folder', shareId: 's9', canEdit: true },
      ],
      truncated: false,
      mail: 'off',
    }));
    render(
      <>
        <ShareScreen params={{}} query={{ view: 'received' }} />
        <DialogHost />
        <Toaster />
      </>,
    );
    expect(await screen.findByText('photo.jpg')).toBeTruthy();
    expect(screen.getByText('From Ben')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Chat 1' }));
    expect(screen.queryByText('Plans')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'All 2' }));
    expect(screen.getByText('Plans')).toBeTruthy();
    fireEvent.input(screen.getByRole('searchbox', { name: 'Search received files' }), { target: { value: 'cleo' } });
    expect(screen.queryByText('photo.jpg')).toBeNull();
    expect(screen.getByText('Plans')).toBeTruthy();
  });
});

describe('a share someone else owns', () => {
  it('lets an editor change only its files, with Undo', async () => {
    server.route('GET', '/api/share/details_by_id', () => ({ share: { ...ROW, created_by: 'cleo', secret_token: '', is_owner: false, can_manage: false } }));
    const updates: unknown[] = [];
    server.route('POST', '/share/update', (request) => {
      updates.push(request.body);
      return { success: true };
    });
    render(
      <>
        <ShareScreen params={{}} query={{ id: 's1' }} />
        <DialogHost />
        <Toaster />
      </>,
    );
    const detail = await screen.findByRole('article', { name: /Work/ });
    expect(within(detail).getByText('cleo')).toBeTruthy();
    expect(within(detail).queryByRole('button', { name: 'Save' })).toBeNull();
    expect(within(detail).queryByRole('button', { name: 'Stop sharing' })).toBeNull();
    expect(within(detail).queryByDisplayValue('CODE1234')).toBeNull();
    fireEvent.click(within(detail).getByRole('button', { name: 'Remove plan.txt' }));
    await waitFor(() => expect(updates).toEqual([{ share_id: 's1', remove_files: ['Work/plan.txt'] }]));
    const removed = () => toasts.value.find((one) => one.message === 'Removed plan.txt');
    await waitFor(() => expect(removed()?.undo).toBeTypeOf('function'));
    await removed()?.undo?.();
    expect(updates[1]).toEqual({ share_id: 's1', paths: ['Work/report.pdf', 'Work/plan.txt'] });
  });
});

describe('Received menus', () => {
  it('takes a chat file off the list, and puts it back when that fails', async () => {
    const item = { key: 'chat:m1:0', source: 'chat' as const, name: 'photo.jpg', sender: 'ben', size: 10, when: '2026-12-02T10:00:00Z', detail: '', href: '/files/@ben/photo.jpg', tagIds: [] };
    received.value = { items: [item], truncated: false, mail: 'off' };
    const hideOf = (entries: ReturnType<typeof itemMenu>) => entries.find((entry) => 'id' in entry && entry.id === 'hide');
    expect(hideOf(itemMenu({ ...item, source: 'share' }, vi.fn()))).toBeUndefined();
    const entry = hideOf(itemMenu(item, vi.fn()));
    const run = entry && 'run' in entry ? entry.run : undefined;
    if (!run) throw new Error('no Hide entry');
    const hide = { run: () => Promise.resolve(run()) };
    server.route('POST', '/api/share/received/hide', () => ({ key: item.key, hidden: true }));
    await hide.run();
    expect(received.value.items).toEqual([]);
    expect(server.writes().at(-1)).toMatchObject({ path: '/api/share/received/hide', body: { key: 'chat:m1:0' } });

    received.value = { items: [item], truncated: false, mail: 'off' };
    server.route('POST', '/api/share/received/hide', () => {
      throw new Error('offline');
    });
    await hide.run();
    expect(received.value.items.map((one) => one.key)).toEqual(['chat:m1:0']);
  });
});

describe('Add to a share…', () => {
  it('adds the files to the share picked, with Undo', async () => {
    server.route('POST', '/share/update', () => ({ success: true }));
    render(<DialogHost />);
    const done = addToShare(['Work/new.txt', 'Work/plan.txt']);
    const dialog = await screen.findByRole('dialog', { name: 'Add 2 items to a share' });
    fireEvent.click(await within(dialog).findByRole('button', { name: /Work/ }));
    const result = await done;
    expect(result).toMatchObject({ message: 'Added 1 item to Work (2 files)' });
    expect(server.writes()).toEqual([{ method: 'POST', path: '/share/update', query: '', body: { share_id: 's1', paths: ['Work/report.pdf', 'Work/plan.txt', 'Work/new.txt'] } }]);
    await (result as { undo: () => Promise<void> }).undo();
    expect(server.writes()[1]?.body).toEqual({ share_id: 's1', paths: ['Work/report.pdf', 'Work/plan.txt'] });
  });
});

describe('P2P signed in', () => {
  it('says so when P2P is off', async () => {
    const { default: Screen } = await manifest.routes[1]!.load();
    render(<Screen params={{}} query={{}} />);
    expect(await screen.findByText('Sending directly is off')).toBeTruthy();
  });

  it('keeps a session that is in a room, and lets an idle one go', () => {
    const signal = new FakeSignal();
    const make = (room: string | null) => new P2PSession({ room, open: signal.open, makePeer: FakePeer.make });
    const first = sessionFor(null, make);
    expect(first.session).not.toBeNull();
    expect(sessionFor(null, make).session).toBe(first.session);
    release(first.session!);
    expect(first.session!.isClosed).toBe(true);
    const second = sessionFor(null, make);
    expect(second.session).not.toBe(first.session);
    second.session!.roomId.value = 'roomsending1';
    expect(sessionFor('anotherroom1', make)).toEqual({ session: null, busyElsewhere: true });
    release(second.session!);
    expect(second.session!.isClosed).toBe(false);
  });
});
