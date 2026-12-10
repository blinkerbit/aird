// The sidebar's menus: a folder's (new subfolder, mark read with or without
// subfolders, favourite, what its number counts, its icon, notices, move,
// rename, share, rules, import and export, subscribe, hide, empty, delete), a
// tag's, a saved search's, a mailbox's, a favourite's, and the sidebar's own
// options. Each change says what it did, and most can be undone.
import { confirmDialog, promptDialog } from '@kit/dialog';
import type { MenuEntry } from '@kit/menu';
import { toast } from '@kit/toast';
import type { MessageKey } from '@contracts/ui';
import { getSetting, navigate, setSetting, t } from '@shell';
import type { MailAccount } from '../data/accounts';
import {
  createFolder,
  DEFAULT_MAX_DEPTH,
  deleteFolder,
  emptyFolder,
  folderDepth,
  moveProblem,
  placeFolder,
  renameFolder,
  setFolderSubscribed,
} from '../data/folders';
import { descendants, mailboxIcon, mailboxName, PROTECTED_ROLES, type MailboxSet } from '../data/mailboxes';
import type { Mailbox } from '../data/types';
import { plural } from '../i18n';
import { FolderPicker, TOP_LEVEL } from '../pickers/FolderPicker';
import { ask } from '../pickers/host';
import type { JmapFilter } from '../query/jmap';
import { deleteSaved, ruleUrl, updateSaved } from '../query/saved';
import type { MailTagDef, SavedSearch } from '../settings/defs';
import { place, routeUrl, type MailRoute } from '../state/route';
import { COUNTERS, favourites, folderKey, isFavourite, moved, moveFavourite, saveSidebar, sidebarPrefs, toggled, toggleFavourite, type Counter, type Favourite, type SidebarPrefs } from './prefs';
import { emptyIntoTrash, markAllRead, retag, touchedCount, untagEverywhere } from './tagwork';

export interface MenuContext {
  readonly route: MailRoute;
  readonly accounts: readonly MailAccount[];
  readonly prefs: SidebarPrefs;
  readonly go: (href: string) => void;
}

const COUNTER_LABELS: Readonly<Record<Counter, MessageKey>> = {
  unread: 'mail.folder.counter.unread',
  total: 'mail.folder.counter.total',
  none: 'mail.folder.counter.none',
};

/** Icons a folder can wear, with their names for the menu. */
export const FOLDER_ICONS: Readonly<Record<string, MessageKey>> = {
  folder: 'mail.folder.symbol.folder',
  star: 'mail.folder.symbol.star',
  flag: 'mail.folder.symbol.flag',
  tag: 'mail.folder.symbol.tag',
  users: 'mail.folder.symbol.users',
  user: 'mail.folder.symbol.user',
  home: 'mail.folder.symbol.home',
  building: 'mail.folder.symbol.building',
  'book-open': 'mail.folder.symbol.book',
  calendar: 'mail.folder.symbol.calendar',
  'file-text': 'mail.folder.symbol.file',
  image: 'mail.folder.symbol.image',
  globe: 'mail.folder.symbol.globe',
  lock: 'mail.folder.symbol.lock',
};

/** What a folder's number counts unless the person chose: everything for Drafts and Scheduled, nothing for Sent, Trash and Archive, else unread. */
export function defaultCounter(mailbox: Mailbox): Counter {
  if (mailbox.role === 'drafts' || mailbox.role === 'scheduled') return 'total';
  if (mailbox.role === 'sent' || mailbox.role === 'trash' || mailbox.role === 'archive') return 'none';
  return 'unread';
}

export function counterOf(prefs: SidebarPrefs, account: string, mailbox: Mailbox): Counter {
  return prefs.counters[folderKey(account, mailbox.id)] ?? defaultCounter(mailbox);
}

/** The number a folder shows (0 for none). */
export function folderCount(mailbox: Mailbox, counter: Counter, conversations: boolean): number {
  if (counter === 'none') return 0;
  if (counter === 'total') return (conversations && mailbox.role !== 'drafts' ? mailbox.totalThreads : mailbox.totalEmails) ?? 0;
  return (conversations ? mailbox.unreadThreads : mailbox.unreadEmails) ?? 0;
}

function withoutKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
}

