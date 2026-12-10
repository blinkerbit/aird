// The folder column: write, views across accounts, favourites, each
// account's folders (drop mail on one to move it there), tags and saved
// searches. Folders have a menu: new subfolder, rename, move, mark all read,
// empty, delete, favourite.
import type { ComponentChildren } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { Tree, type TreeNode } from '@kit/tree';
import { useContextMenu, type MenuEntry } from '@kit/menu';
import { confirmDialog, promptDialog } from '@kit/dialog';
import { toast } from '@kit/toast';
import { toneClass } from '@kit/tokens';
import { cx } from '@kit/cx';
import type { EntityRef } from '@contracts/wire.generated';
import type { MessageKey } from '@contracts/ui';
import { getSetting, navigate, setSetting, t } from '@shell';
import type { MailAccount } from '../data/accounts';
import { mailboxIcon, mailboxName, PROTECTED_ROLES, type MailboxNode, type MailboxSet } from '../data/mailboxes';
import { createFolder, deleteFolder, emptyFolder, markFolderRead, renameFolder } from '../data/folders';
import { moveTo } from '../data/mutate';
import type { Mailbox } from '../data/types';
import { place, routeUrl, type MailRoute } from '../state/route';
import { remember, scopesFor, mailView } from '../state/context';
import { listSettings, tagRefs } from '../state/prefs';

interface SidebarPrefs {
  readonly hidden: readonly string[];
  readonly order: readonly string[];
  readonly compact: boolean;
  readonly collapsed: readonly string[];
}

export interface Favourite {
  readonly kind: 'folder' | 'search' | 'tag';
  readonly account?: string;
  readonly id: string;
}

const DRAG_TYPE = 'application/x-aird-entities+json';

function sidebarPrefs(): SidebarPrefs {
  const value = getSetting<Partial<SidebarPrefs> | null>('mail.sidebar') ?? {};
  return { hidden: value.hidden ?? [], order: value.order ?? [], compact: value.compact ?? false, collapsed: value.collapsed ?? [] };
}

function saveSidebar(patch: Partial<SidebarPrefs>): void {
  void setSetting('mail.sidebar', { ...sidebarPrefs(), ...patch });
}

function countFor(mailbox: Mailbox, conversations: boolean): number {
  if (mailbox.role === 'drafts' || mailbox.role === 'scheduled') return mailbox.totalEmails ?? 0;
  if (mailbox.role === 'sent' || mailbox.role === 'trash' || mailbox.role === 'archive') return 0;
  return (conversations ? mailbox.unreadThreads : mailbox.unreadEmails) ?? 0;
}

