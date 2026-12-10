// The sidebar's parts: its saved settings, tags as a tree with marks that
// differ by more than colour, labels other apps left on mail, a folder's
// menu, and what sharing a folder sends.
import { render } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import type { MenuEntry } from '@kit/menu';
import type { MailAccount } from '../data/accounts';
import { buildTree, type MailboxSet } from '../data/mailboxes';
import type { Mailbox } from '../data/types';
import type { MailTagDef } from '../settings/defs';
import type { MailRoute } from '../state/route';
import { counterOf, defaultCounter, folderCount, folderMenu, folderRulesUrl, ioUrl, type MenuContext } from './menus';
import { isHidden, moved, orderAccounts, readSidebarPrefs, toggled } from './prefs';
import { shareChanges } from './ShareDialog';
import { hexTone, keywordsUnder, leafName, nearestTone, tagColor, tagLetter, TagMark, tagTree } from './tags';
import { keywordPath, looseKeywords, nameForKeyword } from './tagwork';

const tag = (keyword: string, name: string, color = 'blue', show: MailTagDef['show'] = 'show'): MailTagDef => ({ keyword, name, color, show });

const ACCOUNT: MailAccount = {
  id: 'a1',
  name: 'Ana',
  isPersonal: true,
  isReadOnly: false,
  isPrimary: true,
  canSubmit: true,
  maxMailboxDepth: null,
  maxSizeAttachmentsPerEmail: null,
  maxDelayedSend: 0,
};

function setOf(list: Mailbox[]): MailboxSet {
  return {
    account: 'a1',
    list,
    byId: new Map(list.map((box) => [box.id, box])),
    byRole: new Map(list.filter((box) => box.role).map((box) => [box.role ?? '', box])),
    tree: buildTree(list),
    status: 'ready',
    stale: false,
    refresh: () => undefined,
  };
}

const BOXES: Mailbox[] = [
  { id: 'inbox', name: 'Inbox', role: 'inbox', totalEmails: 4, unreadEmails: 2 },
  { id: 'drafts', name: 'Drafts', role: 'drafts', totalEmails: 3, unreadEmails: 0, totalThreads: 2 },
  { id: 'sent', name: 'Sent', role: 'sent', totalEmails: 9, unreadEmails: 0 },
  { id: 'trash', name: 'Trash', role: 'trash', totalEmails: 1, unreadEmails: 0 },
  { id: 'work', name: 'Work', parentId: null, sortOrder: 10, totalEmails: 5, unreadEmails: 1, unreadThreads: 1 },
  { id: 'clients', name: 'Clients', parentId: 'work', sortOrder: 10, totalEmails: 2, unreadEmails: 2 },
];

const route: MailRoute = { account: null, box: null, view: null, q: '', scope: 'mail', email: null, emailAccount: null, reader: null, compose: null };
const ctx = (account: MailAccount = ACCOUNT): MenuContext => ({ route, accounts: [account], prefs: readSidebarPrefs({}), go: vi.fn() });
const ids = (entries: readonly MenuEntry[]): string[] => entries.flatMap((entry) => (entry.kind === 'separator' || entry.kind === 'heading' ? [] : [entry.id]));
const item = (entries: readonly MenuEntry[], id: string) => entries.find((entry) => entry.kind !== 'separator' && entry.kind !== 'heading' && entry.id === id);