/** Folders the server won't send notices for (mail.notifications.mutedMailboxes, read by the server). */
export function mutedMailboxes(): readonly string[] {
  const value = getSetting<{ mutedMailboxes?: unknown } | null>('mail.notifications');
  return Array.isArray(value?.mutedMailboxes) ? value.mutedMailboxes.filter((id): id is string => typeof id === 'string') : [];
}

function setMuted(id: string, on: boolean): Promise<void> {
  const value = getSetting<Record<string, unknown> | null>('mail.notifications') ?? {};
  return setSetting('mail.notifications', { ...value, mutedMailboxes: toggled(mutedMailboxes(), id, on) });
}

async function markRead(account: string, filter: JmapFilter, name: string): Promise<void> {
  const label = t('mail.folder.markedRead', { name });
  const { count, undo } = await markAllRead(account, filter, label);
  if (!count) {
    toast({ message: t('mail.folder.nothingUnread', { name }), tone: 'info' });
    return;
  }
  toast({ message: plural('mail.folder.markedReadCount', count, { name }), tone: 'success', undo });
}

const anyOf = (ids: readonly string[]): JmapFilter => (ids.length === 1 ? { inMailbox: ids[0] } : { operator: 'OR', conditions: ids.map((id) => ({ inMailbox: id })) });

async function newFolderIn(account: string, parent: Mailbox | null): Promise<void> {
  const title = parent ? t('mail.folder.newSub') : t('mail.folder.new');
  const value = await promptDialog({ title, label: t('mail.folder.name'), confirmLabel: t('mail.folder.create'), validate: (text) => (text.trim() ? null : t('mail.folder.nameNeeded')) });
  const name = value?.trim();
  if (!name) return;
  try {
    await createFolder(account, name, parent?.id ?? null, t('mail.folder.created', { name })).done;
    toast({ message: t('mail.folder.created', { name }), tone: 'success' });
  } catch {
    toast({ message: t('mail.folder.createFailed', { name }), tone: 'error' });
  }
}

/** Ask for a name and make a top-level folder. */
export const newFolder = (account: string): Promise<void> => newFolderIn(account, null);

/** Siblings a folder can be put among (role folders keep their own order). */
function movableSiblings(list: readonly Mailbox[], mailbox: Mailbox): Mailbox[] {
  return list
    .filter((box) => (box.parentId ?? null) === (mailbox.parentId ?? null) && !box.role)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.name ?? '').localeCompare(b.name ?? ''));
}

/** Put a folder at an index among the children of a parent (null: top level), saying what happened. */
export function putFolder(account: MailAccount, set: MailboxSet, mailbox: Mailbox, parentId: string | null, index: number): void {
  const problem = moveProblem(mailbox, parentId, set.list, account.maxMailboxDepth);
  if (problem) {
    toast({ message: problem === 'itself' ? t('mail.folder.moveIntoItself') : t('mail.folder.tooDeep', { count: account.maxMailboxDepth ?? DEFAULT_MAX_DEPTH }), tone: 'warning' });
    return;
  }
  const name = mailboxName(mailbox);
  const parent = parentId ? set.byId.get(parentId) : undefined;
  const label = parentId === (mailbox.parentId ?? null) ? t('mail.folder.reordered', { name }) : t('mail.folder.movedInto', { name, parent: parent ? mailboxName(parent) : t('mail.folder.topLevel') });
  const done = placeFolder(account.id, mailbox, parentId, index, set.list, label);
  if (!done.handles.length) return;
  toast({ message: label, tone: 'success', undo: done.undo });
}

async function moveFolderTo(account: MailAccount, set: MailboxSet, mailbox: Mailbox): Promise<void> {
  const name = mailboxName(mailbox);
  const inside = new Set(descendants(mailbox.id, set.list));
  const picked = await ask<string>((done) => (
    <FolderPicker title={t('mail.folder.moveTitle', { name })} set={set} exclude={inside} topLevel={t('mail.folder.topLevel')} confirmLabel={t('mail.folder.moveTo')} onDone={done} />
  ));
  if (picked === null) return;
  const parentId = picked === TOP_LEVEL ? null : picked;
  if (parentId === (mailbox.parentId ?? null)) return;
  putFolder(account, set, mailbox, parentId, Number.MAX_SAFE_INTEGER);
}

