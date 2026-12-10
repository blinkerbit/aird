// The folder column: write, views across mailboxes, favourites, then each
// mailbox (own, shared, group: in the person's order, shared ones can be
// hidden) with its folders, then tags (nested by "/", shown always, only with
// unread mail, or never) and saved searches, both with unread counts.
// Drop mail on a folder to move it there, on a tag to tag it. Drag a folder to
// reorder or nest it (its menu's Move to, Move up and Move down do the same
// from the keyboard). Every row has a menu: right-click, the context-menu
// key, or its "more" button.
import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { cx } from '@kit/cx';
import { Icon } from '@kit/icons';
import { MenuButton, useContextMenu, type MenuEntry } from '@kit/menu';
import { toast } from '@kit/toast';
import { Tree, type TreeNode } from '@kit/tree';
import type { EntityRef } from '@contracts/wire.generated';
import type { MessageKey } from '@contracts/ui';
import { getSetting, navigate, t } from '@shell';
import type { MailAccount } from '../data/accounts';
import { moveProblem } from '../data/folders';
import { planList, type ListSettings } from '../data/list';
import { mailboxIcon, mailboxName, type MailboxNode, type MailboxSet } from '../data/mailboxes';
import { moveTo, setKeyword } from '../data/mutate';
import type { Mailbox } from '../data/types';
import type { JmapFilter } from '../query/jmap';
import type { MailTagDef, SavedSearch } from '../settings/defs';
import { mailView, remember, scopesFor } from '../state/context';
import { listSettings } from '../state/prefs';
import { place, routeUrl, type MailRoute } from '../state/route';
import { shortCount, useUnread } from './counts';
import { accountMenu, counterOf, favouriteMenu, folderCount, folderMenu, newFolder, optionsMenu, putFolder, savedMenu, tagMenu, type MenuContext } from './menus';
import { favourites, folderKey, isHidden, orderAccounts, saveSidebar, sidebarPrefs, toggled, type Favourite, type SidebarPrefs } from './prefs';
import { flattenTags, TagMark, tagTree, type TagNode } from './tags';

const DRAG_TYPE = 'application/x-aird-entities+json';
const FOLDER_TYPE = 'application/x-aird-mail-folder';

type Where = 'before' | 'inside' | 'after';
type MenuAt = HTMLElement | { x: number; y: number };

function readDrag(event: DragEvent): readonly EntityRef[] | null {
  const raw = event.dataTransfer?.getData(DRAG_TYPE);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { refs?: readonly EntityRef[] };
    return parsed.refs?.filter((ref) => ref.kind === 'mail.email' || ref.kind === 'mail.thread') ?? null;
  } catch {
    return null;
  }
}

const carriesMail = (event: DragEvent): boolean => !!event.dataTransfer?.types.includes(DRAG_TYPE);

async function dropOnFolder(account: string, target: Mailbox, set: MailboxSet, refs: readonly EntityRef[], copy: boolean): Promise<void> {
  const scopes = scopesFor(refs, mailView.peek()).filter((scope) => scope.account === account);
  if (!scopes.length) {
    toast({ message: t('mail.drop.otherAccount'), tone: 'warning' });
    return;
  }
  const name = mailboxName(target);
  for (const scope of scopes) {
    const label = copy ? t('mail.drop.copied', { folder: name }) : t('mail.drop.moved', { folder: name });
    const done = await moveTo(scope, target.id, label, set.byId, { copy });
    remember(label, done);
    toast({ message: label, tone: 'success', undo: done.undo });
  }
}

async function dropOnTag(def: MailTagDef, refs: readonly EntityRef[]): Promise<void> {
  const label = t('mail.drop.tagged', { tag: def.name });
  for (const scope of scopesFor(refs, mailView.peek())) {
    const done = await setKeyword(scope, def.keyword, true, label);
    remember(label, done);
    toast({ message: label, tone: 'success', undo: done.undo });
  }
}

/** Where on a row a dragged folder lands: the top quarter is before it, the bottom quarter after, the rest inside. */
function whereOnRow(event: DragEvent, row: HTMLElement): Where {
  const box = row.getBoundingClientRect();
  if (!box.height) return 'inside';
  const at = (event.clientY - box.top) / box.height;
  if (at < 0.25) return 'before';
  return at > 0.75 ? 'after' : 'inside';
}