function nodes(tree: readonly MailboxNode[], conversations: boolean, hidden: ReadonlySet<string>): TreeNode[] {
  return tree
    .filter((node) => !hidden.has(node.mailbox.id) && node.mailbox.isSubscribed !== false)
    .map((node) => {
      const count = countFor(node.mailbox, conversations);
      return {
        id: node.mailbox.id,
        label: mailboxName(node.mailbox),
        icon: mailboxIcon(node.mailbox),
        ...(count ? { badge: count > 999 ? '999+' : count } : {}),
        ...(node.children.length ? { children: nodes(node.children, conversations, hidden) } : {}),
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

function readDrag(event: DragEvent): readonly EntityRef[] | null {
  const raw = event.dataTransfer?.getData(DRAG_TYPE);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { refs?: readonly EntityRef[] };
    return parsed.refs?.filter((ref) => ref.kind === 'mail.email') ?? null;
  } catch {
    return null;
  }
}

async function dropOn(account: string, target: Mailbox, set: MailboxSet, refs: readonly EntityRef[], copy: boolean): Promise<void> {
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

function NavLink({ href, icon, label, active, badge, onGo, tone }: Readonly<{ href: string; icon: string; label: string; active: boolean; badge?: number; onGo: (href: string) => void; tone?: string }>) {
  return (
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
      {tone ? <span class={cx('mail-tag-dot', tone)} aria-hidden="true" /> : <Icon name={icon} size={18} />}
      <span class="mail-nav-label">{label}</span>
      {badge ? <span class="mail-nav-badge">{badge > 999 ? '999+' : badge}</span> : null}
    </a>
  );
}

function Section({ id, title, children, actions }: Readonly<{ id: string; title: string; children: ComponentChildren; actions?: ComponentChildren }>) {
  const prefs = sidebarPrefs();
  const collapsed = prefs.collapsed.includes(id);
  const toggle = () => saveSidebar({ collapsed: collapsed ? prefs.collapsed.filter((item) => item !== id) : [...prefs.collapsed, id] });
  return (
    <section class="mail-side-section">
      <div class="mail-side-head">
        <button type="button" class="mail-side-toggle" aria-expanded={!collapsed} onClick={toggle}>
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

/** Ask for a name and make a top-level folder. */
async function newFolder(account: string): Promise<void> {
  const value = await promptDialog({ title: t('mail.folder.new'), label: t('mail.folder.name'), confirmLabel: t('mail.folder.create') });
  const name = value?.trim();
  if (!name) return;
  try {
    await createFolder(account, name, null, t('mail.folder.created', { name })).done;
    toast({ message: t('mail.folder.created', { name }), tone: 'success' });
  } catch {
    toast({ message: t('mail.folder.createFailed', { name }), tone: 'error' });
  }
}

export function Sidebar({ route, accounts, sets, onCompose, onPicked }: Readonly<SidebarProps>) {
  const prefs = sidebarPrefs();
  const settings = listSettings();
  const tags = tagRefs();
  const menu = useContextMenu();
  const [dropping, setDropping] = useState(false);
  const target = useRef<HTMLElement | null>(null);
  const mark = (el: HTMLElement | null) => {
    if (target.current === el) return;
    target.current?.removeAttribute('data-drop-target');
    el?.setAttribute('data-drop-target', '');
    target.current = el;
    setDropping(!!el);
  };
  const hidden = new Set(prefs.hidden);
  const favourites = getSetting<readonly Favourite[]>('mail.favourites') ?? [];
  const primary = accounts.find((account) => account.isPrimary) ?? accounts[0];
  const current = route.account ?? primary?.id ?? null;
  const go = (href: string) => {
    navigate(href);
    onPicked?.();
  };
  const several = accounts.length > 1;

  const isFavourite = (fav: Favourite) => favourites.some((item) => item.kind === fav.kind && item.id === fav.id && (item.account ?? '') === (fav.account ?? ''));
  const toggleFavourite = (fav: Favourite) => {
    const next = isFavourite(fav) ? favourites.filter((item) => !(item.kind === fav.kind && item.id === fav.id && (item.account ?? '') === (fav.account ?? ''))) : [...favourites, fav];
    void setSetting('mail.favourites', next);
  };

  const folderMenu = (account: MailAccount, set: MailboxSet, mailbox: Mailbox): MenuEntry[] => {
    const name = mailboxName(mailbox);
    const canWrite = !account.isReadOnly && mailbox.myRights?.mayCreateChild !== false;
    const fixed = !!mailbox.role && PROTECTED_ROLES.has(mailbox.role);
    const entries: MenuEntry[] = [
      {
        id: 'new',
        label: t('mail.folder.newSub'),
        icon: 'folder-plus',
        disabled: !canWrite,
        run: async () => {
          const value = await promptDialog({ title: t('mail.folder.newSub'), label: t('mail.folder.name'), confirmLabel: t('mail.folder.create') });
          if (!value?.trim()) return;
          const done = createFolder(account.id, value.trim(), mailbox.id, t('mail.folder.created', { name: value.trim() }));
          await done.done;
          toast({ message: t('mail.folder.created', { name: value.trim() }), tone: 'success' });
        },
      },
      {
        id: 'read',
        label: t('mail.folder.markRead'),
        icon: 'mail-open',
        disabled: !mailbox.unreadEmails,
        run: async () => {
          const label = t('mail.folder.markedRead', { name });
          const done = await markFolderRead(account.id, mailbox.id, label);
          remember(label, done);
          toast({ message: label, tone: 'success', undo: done.undo });
        },
      },
      {
        id: 'fav',
        label: isFavourite({ kind: 'folder', account: account.id, id: mailbox.id }) ? t('mail.folder.unfavourite') : t('mail.folder.favourite'),
        icon: 'star',
        run: () => toggleFavourite({ kind: 'folder', account: account.id, id: mailbox.id }),
      },
      {
        id: 'link',
        label: t('mail.folder.copyLink'),
        icon: 'link',
        run: async () => {
          await navigator.clipboard.writeText(new URL(routeUrl({ account: account.id, box: mailbox.id }), location.href).href);
          toast({ message: t('mail.folder.linkCopied'), tone: 'success' });
        },
      },
    ];
    if (mailbox.role === 'trash' || mailbox.role === 'junk') {
      entries.push({ kind: 'separator' }, {
        id: 'empty',
        label: t('mail.folder.empty', { name }),
        icon: 'trash-2',
        danger: true,
        disabled: !mailbox.totalEmails,
        run: async () => {
          const ok = await confirmDialog({ title: t('mail.folder.empty', { name }), body: t('mail.folder.emptyConfirm', { count: mailbox.totalEmails ?? 0, name }), confirmLabel: t('mail.folder.emptyNow'), danger: true });
          if (!ok) return;
          const label = t('mail.folder.emptied', { name });
          const done = await emptyFolder(account.id, mailbox.id, label);
          toast({ message: label, tone: 'success', undo: done.undo, timeoutMs: 8000 });
        },
      });
    }
    if (!fixed) {
      entries.push(
        { kind: 'separator' },
        {
          id: 'rename',
          label: t('mail.folder.rename'),
          icon: 'pencil',
          disabled: account.isReadOnly || mailbox.myRights?.mayRename === false,
          run: async () => {
            const value = await promptDialog({ title: t('mail.folder.rename'), label: t('mail.folder.name'), value: mailbox.name ?? '', confirmLabel: t('mail.folder.rename') });
            if (!value?.trim() || value.trim() === mailbox.name) return;
            const label = t('mail.folder.renamed', { name: value.trim() });
            const done = renameFolder(account.id, mailbox.id, value.trim(), label);
            toast({ message: label, tone: 'success', undo: done.undo });
          },
        },
        {
          id: 'hide',
          label: t('mail.folder.hide'),
          icon: 'eye-off',
          run: () => saveSidebar({ hidden: [...prefs.hidden, mailbox.id] }),
        },
        {
          id: 'delete',
          label: t('mail.folder.delete'),
          icon: 'trash',
          danger: true,
          disabled: account.isReadOnly || mailbox.myRights?.mayDelete === false,
          run: async () => {
            const ok = await confirmDialog({ title: t('mail.folder.delete'), body: t('mail.folder.deleteConfirm', { name, count: mailbox.totalEmails ?? 0 }), confirmLabel: t('mail.folder.delete'), danger: true });
            if (!ok) return;
            const label = t('mail.folder.deleted', { name });
            const done = await deleteFolder(account.id, mailbox, set.list, set.byRole.get('trash'), label);
            if (route.box === mailbox.id) navigate(routeUrl(place(route, { account: account.id })));
            toast({ message: label, tone: 'success', undo: done.undo });
          },
        },
      );
    }
    return entries;
  };

  const accountTree = (account: MailAccount) => {
    const set = sets.get(account.id);
    if (!set || set.status === 'loading') {
      return (
        <div class="mail-side-loading" aria-busy="true">
          {[0, 1, 2, 3].map((index) => (
            <span key={index} class="mail-hole-bar w-2/3" />
          ))}
        </div>
      );
    }
    const list = nodes(set.tree, settings.conversations, hidden);
    const collapsedFolders = new Set(prefs.collapsed);
    const expanded = new Set(parentIds(set.tree).filter((id) => !collapsedFolders.has(id)));
    const selected = !route.view && current === account.id ? (route.box ?? set.byRole.get('inbox')?.id ?? null) : null;
    return (
      <div
        class="mail-side-tree"
        onDragOver={(event) => {
          if (!event.dataTransfer?.types.includes(DRAG_TYPE)) return;
          const node = (event.target as HTMLElement).closest<HTMLElement>('[data-node]');
          const id = node?.dataset.node;
          const box = id ? set.byId.get(id) : undefined;
          if (!node || !box || box.myRights?.mayAddItems === false || account.isReadOnly) {
            mark(null);
            return;
          }
          event.preventDefault();
          event.dataTransfer.dropEffect = event.ctrlKey || event.altKey ? 'copy' : 'move';
          mark(node);
        }}
        onDragLeave={(event) => {
          if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) mark(null);
        }}
        onDrop={(event) => {
          mark(null);
          const node = (event.target as HTMLElement).closest<HTMLElement>('[data-node]');
          const box = node?.dataset.node ? set.byId.get(node.dataset.node) : undefined;
          const refs = readDrag(event);
          if (!box || !refs?.length) return;
          event.preventDefault();
          void dropOn(account.id, box, set, refs, event.ctrlKey || event.altKey);
        }}
      >
        <Tree
          nodes={list}
          label={t('mail.sidebar.folders', { account: account.name })}
          expanded={expanded}
          onExpandedChange={(next) => {
            const all = parentIds(set.tree);
            const closed = all.filter((id) => !next.has(id));
            saveSidebar({ collapsed: [...prefs.collapsed.filter((id) => !all.includes(id)), ...closed] });
          }}
          selected={selected}
          onSelect={(id) => go(routeUrl(place(route, { account: account.id, box: id === set.byRole.get('inbox')?.id ? null : id })))}
          onContextMenu={(node, at) => {
            const box = set.byId.get(node.id);
            if (!box) return;
            const entries = folderMenu(account, set, box);
            if (at instanceof HTMLElement) menu.openFrom(at, entries, mailboxName(box));
            else menu.openAt(at, entries, mailboxName(box));
          }}
          class={cx(dropping && 'mail-tree-dropping')}
        />
      </div>
    );
  };

  const combined = getSetting<readonly string[]>('mail.combined') ?? [];
  const viewLinks: { view: string; icon: string; label: MessageKey }[] = several
    ? [
        ...(combined.includes('inboxes') ? [{ view: 'all:inboxes', icon: 'inbox', label: 'mail.view.inboxes' as MessageKey }] : []),
        { view: 'all:unread', icon: 'mail', label: 'mail.view.unread' },
        { view: 'all:starred', icon: 'star', label: 'mail.view.starred' },
        ...combined.filter((kind) => kind !== 'inboxes' && kind !== 'scheduled').map((kind) => ({ view: `all:${kind}`, icon: mailboxIcon({ role: kind } as Mailbox), label: `mail.view.${kind}` as MessageKey })),
        { view: 'all:scheduled', icon: 'calendar-clock', label: 'mail.view.scheduled' },
      ]
    : [
        { view: 'all:starred', icon: 'star', label: 'mail.view.starred' },
        { view: 'all:unread', icon: 'mail', label: 'mail.view.unread' },
        { view: 'all:scheduled', icon: 'calendar-clock', label: 'mail.view.scheduled' },
      ];

  const favLinks = favourites.flatMap((fav) => {
    if (fav.kind === 'folder') {
      const box = fav.account ? sets.get(fav.account)?.byId.get(fav.id) : undefined;
      if (!box || !fav.account) return [];
      const href = routeUrl(place(route, { account: fav.account, box: fav.id }));
      return [<NavLink key={`f-${fav.account}-${fav.id}`} href={href} icon={mailboxIcon(box)} label={mailboxName(box)} active={!route.view && route.box === fav.id} badge={countFor(box, settings.conversations)} onGo={go} />];
    }
    if (fav.kind === 'search') {
      const saved = settings.savedSearches.find((item) => item.id === fav.id);
      if (!saved) return [];
      return [<NavLink key={`s-${fav.id}`} href={routeUrl(place(route, { view: `saved:${saved.id}` }))} icon="search" label={saved.name} active={route.view === `saved:${saved.id}`} onGo={go} />];
    }
    const tag = tags.get(fav.id);
    return tag ? [<NavLink key={`t-${fav.id}`} href={routeUrl(place(route, { view: `tag:${fav.id}` }))} icon="tag" label={tag.name} tone={toneClass(tag.color)} active={route.view === `tag:${fav.id}`} onGo={go} />] : [];
  });

  return (
    <nav class={cx('mail-sidebar', prefs.compact && 'mail-sidebar-compact')} aria-label={t('mail.sidebar.label')}>
      <div class="mail-side-compose">
        <Button variant="primary" icon="square-pen" onClick={onCompose} block>
          {t('mail.compose.new')}
        </Button>
      </div>
      <div class="mail-side-scroll">
        <div class="mail-side-views">
          {viewLinks.map((link) => (
            <NavLink key={link.view} href={routeUrl(place(route, { view: link.view }))} icon={link.icon} label={t(link.label)} active={route.view === link.view} onGo={go} />
          ))}
        </div>
        {favLinks.length ? (
          <Section id="section:favourites" title={t('mail.sidebar.favourites')}>
            <div class="mail-side-views">{favLinks}</div>
          </Section>
        ) : null}
        {accounts.map((account) =>
          several ? (
            <Section key={account.id} id={`account:${account.id}`} title={account.name}>
              {accountTree(account)}
            </Section>
          ) : (
            <div key={account.id}>{accountTree(account)}</div>
          ),
        )}
        {primary && !primary.isReadOnly ? (
          <button
            type="button"
            class="mail-nav-link mail-nav-quiet"
            onClick={() => void newFolder(current ?? primary.id)}
          >
            <Icon name="folder-plus" size={18} />
            <span class="mail-nav-label">{t('mail.folder.new')}</span>
          </button>
        ) : null}
        {prefs.hidden.length ? (
          <button type="button" class="mail-nav-link mail-nav-quiet" onClick={() => saveSidebar({ hidden: [] })}>
            <Icon name="eye" size={18} />
            <span class="mail-nav-label">{t('mail.sidebar.showHidden', { count: prefs.hidden.length })}</span>
          </button>
        ) : null}
        <Section
          id="section:tags"
          title={t('mail.sidebar.tags')}
          actions={<IconButton icon="settings-2" size="xs" label={t('mail.sidebar.manageTags')} onClick={() => go('/mail/settings/tags')} />}
        >
          <div class="mail-side-views">
            {[...tags.values()].length ? (
              [...tags.values()].map((tag) => (
                <NavLink key={tag.id} href={routeUrl(place(route, { view: `tag:${tag.id}` }))} icon="tag" tone={toneClass(tag.color)} label={tag.name} active={route.view === `tag:${tag.id}`} onGo={go} />
              ))
            ) : (
              <p class="mail-side-hint">{t('mail.sidebar.noTags')}</p>
            )}
          </div>
        </Section>
        {settings.savedSearches.length ? (
          <Section id="section:saved" title={t('mail.sidebar.saved')}>
            <div class="mail-side-views">
              {settings.savedSearches.map((saved) => (
                <NavLink key={saved.id} href={routeUrl(place(route, { view: `saved:${saved.id}` }))} icon="search" label={saved.name} active={route.view === `saved:${saved.id}`} onGo={go} />
              ))}
            </div>
          </Section>
        ) : null}
      </div>
      <div class="mail-side-foot">
        <NavLink href="/mail/settings" icon="settings" label={t('mail.settings.title')} active={false} onGo={go} />
      </div>
      {menu.element}
    </nav>
  );
}