async function renameAsk(account: MailAccount, mailbox: Mailbox): Promise<void> {
  const value = await promptDialog({ title: t('mail.folder.rename'), label: t('mail.folder.name'), value: mailbox.name ?? '', confirmLabel: t('mail.folder.rename'), validate: (text) => (text.trim() ? null : t('mail.folder.nameNeeded')) });
  if (!value?.trim() || value.trim() === mailbox.name) return;
  const label = t('mail.folder.renamed', { name: value.trim() });
  const done = renameFolder(account.id, mailbox.id, value.trim(), label);
  toast({ message: label, tone: 'success', undo: done.undo });
}

async function emptyAsk(account: MailAccount, set: MailboxSet, mailbox: Mailbox): Promise<void> {
  const name = mailboxName(mailbox);
  const trash = set.byRole.get('trash');
  const forGood = mailbox.role === 'trash' || mailbox.role === 'junk' || !trash;
  const ok = await confirmDialog({
    title: t('mail.folder.empty', { name }),
    body: forGood ? t('mail.folder.emptyConfirm', { count: mailbox.totalEmails ?? 0, name }) : t('mail.folder.emptyToTrash', { count: mailbox.totalEmails ?? 0, name }),
    confirmLabel: t('mail.folder.emptyNow'),
    danger: forGood,
  });
  if (!ok) return;
  const label = t('mail.folder.emptied', { name });
  if (forGood) {
    const done = await emptyFolder(account.id, mailbox.id, label);
    toast({ message: label, tone: 'success', undo: done.undo, timeoutMs: 8000 });
    return;
  }
  const { undo } = await emptyIntoTrash(account.id, mailbox.id, trash.id, label);
  toast({ message: label, tone: 'success', undo });
}

async function deleteAsk(ctx: MenuContext, account: MailAccount, set: MailboxSet, mailbox: Mailbox): Promise<void> {
  const name = mailboxName(mailbox);
  const ok = await confirmDialog({ title: t('mail.folder.delete'), body: t('mail.folder.deleteConfirm', { name, count: mailbox.totalEmails ?? 0 }), confirmLabel: t('mail.folder.delete'), danger: true });
  if (!ok) return;
  const label = t('mail.folder.deleted', { name });
  const done = await deleteFolder(account.id, mailbox, set.list, set.byRole.get('trash'), label);
  if (ctx.route.box && descendants(mailbox.id, set.list).includes(ctx.route.box)) navigate(routeUrl(place(ctx.route, { account: account.id })));
  toast({ message: label, tone: 'success', undo: done.undo });
}

function toggleSubscribed(account: MailAccount, mailbox: Mailbox): void {
  const on = mailbox.isSubscribed === false;
  const name = mailboxName(mailbox);
  const label = on ? t('mail.folder.subscribed', { name }) : t('mail.folder.unsubscribed', { name });
  const done = setFolderSubscribed(account.id, mailbox.id, on, label);
  toast({ message: label, tone: 'success', undo: done.undo });
}

function copyLink(url: string): Promise<void> {
  return navigator.clipboard.writeText(new URL(url, location.href).href).then(() => {
    toast({ message: t('mail.folder.linkCopied'), tone: 'success' });
  });
}

/** The sharing dialog, loaded when first asked for. */
async function shareFolder(account: string, folder: Mailbox): Promise<void> {
  const { ShareDialog } = await import('./ShareDialog');
  await ask<null>((done) => <ShareDialog account={account} folder={folder} onClose={() => done(null)} />);
}

/** Where a folder's Import and Export open (the import and export page picks the folder). */
export const ioUrl = (account: string, id: string, what: 'import' | 'export'): string => `/mail/settings/io?${new URLSearchParams({ account, folder: id, do: what }).toString()}`;

/** The rules page, starting a rule that files mail into this folder. */
export const folderRulesUrl = (account: string, id: string): string => `/mail/settings/rules?${new URLSearchParams({ moveTo: [account, id].join(':') }).toString()}`;

function arrangeEntries(account: MailAccount, set: MailboxSet, mailbox: Mailbox, writable: boolean): MenuEntry[] {
  const siblings = movableSiblings(set.list, mailbox);
  const at = siblings.findIndex((box) => box.id === mailbox.id);
  const parent = mailbox.parentId ?? null;
  const canMove = writable && mailbox.myRights?.mayRename !== false;
  return [
    { id: 'move', label: t('mail.folder.moveTo'), icon: 'folder-input', disabled: !canMove, run: () => moveFolderTo(account, set, mailbox) },
    { id: 'up', label: t('mail.folder.moveUp'), icon: 'arrow-up', disabled: !canMove || at <= 0, run: () => putFolder(account, set, mailbox, parent, at - 1) },
    { id: 'down', label: t('mail.folder.moveDown'), icon: 'arrow-down', disabled: !canMove || at < 0 || at >= siblings.length - 1, run: () => putFolder(account, set, mailbox, parent, at + 1) },
    { id: 'rename', label: t('mail.folder.rename'), icon: 'pencil', disabled: !writable || mailbox.myRights?.mayRename === false, run: () => renameAsk(account, mailbox) },
  ];
}