/** A link in the sidebar, with an optional mark, count, menu and drop target. */
function NavRow({
  href,
  icon,
  lead,
  label,
  active,
  badge,
  depth = 0,
  onGo,
  onMenu,
  menuLabel,
  onDropMail,
}: Readonly<{
  href: string;
  icon?: string;
  lead?: ComponentChildren;
  label: string;
  active: boolean;
  badge?: number | null;
  depth?: number;
  onGo: (href: string) => void;
  onMenu?: (at: MenuAt) => void;
  menuLabel?: string;
  onDropMail?: (refs: readonly EntityRef[]) => void;
}>) {
  const [over, setOver] = useState(false);
  return (
    <div
      class={cx('mail-nav-row', onMenu && 'mail-nav-has-menu', over && 'mail-nav-drop')}
      style={depth ? `--mail-depth: ${depth}` : undefined}
      onContextMenu={(event) => {
        if (!onMenu) return;
        event.preventDefault();
        // From the keyboard (the context-menu key), open it at the row.
        onMenu(event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : event.currentTarget);
      }}
      onDragOver={(event) => {
        if (!onDropMail || !carriesMail(event)) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
        setOver(true);
      }}
      onDragLeave={(event) => {
        if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) setOver(false);
      }}
      onDrop={(event) => {
        setOver(false);
        const refs = onDropMail ? readDrag(event) : null;
        if (!refs?.length) return;
        event.preventDefault();
        onDropMail?.(refs);
      }}
    >
      <a
        href={href}
        class={cx('mail-nav-link', active && 'mail-nav-active')}
        aria-current={active ? 'page' : undefined}
        onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          onGo(href);
        }}
      >
        {lead ?? <Icon name={icon ?? 'folder'} size={18} />}
        <span class="mail-nav-label">{label}</span>
        {badge ? <span class="mail-nav-badge">{shortCount(badge)}</span> : null}
      </a>
      {onMenu ? <IconButton icon="more" size="xs" class="mail-nav-more" label={menuLabel ?? label} onClick={(event) => onMenu(event.currentTarget)} /> : null}
    </div>
  );
}

function Section({ id, title, children, actions }: Readonly<{ id: string; title: string; children: ComponentChildren; actions?: ComponentChildren }>) {
  const prefs = sidebarPrefs();
  const collapsed = prefs.collapsed.includes(id);
  return (
    <section class="mail-side-section" aria-label={title}>
      <div class="mail-side-head">
        <button type="button" class="mail-side-toggle" aria-expanded={!collapsed} onClick={() => void saveSidebar({ collapsed: toggled(prefs.collapsed, id, !collapsed) })}>
          <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} size={14} />
          <span>{title}</span>
        </button>
        {actions}
      </div>
      {collapsed ? null : children}
    </section>
  );
}

export interface SidebarProps {
  readonly route: MailRoute;
  readonly accounts: readonly MailAccount[];
  readonly sets: ReadonlyMap<string, MailboxSet>;
  readonly onCompose: () => void;
  /** After a pick on phones and tablets (closes the sheet). */
  readonly onPicked?: () => void;
}

/** What each row needs from the sidebar. */
interface Ctx extends MenuContext {
  readonly settings: ListSettings;
  readonly sets: ReadonlyMap<string, MailboxSet>;
  /** The mailbox tags and saved searches count in (the open one, or the person's own). */
  readonly account: string | null;
  readonly openMenu: (at: MenuAt, entries: readonly MenuEntry[], label: string) => void;
}

/** The filter a view (tag:…, saved:…) lists in a mailbox, the same as the list uses. */
function viewFilter(ctx: Ctx, view: string): JmapFilter | null {
  if (!ctx.account) return null;
  const plan = planList({ ...ctx.route, account: ctx.account, box: null, view, q: '', email: null, emailAccount: null }, ctx.accounts, ctx.sets, ctx.settings);
  return (plan?.parts[0]?.spec.filter as JmapFilter | undefined) ?? null;
}

