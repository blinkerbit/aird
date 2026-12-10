// The sidebar against an in-memory JMAP server: tags show as each is set to
// (always, only with unread mail, never), nested, with unread counts; saved
// searches count their unread mail; compact mode and folder counters are kept
// in the sidebar's settings; own, shared and group mailboxes sit in one
// sidebar in the person's order, and shared ones can be hidden.
import { fireEvent, render, screen, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests may use the fake server; the rule's tests-only exception doesn't reach sections yet (asked of foundation)
import { FakeJmap, startTestEngine } from '@engine/testing';
import { getSetting, setSetting, t } from '@shell';
import type { MailAccount } from '../data/accounts';
import { buildTree, type MailboxSet } from '../data/mailboxes';
import type { Mailbox } from '../data/types';
import type { MailTagDef, SavedSearch } from '../settings/defs';
import type { MailRoute } from '../state/route';
import { readSidebarPrefs } from './prefs';
import { Sidebar } from './Sidebar';

const navigate = vi.hoisted(() => vi.fn<(url: string, options?: { readonly replace?: boolean }) => void>());
vi.mock('@shell', async (load) => ({ ...(await load<Record<string, unknown>>()), navigate }));

const route: MailRoute = { account: null, box: null, view: null, q: '', scope: 'mail', email: null, emailAccount: null, reader: null, compose: null };

const account = (id: string, name: string, isPrimary: boolean): MailAccount => ({
  id,
  name,
  isPersonal: isPrimary,
  isReadOnly: false,
  isPrimary,
  canSubmit: isPrimary,
  maxMailboxDepth: null,
  maxSizeAttachmentsPerEmail: null,
  maxDelayedSend: 0,
});

function setOf(id: string, list: Mailbox[]): MailboxSet {
  return {
    account: id,
    list,
    byId: new Map(list.map((box) => [box.id, box])),
    byRole: new Map(list.filter((box) => box.role).map((box) => [box.role ?? '', box])),
    tree: buildTree(list),
    status: 'ready',
    stale: false,
    refresh: () => undefined,
  };
}

const FOLDERS: Mailbox[] = [
  { id: 'inbox', name: 'Inbox', role: 'inbox', totalEmails: 3, unreadEmails: 2, totalThreads: 3, unreadThreads: 2, isSubscribed: true },
  { id: 'junk', name: 'Junk', role: 'junk', totalEmails: 0, unreadEmails: 0, isSubscribed: true },
  { id: 'trash', name: 'Trash', role: 'trash', totalEmails: 0, unreadEmails: 0, isSubscribed: true },
  { id: 'work', name: 'Work', sortOrder: 10, totalEmails: 5, unreadEmails: 1, totalThreads: 5, unreadThreads: 1, isSubscribed: true },
  { id: 'old', name: 'Old stuff', sortOrder: 20, totalEmails: 0, unreadEmails: 0, isSubscribed: false },
];

const TAGS: MailTagDef[] = [
  { keyword: 'work', name: 'Work', color: 'blue', show: 'show' },
  { keyword: 'clients', name: 'Work/Clients', color: '#ff0000', show: 'show' },
  { keyword: 'later', name: 'Later', color: 'green', show: 'hide' },
  { keyword: 'news', name: 'News', color: 'teal', show: 'unread' },
  { keyword: 'bills', name: 'Bills', color: 'amber', show: 'unread' },
];

const SAVED: SavedSearch[] = [{ id: 's1', name: 'Starred mail', query: 'is:starred' }];

function server(): FakeJmap {
  const fake = new FakeJmap();
  const email = (id: string, keywords: Record<string, boolean>) => ({
    id,
    threadId: `t-${id}`,
    mailboxIds: { inbox: true },
    keywords,
    subject: id,
    from: [{ name: 'Ben', email: 'ben@example.com' }],
    receivedAt: '2026-12-01T10:00:00Z',
    size: 100,
    hasAttachment: false,
  });
  fake.put('Email', [email('e1', { news: true }), email('e2', { work: true, $seen: true }), email('e3', { $flagged: true })]);
  fake.put('Thread', ['e1', 'e2', 'e3'].map((id) => ({ id: `t-${id}`, emailIds: [id] })));
  fake.put(
    'Mailbox',
    FOLDERS.map((box) => ({ parentId: null, sortOrder: 0, myRights: RIGHTS, ...box })),
  );
  return fake;
}

const RIGHTS = { mayReadItems: true, mayAddItems: true, mayRemoveItems: true, maySetSeen: true, maySetKeywords: true, mayCreateChild: true, mayRename: true, mayDelete: true, maySubmit: true };
const MAIL_DRAG = 'application/x-aird-entities+json';
const FOLDER_DRAG = 'application/x-aird-mail-folder';

let fake: FakeJmap;

beforeEach(async () => {
  fake = server();
  startTestEngine({ server: fake });
  await setSetting('mail.tags', TAGS);
  await setSetting('mail.saved_searches', SAVED);
  await setSetting('mail.sidebar', {});
  await setSetting('mail.favourites', []);
  await setSetting('mail.combined', ['inboxes', 'sent']);
});

afterEach(() => {
  stopEngine();
  navigate.mockReset();
});

function show(accounts: readonly MailAccount[] = [account(fake.accountId, 'Ana', true)], extra: [string, MailboxSet][] = []) {
  const sets = new Map<string, MailboxSet>([[fake.accountId, setOf(fake.accountId, FOLDERS)], ...extra]);
  return render(<Sidebar route={route} accounts={accounts} sets={sets} onCompose={() => undefined} />);
}

const link = (name: RegExp) => screen.getByRole('link', { name });

describe('mail sidebar', () => {
  it('shows tags as each is set to, nested, with unread counts', async () => {
    show();
    const tags = screen.getByRole('region', { name: t('mail.sidebar.tags') });
    expect(within(tags).getByRole('link', { name: /^Work/ })).toBeTruthy();
    // Nested under Work, by the last part of its name.
    expect(within(tags).getByRole('link', { name: /^Clients/ })).toBeTruthy();
    expect(within(tags).queryByRole('link', { name: /^Later/ })).toBeNull();
    // Shown only with unread mail: News has some, Bills none.
    const news = await within(tags).findByRole('link', { name: /^News/ }, { timeout: 5000 });
    expect(within(news).getByText('1')).toBeTruthy();
    expect(within(tags).queryByRole('link', { name: /^Bills/ })).toBeNull();
  });

  it('counts the unread mail a saved search finds, and opens it', async () => {
    show();
    const saved = screen.getByRole('region', { name: t('mail.sidebar.saved') });
    const starred = within(saved).getByRole('link', { name: /^Starred mail/ });
    expect(await within(starred).findByText('1', {}, { timeout: 5000 })).toBeTruthy();
    fireEvent.click(starred);
    expect(new URL(navigate.mock.calls.at(-1)?.[0] ?? '/', 'https://mail.test').searchParams.get('view')).toBe('saved:s1');
  });

  it('keeps compact mode and what a folder counts in the sidebar settings', async () => {
    const { container } = show();
    fireEvent.click(screen.getByRole('button', { name: t('mail.sidebar.options') }));
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: t('mail.sidebar.compact') }));
    expect(readSidebarPrefs(getSetting('mail.sidebar')).compact).toBe(true);
    expect(container.querySelector('.mail-sidebar-compact')).toBeTruthy();

    const work = screen.getByRole('treeitem', { name: /^Work/ });
    expect(within(work).getByText('1')).toBeTruthy();
    await setSetting('mail.sidebar', { counters: { [`${fake.accountId}/work`]: 'total' } });
    expect(await within(screen.getByRole('treeitem', { name: /^Work/ })).findByText('5')).toBeTruthy();
  });

  it('shows unsubscribed folders only when asked', async () => {
    show();
    expect(screen.queryByRole('treeitem', { name: /Old stuff/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: t('mail.sidebar.options') }));
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: t('mail.sidebar.showUnsubscribed') }));
    expect(await screen.findByRole('treeitem', { name: new RegExp(t('mail.sidebar.unsubscribedName', { name: 'Old stuff' }).replace(/[()]/g, '\\$&')) })).toBeTruthy();
  });

  it('puts own, shared and group mailboxes in one sidebar, in the chosen order, shared ones hideable', async () => {
    const team = setOf('team', [{ id: 't-inbox', name: 'Inbox', role: 'inbox', totalEmails: 0, unreadEmails: 0, isSubscribed: true }]);
    show([account(fake.accountId, 'Ana', true), account('team', 'Team', false)], [['team', team]]);
    const heads = () => screen.getAllByRole('button', { expanded: true }).map((button) => button.textContent);
    expect(heads()).toEqual(expect.arrayContaining(['Ana', 'Team']));
    expect(link(new RegExp(t('mail.view.inboxes')))).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: t('mail.sidebar.mailboxMenu', { name: 'Team' }) }));
    fireEvent.click(await screen.findByRole('menuitem', { name: t('mail.sidebar.mailboxUp') }));
    expect(readSidebarPrefs(getSetting('mail.sidebar')).order).toEqual(['team', fake.accountId]);

    fireEvent.click(screen.getByRole('button', { name: t('mail.sidebar.mailboxMenu', { name: 'Team' }) }));
    fireEvent.click(await screen.findByRole('menuitem', { name: t('mail.sidebar.hideMailbox') }));
    await vi.waitFor(() => expect(screen.queryByRole('region', { name: 'Team' })).toBeNull());
    expect(readSidebarPrefs(getSetting('mail.sidebar')).hiddenAccounts).toEqual(['team']);
  });

  it('tags the mail dropped on a tag', async () => {
    show();
    const tags = screen.getByRole('region', { name: t('mail.sidebar.tags') });
    const row = within(tags).getByRole('link', { name: /^Clients/ }).closest('.mail-nav-row');
    if (!row) throw new Error('no tag row');
    const dataTransfer = { types: [MAIL_DRAG], getData: (type: string) => (type === MAIL_DRAG ? JSON.stringify({ refs: [{ kind: 'mail.email', id: 'e2', accountId: fake.accountId }] }) : '') };
    fireEvent.dragOver(row, { dataTransfer });
    expect(row.classList.contains('mail-nav-drop')).toBe(true);
    fireEvent.drop(row, { dataTransfer });
    await vi.waitFor(() => expect(fake.get('Email', 'e2')?.keywords).toMatchObject({ clients: true, work: true }), { timeout: 5000 });
  });

  it('drags a folder into another', async () => {
    const { container } = show();
    const work = container.querySelector<HTMLElement>('[data-node="work"]');
    const inbox = container.querySelector<HTMLElement>('[data-node="inbox"]');
    if (!work || !inbox) throw new Error('no folder rows');
    expect(work.draggable).toBe(true);
    expect(inbox.draggable).toBe(false);
    fireEvent.dragStart(work, { dataTransfer: { types: [FOLDER_DRAG], setData: () => undefined } });
    fireEvent.dragOver(inbox, { dataTransfer: { types: [FOLDER_DRAG] } });
    expect(inbox.getAttribute('data-drop-target')).toBe('inside');
    fireEvent.drop(inbox, { dataTransfer: { types: [FOLDER_DRAG] } });
    await vi.waitFor(() => expect(fake.get('Mailbox', 'work')?.parentId).toBe('inbox'), { timeout: 5000 });
  });

  it('pins favourite folders, tags and saved searches at the top', async () => {
    await setSetting('mail.favourites', [
      { kind: 'folder', account: fake.accountId, id: 'work' },
      { kind: 'tag', id: 'later' },
      { kind: 'search', id: 's1' },
    ]);
    show();
    const favourites = screen.getByRole('region', { name: t('mail.sidebar.favourites') });
    expect(within(favourites).getAllByRole('link').map((item) => item.querySelector('.mail-nav-label')?.textContent)).toEqual(['Work', 'Later', 'Starred mail']);
  });
});