function lookEntries(ctx: MenuContext, account: MailAccount, mailbox: Mailbox): MenuEntry[] {
  const key = folderKey(account.id, mailbox.id);
  const counter = counterOf(ctx.prefs, account.id, mailbox);
  const icon = ctx.prefs.icons[key];
  const fav: Favourite = { kind: 'folder', account: account.id, id: mailbox.id };
  const muted = mutedMailboxes().includes(mailbox.id);
  return [
    { id: 'fav', label: isFavourite(fav) ? t('mail.folder.unfavourite') : t('mail.folder.favourite'), icon: 'star', run: () => toggleFavourite(fav) },
    {
      id: 'counter',
      label: t('mail.folder.countShows'),
      icon: 'hash',
      items: COUNTERS.map((value) => ({ id: `counter-${value}`, label: t(COUNTER_LABELS[value]), checked: counter === value, run: () => saveSidebar({ counters: { ...ctx.prefs.counters, [key]: value } }) })),
    },
    {
      id: 'icon',
      label: t('mail.folder.icon'),
      icon: 'palette',
      items: [
        { id: 'icon-default', label: t('mail.folder.iconDefault'), icon: mailboxIcon(mailbox), checked: !icon, run: () => saveSidebar({ icons: withoutKey(ctx.prefs.icons, key) }) },
        { kind: 'separator' },
        ...Object.entries(FOLDER_ICONS).map(([name, label]): MenuEntry => ({ id: `icon-${name}`, label: t(label), icon: name, checked: icon === name, run: () => saveSidebar({ icons: { ...ctx.prefs.icons, [key]: name } }) })),
      ],
    },
    { id: 'mute', label: t('mail.folder.mute'), icon: 'bell-off', checked: muted, run: () => setMuted(mailbox.id, !muted) },
  ];
}

export function folderMenu(ctx: MenuContext, account: MailAccount, set: MailboxSet, mailbox: Mailbox): MenuEntry[] {
  const name = mailboxName(mailbox);
  const writable = !account.isReadOnly;
  const fixed = !!mailbox.role && PROTECTED_ROLES.has(mailbox.role);
  const tree = descendants(mailbox.id, set.list);
  const deepEnough = folderDepth(mailbox.id, set.byId) >= (account.maxMailboxDepth ?? DEFAULT_MAX_DEPTH);
  const subscribed = mailbox.isSubscribed !== false;
  const entries: MenuEntry[] = [
    {
      id: 'new',
      label: t('mail.folder.newSub'),
      icon: 'folder-plus',
      disabled: !writable || mailbox.myRights?.mayCreateChild === false || deepEnough,
      ...(deepEnough ? { hint: t('mail.folder.tooDeep', { count: account.maxMailboxDepth ?? DEFAULT_MAX_DEPTH }) } : {}),
      run: () => newFolderIn(account.id, mailbox),
    },
    { id: 'read', label: t('mail.folder.markRead'), icon: 'mail-open', disabled: !mailbox.unreadEmails, run: () => markRead(account.id, { inMailbox: mailbox.id }, name) },
    ...(tree.length > 1 ? [{ id: 'read-all', label: t('mail.folder.markReadAll'), icon: 'mail-check', run: () => markRead(account.id, anyOf(tree), name) }] : []),
    { kind: 'separator' },
    ...lookEntries(ctx, account, mailbox),
    { kind: 'separator' },
    ...(fixed ? [] : arrangeEntries(account, set, mailbox, writable)),
    ...(account.isPersonal ? [{ id: 'share', label: t('mail.folder.share'), icon: 'share', run: () => shareFolder(account.id, mailbox) }] : []),
    { id: 'rules', label: t('mail.folder.rules'), icon: 'filter', disabled: !writable, run: () => ctx.go(folderRulesUrl(account.id, mailbox.id)) },
    { id: 'import', label: t('mail.folder.import'), icon: 'upload', disabled: !writable, run: () => ctx.go(ioUrl(account.id, mailbox.id, 'import')) },
    { id: 'export', label: t('mail.folder.export'), icon: 'download', run: () => ctx.go(ioUrl(account.id, mailbox.id, 'export')) },
    { id: 'link', label: t('mail.folder.copyLink'), icon: 'link', run: () => copyLink(routeUrl({ account: account.id, box: mailbox.id })) },
    { kind: 'separator' },
    {
      id: 'subscribe',
      label: subscribed ? t('mail.folder.unsubscribe') : t('mail.folder.subscribe'),
      hint: t('mail.folder.subscribeHint'),
      icon: subscribed ? 'bell-off' : 'bell',
      disabled: mailbox.role === 'inbox',
      run: () => toggleSubscribed(account, mailbox),
    },
  ];
  if (!fixed) entries.push({ id: 'hide', label: t('mail.folder.hide'), icon: 'eye-off', run: () => saveSidebar({ hidden: toggled(ctx.prefs.hidden, folderKey(account.id, mailbox.id), true) }) });
  entries.push({ id: 'empty', label: t('mail.folder.empty', { name }), icon: 'trash-2', danger: true, disabled: !writable || !mailbox.totalEmails, run: () => emptyAsk(account, set, mailbox) });
  if (!fixed) {
    entries.push({ id: 'delete', label: t('mail.folder.delete'), icon: 'trash', danger: true, disabled: !writable || mailbox.myRights?.mayDelete === false, run: () => deleteAsk(ctx, account, set, mailbox) });
  }
  return entries;
}