/** One tag (and the tags nested under it), with its unread count; hidden as its "show in sidebar" says. */
function TagItem({ ctx, node, depth = 0, flat = false }: Readonly<{ ctx: Ctx; node: TagNode; depth?: number; flat?: boolean }>) {
  const def = node.def;
  const view = def ? `tag:${def.keyword}` : null;
  const active = !!view && ctx.route.view === view;
  const show = def?.show ?? 'show';
  const counting = !!def && (show !== 'hide' || active);
  const unread = useUnread(ctx.account, def ? { hasKeyword: def.keyword } : null, ctx.settings.conversations, counting);
  const folded = ctx.prefs.collapsed.includes(`tag:${node.path}`);
  const children = flat || folded ? null : node.children.map((child) => <TagItem key={child.path} ctx={ctx} node={child} depth={depth + 1} />);
  if (!def) {
    // A parent no tag is named after: a heading that folds what is under it.
    return (
      <>
        <button
          type="button"
          class="mail-nav-link mail-nav-group"
          style={depth ? `--mail-depth: ${depth}` : undefined}
          aria-expanded={!folded}
          onClick={() => void saveSidebar({ collapsed: toggled(ctx.prefs.collapsed, `tag:${node.path}`, !folded) })}
        >
          <Icon name={folded ? 'chevron-right' : 'chevron-down'} size={16} />
          <span class="mail-nav-label">{node.name}</span>
        </button>
        {children}
      </>
    );
  }
  const shown = active || show === 'show' || (show === 'unread' && (unread ?? 0) > 0);
  return (
    <>
      {shown ? (
        <NavRow
          href={routeUrl(place(ctx.route, { view: `tag:${def.keyword}` }))}
          lead={<TagMark tag={def} />}
          label={flat ? def.name : node.name}
          active={active}
          badge={unread}
          depth={depth}
          onGo={ctx.go}
          menuLabel={t('mail.sidebar.tagMenu', { name: def.name })}
          onMenu={(at) => ctx.openMenu(at, tagMenu(ctx, def, ctx.account), def.name)}
          onDropMail={(refs) => void dropOnTag(def, refs)}
        />
      ) : null}
      {children}
    </>
  );
}

function SavedItem({ ctx, saved, fav = false }: Readonly<{ ctx: Ctx; saved: SavedSearch; fav?: boolean }>) {
  const view = `saved:${saved.id}`;
  const filter = viewFilter(ctx, view);
  const unread = useUnread(ctx.account, filter, ctx.settings.conversations, !!filter);
  const favourite: Favourite = { kind: 'search', id: saved.id };
  return (
    <NavRow
      href={routeUrl(place(ctx.route, { view }))}
      icon={saved.icon ?? 'bookmark'}
      label={saved.name}
      active={ctx.route.view === view}
      badge={unread}
      onGo={ctx.go}
      menuLabel={t('mail.sidebar.savedMenu', { name: saved.name })}
      onMenu={(at) => ctx.openMenu(at, fav ? [...favouriteMenu(favourite), { kind: 'separator' }, ...savedMenu(ctx, saved, ctx.account, filter)] : savedMenu(ctx, saved, ctx.account, filter), saved.name)}
    />
  );
}

function treeNodes(tree: readonly MailboxNode[], account: string, prefs: SidebarPrefs, conversations: boolean): TreeNode[] {
  return tree
    .filter((node) => !isHidden(prefs, account, node.mailbox.id) && (prefs.showUnsubscribed || node.mailbox.isSubscribed !== false || node.mailbox.role === 'inbox'))
    .map((node) => {
      const box = node.mailbox;
      const count = folderCount(box, counterOf(prefs, account, box), conversations);
      return {
        id: box.id,
        label: box.isSubscribed === false ? t('mail.sidebar.unsubscribedName', { name: mailboxName(box) }) : mailboxName(box),
        icon: prefs.icons[folderKey(account, box.id)] ?? mailboxIcon(box),
        ...(count ? { badge: shortCount(count) } : {}),
        ...(node.children.length ? { children: treeNodes(node.children, account, prefs, conversations) } : {}),
      };
    });
}

function parentIds(tree: readonly MailboxNode[], out: string[] = []): string[] {
  for (const node of tree) {
    if (node.children.length) {
      out.push(node.mailbox.id);
      parentIds(node.children, out);
    }
  }
  return out;
}