describe('sidebar settings', () => {
  it('reads what was saved and leaves out what does not fit', () => {
    const prefs = readSidebarPrefs({
      hidden: ['a1/work', 3],
      order: 'a1',
      compact: true,
      counters: { 'a1/work': 'total', 'a1/clients': 'lots' },
      icons: { 'a1/work': 'star', 'a1/clients': '' },
      showUnsubscribed: 1,
    });
    expect(prefs).toEqual({
      hidden: ['a1/work'],
      order: [],
      compact: true,
      collapsed: [],
      hiddenAccounts: [],
      counters: { 'a1/work': 'total' },
      icons: { 'a1/work': 'star' },
      showUnsubscribed: false,
    });
    expect(readSidebarPrefs(null).compact).toBe(false);
  });

  it('puts mailboxes in the order chosen, else their own mailbox first', () => {
    const accounts = [{ id: 'group' }, { id: 'me', isPrimary: true }, { id: 'shared' }];
    expect(orderAccounts(accounts, []).map((account) => account.id)).toEqual(['me', 'group', 'shared']);
    expect(orderAccounts(accounts, ['shared']).map((account) => account.id)).toEqual(['shared', 'me', 'group']);
  });

  it('moves one up or down, not past either end', () => {
    expect(moved(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c']);
    expect(moved(['a', 'b', 'c'], 'b', 1)).toEqual(['a', 'c', 'b']);
    expect(moved(['a', 'b', 'c'], 'a', -1)).toEqual(['a', 'b', 'c']);
    expect(toggled(['a'], 'b', true)).toEqual(['a', 'b']);
    expect(toggled(['a', 'b'], 'a', false)).toEqual(['b']);
  });

  it('hides a folder in one mailbox only, and still knows folders hidden before mailboxes were told apart', () => {
    const prefs = readSidebarPrefs({ hidden: ['a1/work', 'old'] });
    expect(isHidden(prefs, 'a1', 'work')).toBe(true);
    expect(isHidden(prefs, 'a2', 'work')).toBe(false);
    expect(isHidden(prefs, 'a2', 'old')).toBe(true);
  });
});

describe('tags in the sidebar', () => {
  it('nests tags by the slash in their names, with a heading for a parent no tag is named after', () => {
    const tree = tagTree([tag('p', 'Work/Projects'), tag('h', 'Home'), tag('c', 'Work / Clients')]);
    expect(tree.map((node) => [node.name, node.def?.keyword ?? null])).toEqual([
      ['Work', null],
      ['Home', 'h'],
    ]);
    expect(tree[0]?.children.map((node) => [node.path, node.def?.keyword])).toEqual([
      ['Work/Projects', 'p'],
      ['Work/Clients', 'c'],
    ]);
    expect(tree[0] ? keywordsUnder(tree[0]) : []).toEqual(['p', 'c']);
  });

  it('makes a tag named like a parent that parent, and keeps two tags of one name apart', () => {
    const tree = tagTree([tag('p', 'Work/Projects'), tag('w', 'Work'), tag('w2', 'work')]);
    expect(tree).toHaveLength(2);
    expect(tree[0]?.def?.keyword).toBe('w');
    expect(tree[0]?.children[0]?.def?.keyword).toBe('p');
    expect(tree[1]?.def?.keyword).toBe('w2');
  });

  it('marks each tag with its own colour and first letter', () => {
    expect(leafName('Work/Projects')).toBe('Projects');
    expect(tagLetter('work/émail')).toBe('É');
    const { container } = render(
      <>
        <TagMark tag={tag('w', 'Work', 'teal')} />
        <TagMark tag={tag('u', 'Urgent', '#ff0000')} />
      </>,
    );
    const [palette, custom] = [...container.querySelectorAll<HTMLElement>('.mail-tag-mark')];
    expect(palette?.textContent).toBe('W');
    expect(palette?.className).toContain('kit-tone-teal');
    expect(palette?.getAttribute('aria-hidden')).toBe('true');
    expect(custom?.textContent).toBe('U');
    expect(custom?.className).toContain('kit-tone-red');
    expect(custom?.getAttribute('style')).toContain('--tone: #ff0000');
  });

  it('shows any colour as the nearest palette colour where only the palette fits', () => {
    expect(nearestTone('#ff0000')).toBe('red');
    expect(nearestTone('#00ff00')).toBe('green');
    expect(nearestTone('#0000ff')).toBe('indigo');
    expect(nearestTone('#808080')).toBe('neutral');
    expect(tagColor({ keyword: 'x', color: 'teal' })).toBe('teal');
    expect(tagColor({ keyword: 'x', color: '#f59e0b' })).toBe('amber');
    expect(hexTone('blue')).toBeNull();
  });
});

describe('labels other apps put on mail', () => {
  it('finds keywords no tag is made for, most used first, leaving out states and Aird’s own notes', () => {
    const found = looseKeywords(
      [
        { keywords: { $seen: true, client: true, '$aird.from.inbox': true, work: true } },
        { keywords: { client: true, $label1: true, $junk: true, off: false } },
        { keywords: null },
      ],
      ['WORK'],
    );
    expect(found).toEqual([
      { keyword: 'client', count: 2 },
      { keyword: '$label1', count: 1 },
    ]);
  });

  it('names a tag made from a keyword, and escapes it in a change', () => {
    expect(nameForKeyword('$label1')).toBe('label1');
    expect(nameForKeyword('client_x')).toBe('client x');
    expect(keywordPath('a/b~c')).toBe('keywords/a~1b~0c');
  });
});

describe('a folder’s menu', () => {
  it('offers everything for a folder of your own', () => {
    const set = setOf(BOXES);
    const work = set.byId.get('work');
    if (!work) throw new Error('no folder');
    expect(ids(folderMenu(ctx(), ACCOUNT, set, work))).toEqual([
      'new',
      'read',
      'read-all',
      'fav',
      'counter',
      'icon',
      'mute',
      'move',
      'up',
      'down',
      'rename',
      'share',
      'rules',
      'import',
      'export',
      'link',
      'subscribe',
      'hide',
      'empty',
      'delete',
    ]);
  });

  it('keeps role folders in place: no moving, renaming, hiding or deleting them', () => {
    const set = setOf(BOXES);
    const inbox = set.byId.get('inbox');
    if (!inbox) throw new Error('no inbox');
    const entries = folderMenu(ctx(), ACCOUNT, set, inbox);
    for (const id of ['move', 'up', 'down', 'rename', 'hide', 'delete', 'read-all']) expect(ids(entries)).not.toContain(id);
    expect(item(entries, 'subscribe')).toMatchObject({ disabled: true });
    expect(item(entries, 'empty')).toMatchObject({ disabled: false });
  });

  it('offers no new subfolder where folders can nest no deeper, and nothing to change in a read-only mailbox', () => {
    const set = setOf(BOXES);
    const clients = set.byId.get('clients');
    if (!clients) throw new Error('no folder');
    expect(item(folderMenu(ctx(), { ...ACCOUNT, maxMailboxDepth: 2 }, set, clients), 'new')).toMatchObject({ disabled: true });
    expect(item(folderMenu(ctx(), ACCOUNT, set, clients), 'new')).toMatchObject({ disabled: false });
    const shared = { ...ACCOUNT, id: 'a2', isPersonal: false, isReadOnly: true, isPrimary: false };
    const entries = folderMenu(ctx(shared), shared, set, clients);
    expect(ids(entries)).not.toContain('share');
    for (const id of ['new', 'rename', 'move', 'delete', 'empty', 'import']) expect(item(entries, id)).toMatchObject({ disabled: true });
  });

  it('counts what each folder is set to count', () => {
    const [inbox, drafts, sent, , work] = BOXES;
    if (!inbox || !drafts || !sent || !work) throw new Error('no folders');
    expect([defaultCounter(inbox), defaultCounter(drafts), defaultCounter(sent), defaultCounter(work)]).toEqual(['unread', 'total', 'none', 'unread']);
    expect(folderCount(inbox, 'unread', false)).toBe(2);
    expect(folderCount(drafts, 'total', true)).toBe(3);
    expect(folderCount(work, 'total', false)).toBe(5);
    expect(folderCount(sent, 'none', false)).toBe(0);
    expect(counterOf(readSidebarPrefs({ counters: { 'a1/work': 'total' } }), 'a1', work)).toBe('total');
  });

  it('opens rules, import and export with the folder chosen', () => {
    expect(ioUrl('a1', 'work', 'export')).toBe('/mail/settings/io?account=a1&folder=work&do=export');
    expect(folderRulesUrl('a1', 'work')).toBe('/mail/settings/rules?moveTo=a1%3Awork');
  });
});

describe('sharing a folder', () => {
  it('sends only the rights that changed, and null for people taken off', () => {
    const before = { ben: { mayReadItems: true, maySetSeen: true }, cleo: { mayReadItems: true } };
    const after = { ben: { mayReadItems: true, maySetSeen: true }, dan: { mayReadItems: true, mayAddItems: true } };
    expect(shareChanges(before, after)).toEqual({ cleo: null, dan: { mayReadItems: true, mayAddItems: true } });
    expect(shareChanges(before, { ...before, ben: { mayReadItems: true } })).toEqual({ ben: { mayReadItems: true } });
  });
});