// -- Tags -----------------------------------------------------------------------

const SHOW_LABELS: Readonly<Record<NonNullable<MailTagDef['show']>, MessageKey>> = {
  show: 'mail.tags.show.show',
  unread: 'mail.tags.show.unread',
  hide: 'mail.tags.show.hide',
};

function tagDefs(): readonly MailTagDef[] {
  return getSetting<readonly MailTagDef[]>('mail.tags') ?? [];
}

function updateTag(keyword: string, patch: Partial<MailTagDef>): Promise<void> {
  return setSetting(
    'mail.tags',
    tagDefs().map((tag) => (tag.keyword === keyword ? { ...tag, ...patch } : tag)),
  );
}

async function renameTag(def: MailTagDef): Promise<void> {
  const taken = (text: string) => tagDefs().some((tag) => tag.keyword !== def.keyword && tag.name.toLowerCase() === text.trim().toLowerCase());
  const name = await promptDialog({
    title: t('mail.tags.renameTitle'),
    label: t('mail.tags.name'),
    body: t('mail.tags.renameHint'),
    value: def.name,
    confirmLabel: t('mail.tags.rename'),
    validate: (text) => {
      if (!text.trim()) return t('mail.tags.nameNeeded');
      return taken(text) ? t('mail.tags.nameTaken') : null;
    },
  });
  if (!name?.trim() || name.trim() === def.name) return;
  await updateTag(def.keyword, { name: name.trim() });
  toast({ message: t('mail.tags.renamed', { name: name.trim() }), tone: 'success', undo: () => updateTag(def.keyword, { name: def.name }) });
}

/** Delete a tag and take it off all mail; Undo brings both back. */
export async function deleteTag(def: MailTagDef, accounts: readonly Pick<MailAccount, 'id'>[]): Promise<void> {
  const ok = await confirmDialog({ title: t('mail.tags.deleteTitle', { name: def.name }), body: t('mail.tags.deleteBody'), confirmLabel: t('mail.tags.delete'), danger: true });
  if (!ok) return;
  const before = tagDefs();
  const at = before.findIndex((tag) => tag.keyword === def.keyword);
  await setSetting(
    'mail.tags',
    before.filter((tag) => tag.keyword !== def.keyword),
  );
  try {
    const touched = await untagEverywhere(accounts, def.keyword, t('mail.tags.untagging', { name: def.name }));
    const count = touchedCount(touched);
    toast({
      message: count ? plural('mail.tags.deletedFrom', count, { name: def.name }) : t('mail.tags.deleted', { name: def.name }),
      tone: 'success',
      undo: async () => {
        const now = tagDefs();
        if (!now.some((tag) => tag.keyword === def.keyword)) await setSetting('mail.tags', [...now.slice(0, Math.max(0, at)), def, ...now.slice(Math.max(0, at))]);
        retag(touched, def.keyword, t('mail.tags.retagging', { name: def.name }));
      },
    });
  } catch {
    toast({ message: t('mail.tags.untagFailed', { name: def.name }), tone: 'error' });
  }
}