/** A mailbox's folders: a tree to pick from, drop mail on, and drag folders about in. */
function FolderTree({ ctx, account }: Readonly<{ ctx: Ctx; account: MailAccount }>) {
  const set = ctx.sets.get(account.id);
  const wrap = useRef<HTMLDivElement>(null);
  const target = useRef<HTMLElement | null>(null);
  const dragging = useRef<Mailbox | null>(null);
  const [dropping, setDropping] = useState(false);
  const movable = (box: Mailbox | undefined): box is Mailbox => !!box && !box.role && !account.isReadOnly && box.myRights?.mayRename !== false;

  // Folders (not role folders) can be dragged; the kit's tree draws the rows.
  useLayoutEffect(() => {
    for (const row of wrap.current?.querySelectorAll<HTMLElement>('[data-node]') ?? []) row.draggable = movable(set?.byId.get(row.dataset.node ?? ''));
  });

  if (!set || set.status === 'loading') {
    return (
      <div class="mail-side-loading" aria-busy="true">
        {[0, 1, 2, 3].map((index) => (
          <span key={index} class="mail-hole-bar w-2/3" />
        ))}
      </div>
    );
  }

  const mark = (el: HTMLElement | null, where: Where | null = null) => {
    if (target.current && target.current !== el) target.current.removeAttribute('data-drop-target');
    if (el) el.setAttribute('data-drop-target', where ?? 'inside');
    target.current = el;
    setDropping(!!el);
  };
  const rowAt = (event: DragEvent) => (event.target as HTMLElement).closest<HTMLElement>('[data-node]');
  const conversations = ctx.settings.conversations;
  const nodes = treeNodes(set.tree, account.id, ctx.prefs, conversations);
  // Folded folders by "account/id" (ids repeat across mailboxes; plain ids are from before).
  const collapsed = new Set(ctx.prefs.collapsed);
  const key = (id: string) => folderKey(account.id, id);
  const all = parentIds(set.tree);
  const expanded = new Set(all.filter((id) => !collapsed.has(key(id)) && !collapsed.has(id)));
  const inbox = set.byRole.get('inbox')?.id ?? null;
  const selected = !ctx.route.view && ctx.account === account.id ? (ctx.route.box ?? inbox) : null;
  const open = (box: Mailbox, at: MenuAt) => ctx.openMenu(at, folderMenu(ctx, account, set, box), mailboxName(box));

  const dropFolder = (row: HTMLElement, where: Where) => {
    const moving = dragging.current;
    const onto = set.byId.get(row.dataset.node ?? '');
    if (!moving || !onto || moving.id === onto.id) return;
    if (where === 'inside') {
      putFolder(account, set, moving, onto.id, Number.MAX_SAFE_INTEGER);
      return;
    }
    const parent = onto.parentId ?? null;
    const siblings = set.list
      .filter((box) => (box.parentId ?? null) === parent && !box.role && box.id !== moving.id)
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.name ?? '').localeCompare(b.name ?? ''));
    const at = siblings.findIndex((box) => box.id === onto.id);
    const after = where === 'after' ? 1 : 0;
    putFolder(account, set, moving, parent, at < 0 ? siblings.length : at + after);
  };

  return (
    <div
      ref={wrap}
      class="mail-side-tree"
      onDragStart={(event) => {
        const row = (event.target as HTMLElement).closest<HTMLElement>('[data-node]');
        const box = set.byId.get(row?.dataset.node ?? '');
        if (!row?.draggable || !movable(box) || !event.dataTransfer) return;
        dragging.current = box;
        event.dataTransfer.setData(FOLDER_TYPE, folderKey(account.id, box.id));
        event.dataTransfer.effectAllowed = 'move';
      }}
      onDragEnd={() => {
        dragging.current = null;
        mark(null);
      }}
      onDragOver={(event) => {
        const row = rowAt(event);
        const box = set.byId.get(row?.dataset.node ?? '');
        if (!row || !box || !event.dataTransfer) return mark(null);
        if (dragging.current && event.dataTransfer.types.includes(FOLDER_TYPE)) {
          // Role folders keep their place: a folder can only go inside one.
          const where = box.role ? 'inside' : whereOnRow(event, row);
          const parent = where === 'inside' ? box.id : (box.parentId ?? null);
          if (dragging.current.id === box.id || moveProblem(dragging.current, parent, set.list, account.maxMailboxDepth) === 'itself') return mark(null);
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          return mark(row, where);
        }
        if (!carriesMail(event) || box.myRights?.mayAddItems === false || account.isReadOnly) return mark(null);
        event.preventDefault();
        event.dataTransfer.dropEffect = event.ctrlKey || event.altKey ? 'copy' : 'move';
        return mark(row);
      }}
      onDragLeave={(event) => {
        if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) mark(null);
      }}
      onDrop={(event) => {
        const row = rowAt(event);
        const where = (target.current?.getAttribute('data-drop-target') as Where | null) ?? 'inside';
        mark(null);
        if (!row) return;
        if (dragging.current && event.dataTransfer?.types.includes(FOLDER_TYPE)) {
          event.preventDefault();
          dropFolder(row, where);
          dragging.current = null;
          return;
        }
        const box = set.byId.get(row.dataset.node ?? '');
        const refs = readDrag(event);
        if (!box || !refs?.length) return;
        event.preventDefault();
        void dropOnFolder(account.id, box, set, refs, event.ctrlKey || event.altKey);
      }}
    >
      <Tree
        nodes={nodes}
        label={t('mail.sidebar.folders', { account: account.name })}
        expanded={expanded}
        onExpandedChange={(next) => {
          const mine = new Set(all.flatMap((id) => [id, key(id)]));
          void saveSidebar({ collapsed: [...ctx.prefs.collapsed.filter((item) => !mine.has(item)), ...all.filter((id) => !next.has(id)).map(key)] });
        }}
        selected={selected}
        onSelect={(id) => ctx.go(routeUrl(place(ctx.route, { account: account.id, box: id === inbox ? null : id })))}
        actions={(node) => {
          const box = set.byId.get(node.id);
          return box ? <IconButton icon="more" size="xs" label={t('mail.sidebar.folderMenu', { name: mailboxName(box) })} onClick={(event) => open(box, event.currentTarget)} /> : null;
        }}
        onContextMenu={(node, at) => {
          const box = set.byId.get(node.id);
          if (box) open(box, at);
        }}
        class={cx(dropping && 'mail-tree-dropping')}
      />
    </div>
  );
}