export function tagMenu(ctx: MenuContext, def: MailTagDef, account: string | null): MenuEntry[] {
  const fav: Favourite = { kind: 'tag', id: def.keyword };
  const show = def.show ?? 'show';
  return [
    { id: 'read', label: t('mail.tags.markRead'), icon: 'mail-open', disabled: !account, run: () => account && markRead(account, { hasKeyword: def.keyword }, def.name) },
    { id: 'fav', label: isFavourite(fav) ? t('mail.folder.unfavourite') : t('mail.folder.favourite'), icon: 'star', run: () => toggleFavourite(fav) },
    {
      id: 'show',
      label: t('mail.tags.showInSidebar'),
      icon: 'eye',
      items: (['show', 'unread', 'hide'] as const).map((value) => ({ id: `show-${value}`, label: t(SHOW_LABELS[value]), checked: show === value, run: () => updateTag(def.keyword, { show: value }) })),
    },
    { kind: 'separator' },
    { id: 'rename', label: t('mail.tags.rename'), icon: 'pencil', run: () => renameTag(def) },
    { id: 'edit', label: t('mail.sidebar.manageTags'), icon: 'settings-2', run: () => ctx.go('/mail/settings/tags') },
    { kind: 'separator' },
    { id: 'delete', label: t('mail.tags.delete'), icon: 'trash', danger: true, run: () => deleteTag(def, ctx.accounts) },
  ];
}

// -- Saved searches -------------------------------------------------------------

async function editSaved(saved: SavedSearch): Promise<void> {
  const query = await promptDialog({ title: t('mail.saved.editTitle', { name: saved.name }), label: t('mail.saved.query'), body: t('mail.saved.queryHint'), value: saved.query, confirmLabel: t('mail.saved.save'), validate: (text) => (text.trim() ? null : t('mail.saved.queryNeeded')) });
  if (!query?.trim() || query.trim() === saved.query) return;
  await updateSaved(saved.id, { query: query.trim() });
  toast({ message: t('mail.saved.changed', { name: saved.name }), tone: 'success', undo: () => updateSaved(saved.id, { query: saved.query }) });
}

async function renameSaved(saved: SavedSearch): Promise<void> {
  const name = await promptDialog({ title: t('mail.saved.renameTitle'), label: t('mail.search.saveName'), value: saved.name, confirmLabel: t('mail.saved.rename'), validate: (text) => (text.trim() ? null : t('mail.search.saveNameNeeded')) });
  if (!name?.trim() || name.trim() === saved.name) return;
  await updateSaved(saved.id, { name: name.trim() });
  toast({ message: t('mail.saved.renamed', { name: name.trim() }), tone: 'success', undo: () => updateSaved(saved.id, { name: saved.name }) });
}

export function savedMenu(ctx: MenuContext, saved: SavedSearch, account: string | null, filter: JmapFilter | null): MenuEntry[] {
  const fav: Favourite = { kind: 'search', id: saved.id };
  const everywhere = saved.scope === 'everything';
  return [
    { id: 'read', label: t('mail.saved.markRead'), icon: 'mail-open', disabled: !account || !filter, run: () => account && filter && markRead(account, filter, saved.name) },
    { id: 'fav', label: isFavourite(fav) ? t('mail.folder.unfavourite') : t('mail.folder.favourite'), icon: 'star', run: () => toggleFavourite(fav) },
    { id: 'scope', label: t('mail.saved.everywhere'), hint: t('mail.search.scope.everythingHint'), icon: 'search', checked: everywhere, run: () => updateSaved(saved.id, { scope: everywhere ? null : 'everything' }) },
    { id: 'tab', label: t('mail.saved.asTab'), icon: 'inbox', checked: saved.tab === true, run: () => updateSaved(saved.id, { tab: !saved.tab }) },
    { kind: 'separator' },
    { id: 'rename', label: t('mail.saved.rename'), icon: 'pencil', run: () => renameSaved(saved) },
    { id: 'edit', label: t('mail.saved.edit'), icon: 'sliders-horizontal', run: () => editSaved(saved) },
    { id: 'rule', label: t('mail.search.makeRule'), icon: 'filter', run: () => ctx.go(ruleUrl(saved.query)) },
    { kind: 'separator' },
    {
      id: 'delete',
      label: t('mail.saved.delete'),
      icon: 'trash',
      danger: true,
      run: async () => {
        const restore = await deleteSaved(saved.id);
        if (ctx.route.view === `saved:${saved.id}`) navigate(routeUrl(place(ctx.route, { view: null })));
        toast({ message: t('mail.saved.deleted', { name: saved.name }), tone: 'success', undo: restore });
      },
    },
  ];
}