function Favourites({ ctx, list, tags }: Readonly<{ ctx: Ctx; list: readonly Favourite[]; tags: readonly TagNode[] }>) {
  const byKeyword = new Map(tags.flatMap((node) => (node.def ? [[node.def.keyword, node] as const] : [])));
  const rows = list.flatMap((fav) => {
    if (fav.kind === 'folder') {
      const account = ctx.accounts.find((item) => item.id === fav.account);
      const set = fav.account ? ctx.sets.get(fav.account) : undefined;
      const box = set?.byId.get(fav.id);
      if (!account || !set || !box) return [];
      const count = folderCount(box, counterOf(ctx.prefs, account.id, box), ctx.settings.conversations);
      return [
        <NavRow
          key={`f-${fav.account}-${fav.id}`}
          href={routeUrl(place(ctx.route, { account: account.id, box: fav.id }))}
          icon={ctx.prefs.icons[folderKey(account.id, box.id)] ?? mailboxIcon(box)}
          label={mailboxName(box)}
          active={!ctx.route.view && ctx.account === account.id && ctx.route.box === fav.id}
          badge={count}
          onGo={ctx.go}
          menuLabel={t('mail.sidebar.folderMenu', { name: mailboxName(box) })}
          onMenu={(at) => ctx.openMenu(at, [...favouriteMenu(fav), { kind: 'separator' }, ...folderMenu(ctx, account, set, box)], mailboxName(box))}
          onDropMail={(refs) => void dropOnFolder(account.id, box, set, refs, false)}
        />,
      ];
    }
    if (fav.kind === 'search') {
      const saved = ctx.settings.savedSearches.find((item) => item.id === fav.id);
      return saved ? [<SavedItem key={`s-${fav.id}`} ctx={ctx} saved={saved} fav />] : [];
    }
    const node = byKeyword.get(fav.id);
    return node?.def ? [<TagItem key={`t-${fav.id}`} ctx={ctx} node={{ ...node, def: { ...node.def, show: 'show' } }} flat />] : [];
  });
  if (!rows.length) return null;
  return (
    <Section id="section:favourites" title={t('mail.sidebar.favourites')}>
      <div class="mail-side-views">{rows}</div>
    </Section>
  );
}

function viewLinks(several: boolean): { view: string; icon: string; label: MessageKey }[] {
  if (!several) {
    return [
      { view: 'all:starred', icon: 'star', label: 'mail.view.starred' },
      { view: 'all:unread', icon: 'mail', label: 'mail.view.unread' },
      { view: 'all:scheduled', icon: 'calendar-clock', label: 'mail.view.scheduled' },
    ];
  }
  const combined = getSetting<readonly string[]>('mail.combined') ?? [];
  return [
    ...(combined.includes('inboxes') ? [{ view: 'all:inboxes', icon: 'inbox', label: 'mail.view.inboxes' as MessageKey }] : []),
    { view: 'all:unread', icon: 'mail', label: 'mail.view.unread' },
    { view: 'all:starred', icon: 'star', label: 'mail.view.starred' },
    ...combined.filter((kind) => kind !== 'inboxes' && kind !== 'scheduled').map((kind) => ({ view: `all:${kind}`, icon: mailboxIcon({ role: kind } as Mailbox), label: `mail.view.${kind}` as MessageKey })),
    { view: 'all:scheduled', icon: 'calendar-clock', label: 'mail.view.scheduled' },
  ];
}