// -- Mailboxes, favourites and the sidebar itself -------------------------------

export function accountMenu(ctx: MenuContext, account: MailAccount, order: readonly string[]): MenuEntry[] {
  const at = order.indexOf(account.id);
  return [
    { id: 'new', label: t('mail.folder.new'), icon: 'folder-plus', disabled: account.isReadOnly, run: () => newFolder(account.id) },
    { kind: 'separator' },
    { id: 'up', label: t('mail.sidebar.mailboxUp'), icon: 'arrow-up', disabled: at <= 0, run: () => saveSidebar({ order: moved(order, account.id, -1) }) },
    { id: 'down', label: t('mail.sidebar.mailboxDown'), icon: 'arrow-down', disabled: at < 0 || at >= order.length - 1, run: () => saveSidebar({ order: moved(order, account.id, 1) }) },
    ...(account.isPrimary
      ? []
      : [
          {
            id: 'hide',
            label: t('mail.sidebar.hideMailbox'),
            icon: 'eye-off',
            run: async () => {
              await saveSidebar({ hiddenAccounts: toggled(ctx.prefs.hiddenAccounts, account.id, true) });
              toast({ message: t('mail.sidebar.mailboxHidden', { name: account.name }), tone: 'success', undo: () => saveSidebar({ hiddenAccounts: toggled(sidebarPrefs().hiddenAccounts, account.id, false) }) });
            },
          },
        ]),
  ];
}

export function favouriteMenu(fav: Favourite): MenuEntry[] {
  const list = favourites();
  const at = list.findIndex((item) => item.kind === fav.kind && item.id === fav.id && (item.account ?? '') === (fav.account ?? ''));
  return [
    { id: 'up', label: t('mail.sidebar.favouriteUp'), icon: 'arrow-up', disabled: at <= 0, run: () => moveFavourite(fav, -1) },
    { id: 'down', label: t('mail.sidebar.favouriteDown'), icon: 'arrow-down', disabled: at < 0 || at >= list.length - 1, run: () => moveFavourite(fav, 1) },
    { kind: 'separator' },
    { id: 'remove', label: t('mail.folder.unfavourite'), icon: 'star-off', run: () => toggleFavourite(fav) },
  ];
}

export function optionsMenu(ctx: MenuContext, several: boolean): MenuEntry[] {
  const combined = getSetting<readonly string[]>('mail.combined') ?? [];
  const entries: MenuEntry[] = [
    { id: 'compact', label: t('mail.sidebar.compact'), checked: ctx.prefs.compact, run: () => saveSidebar({ compact: !ctx.prefs.compact }) },
    { id: 'unsubscribed', label: t('mail.sidebar.showUnsubscribed'), checked: ctx.prefs.showUnsubscribed, run: () => saveSidebar({ showUnsubscribed: !ctx.prefs.showUnsubscribed }) },
  ];
  if (several) entries.push({ id: 'combined', label: t('mail.sidebar.combinedInbox'), checked: combined.includes('inboxes'), run: () => setSetting('mail.combined', toggled(combined, 'inboxes', !combined.includes('inboxes'))) });
  if (ctx.prefs.hidden.length) entries.push({ id: 'hidden', label: t('mail.sidebar.showHidden', { count: ctx.prefs.hidden.length }), icon: 'eye', run: () => saveSidebar({ hidden: [] }) });
  if (ctx.prefs.hiddenAccounts.length) entries.push({ id: 'hidden-accounts', label: plural('mail.sidebar.showHiddenMailboxes', ctx.prefs.hiddenAccounts.length), icon: 'eye', run: () => saveSidebar({ hiddenAccounts: [] }) });
  entries.push({ kind: 'separator' }, { id: 'tags', label: t('mail.sidebar.manageTags'), icon: 'settings-2', run: () => ctx.go('/mail/settings/tags') });
  return entries;
}