export function Sidebar({ route, accounts, sets, onCompose, onPicked }: Readonly<SidebarProps>) {
  const prefs = sidebarPrefs();
  const settings = listSettings();
  const menu = useContextMenu();
  const ordered = orderAccounts(accounts, prefs.order);
  const shown = ordered.filter((account) => account.isPrimary || !prefs.hiddenAccounts.includes(account.id));
  const primary = accounts.find((account) => account.isPrimary) ?? accounts[0];
  const current = route.account ?? primary?.id ?? null;
  const several = accounts.length > 1;
  const go = (href: string) => {
    navigate(href);
    onPicked?.();
  };
  const ctx: Ctx = {
    route,
    accounts,
    prefs,
    go,
    settings,
    sets,
    account: current,
    openMenu: (at, entries, label) => (at instanceof HTMLElement ? menu.openFrom(at, entries, label) : menu.openAt(at, entries, label)),
  };
  const tags = tagTree(settings.tags);
  const order = ordered.map((account) => account.id);

  return (
    <nav class={cx('mail-sidebar', prefs.compact && 'mail-sidebar-compact')} aria-label={t('mail.sidebar.label')}>
      <div class="mail-side-compose">
        <Button variant="primary" icon="square-pen" onClick={onCompose} block>
          {t('mail.compose.new')}
        </Button>
      </div>
      <div class="mail-side-scroll">
        <div class="mail-side-views">
          {viewLinks(several).map((link) => (
            <NavRow key={link.view} href={routeUrl(place(route, { view: link.view }))} icon={link.icon} label={t(link.label)} active={route.view === link.view} onGo={go} />
          ))}
        </div>
        <Favourites ctx={ctx} list={favourites()} tags={flattenTags(tags)} />
        {shown.map((account) =>
          several ? (
            <Section
              key={account.id}
              id={`account:${account.id}`}
              title={account.name}
              actions={<IconButton icon="more" size="xs" label={t('mail.sidebar.mailboxMenu', { name: account.name })} onClick={(event) => ctx.openMenu(event.currentTarget, accountMenu(ctx, account, order), account.name)} />}
            >
              <FolderTree ctx={ctx} account={account} />
            </Section>
          ) : (
            <FolderTree key={account.id} ctx={ctx} account={account} />
          ),
        )}
        {primary && !primary.isReadOnly ? (
          <button type="button" class="mail-nav-link mail-nav-quiet" onClick={() => void newFolder(current ?? primary.id)}>
            <Icon name="folder-plus" size={18} />
            <span class="mail-nav-label">{t('mail.folder.new')}</span>
          </button>
        ) : null}
        {prefs.hidden.length ? (
          <button type="button" class="mail-nav-link mail-nav-quiet" onClick={() => void saveSidebar({ hidden: [] })}>
            <Icon name="eye" size={18} />
            <span class="mail-nav-label">{t('mail.sidebar.showHidden', { count: prefs.hidden.length })}</span>
          </button>
        ) : null}
        <Section id="section:tags" title={t('mail.sidebar.tags')} actions={<IconButton icon="settings-2" size="xs" label={t('mail.sidebar.manageTags')} onClick={() => go('/mail/settings/tags')} />}>
          <div class="mail-side-views">
            {tags.length ? tags.map((node) => <TagItem key={node.path} ctx={ctx} node={node} />) : <p class="mail-side-hint">{t('mail.sidebar.noTags')}</p>}
          </div>
        </Section>
        {settings.savedSearches.length ? (
          <Section id="section:saved" title={t('mail.sidebar.saved')}>
            <div class="mail-side-views">
              {settings.savedSearches.map((saved) => (
                <SavedItem key={saved.id} ctx={ctx} saved={saved} />
              ))}
            </div>
          </Section>
        ) : null}
      </div>
      <div class="mail-side-foot">
        <NavRow href="/mail/settings" icon="settings" label={t('mail.settings.title')} active={false} onGo={go} />
        <MenuButton icon="sliders-horizontal" size="sm" variant="ghost" label={t('mail.sidebar.options')} entries={optionsMenu(ctx, several)} />
      </div>
      {menu.element}
    </nav>
  );
}
