// "Shared by me": every share you made, newest first, named after what it
// shares, with who can open it and when it stops working.
import { useEffect, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { SearchField } from '@kit/field';
import { Icon } from '@kit/icons';
import type { MenuEntry } from '@kit/menu';
import { MenuButton, useContextMenu } from '@kit/menu';
import { EmptyState } from '@kit/states';
import { toast } from '@kit/toast';
import { cx } from '@kit/cx';
import { Chip } from '@kit/chip';
import { fileIcon, formatSize } from '@lib/files';
import { navigate, t } from '@shell';
import { deleteMineFile, loadMineFiles, loadShareSizes, revokeShare, type ReceivedItem, type ShareSizes } from './api';
import type { Share } from './model';
import { isExpired } from './model';
import { accessLabel, copyCode, copyLink, expiryLabel, formatShortWhen, shareIcon, shareTitle } from './parts';
import { dropShare, timeOf } from './store';

interface Props {
  readonly shares: readonly Share[];
  readonly selected: string | null;
  readonly onOpen: (id: string) => void;
  readonly onNew: () => void;
  /** Only shares of this path (from /share?path=…). */
  readonly path: string;
  /** The shares the server says include `path`; without it, `covers` decides here. */
  readonly only?: ReadonlySet<string> | null;
  readonly onClearPath: () => void;
}

/** What a row in this list is: a share link, or a file you sent (tagged by where it went). */
type Kind = 'links' | 'chat-attachment' | 'mail-attachment';
type Filter = 'all' | Kind;
const FILE_TAG: Readonly<Record<'chat' | 'mail', Kind>> = { chat: 'chat-attachment', mail: 'mail-attachment' };

function openFile(item: ReceivedItem): void {
  if (!item.href) return;
  if (item.href.startsWith('/mail')) navigate(item.href);
  else globalThis.open(item.href, '_blank', 'noopener');
}

/** Size is the first fact; the second is where it went, when there is one. */
function factClass(index: number, hasWhere: boolean): string | undefined {
  if (index === 0) return 'share-row-size';
  return index === 1 && hasWhere ? 'share-row-where' : undefined;
}

/** A file you sent in a chat or an email, with its kind as a tag. */
function FileRow({ item, onDelete }: Readonly<{ item: ReceivedItem; onDelete?: (item: ReceivedItem) => void }>) {
  const kind = FILE_TAG[item.source === 'mail' ? 'mail' : 'chat'];
  // The message in its chat, for a file sent in one.
  const chatHref = item.conversationId && item.messageId ? `/chat?c=${encodeURIComponent(item.conversationId)}&m=${encodeURIComponent(item.messageId)}` : '';
  // Size first, then where it went (the chat's name, or the email's subject), then when.
  const facts = [item.size ? formatSize(item.size) : '', item.detail, item.when ? formatShortWhen(timeOf(item.when)) : ''].filter(Boolean);
  return (
    <li class="share-row">
      <button type="button" class="share-row-main" onClick={() => openFile(item)} disabled={!item.href}>
        <Icon name={fileIcon('', item.name)} size={20} />
        <span class="share-row-text">
          <span class="share-row-title">{item.name}</span>
          <span class="share-row-sub">
            {facts.map((fact, index) => (
              <span key={index} class={factClass(index, item.detail !== '')}>
                {fact}
              </span>
            ))}
            <span class="share-kind-tag">{kind}</span>
          </span>
        </span>
      </button>
      {chatHref || onDelete ? (
        <span class="share-row-actions">
          {chatHref ? <IconButton icon="message" size="sm" variant="ghost" label={t('share.mine.showInChat', { name: item.name })} onClick={() => navigate(chatHref)} /> : null}
          {onDelete ? <IconButton icon="trash" size="sm" variant="ghost" label={t('share.mine.deleteFileNamed', { name: item.name })} onClick={() => onDelete(item)} /> : null}
        </span>
      ) : null}
    </li>
  );
}

export function matches(share: Share, text: string): boolean {
  const q = text.trim().toLowerCase();
  if (!q) return true;
  return [shareTitle(share), share.tag, ...share.paths, ...share.viewers, ...share.editors].some((value) => value.toLowerCase().includes(q));
}

/** Shares that include `path`, or a folder above it. */
export function covers(share: Share, path: string): boolean {
  if (!path) return true;
  return share.paths.some((one) => one === path || path.startsWith(`${one}/`) || one.startsWith(`${path}/`));
}

export async function revokeWithConfirm(share: Share, after?: () => void): Promise<void> {
  const ok = await confirmDialog({ title: t('share.revoke.title'), body: t('share.revoke.body'), confirmLabel: t('share.revoke.confirm'), danger: true });
  if (!ok) return;
  await revokeShare(share.id);
  dropShare(share.id);
  after?.();
  toast({ message: t('share.revoke.done'), tone: 'success' });
}

export function shareMenu(share: Share, onOpen: (id: string) => void, onRevoked?: () => void): MenuEntry[] {
  const entries: MenuEntry[] = [
    { id: 'manage', label: t('share.action.manage'), icon: 'settings', run: () => onOpen(share.id) },
    { id: 'copy', label: t('share.action.copyLink'), icon: 'copy', run: () => copyLink(share) },
  ];
  if (share.code) entries.push({ id: 'code', label: t('share.action.copyCode'), icon: 'key', run: () => copyCode(share.code ?? '') });
  entries.push({ id: 'open', label: t('share.action.open'), icon: 'external-link', run: () => globalThis.open(share.url, '_blank', 'noopener') });
  if (share.isOwner) {
    entries.push({ kind: 'separator' }, { id: 'revoke', label: t('share.action.revoke'), icon: 'trash', danger: true, run: () => revokeWithConfirm(share, onRevoked) });
  }
  return entries;
}

/** What your shares hold, once the server has measured it. */
function useShareSizes(count: number): ShareSizes | null {
  const [held, setHeld] = useState<ShareSizes | null>(null);
  useEffect(() => {
    if (!count) return undefined;
    const ctl = new AbortController();
    loadShareSizes(ctl.signal)
      .then(setHeld)
      .catch(() => undefined);
    return () => ctl.abort();
  }, [count]);
  return held;
}

/** Files you sent in chats and by email, and deleting one from your space. */
function useSentFiles() {
  const [chat, setChat] = useState<readonly ReceivedItem[]>([]);
  const [mail, setMail] = useState<readonly ReceivedItem[]>([]);
  useEffect(() => {
    const ctl = new AbortController();
    loadMineFiles(undefined, ctl.signal)
      .then(setChat)
      .catch(() => undefined);
    // Reading the mailbox is slower, so it follows on its own.
    loadMineFiles('mail', ctl.signal)
      .then(setMail)
      .catch(() => undefined);
    return () => ctl.abort();
  }, []);
  const remove = async (item: ReceivedItem) => {
    const ok = await confirmDialog({
      title: t('share.mine.deleteTitle', { name: item.name }),
      body: t('share.mine.deleteBody', { size: formatSize(item.size) }),
      confirmLabel: t('share.mine.deleteFile'),
      danger: true,
    });
    if (!ok) return;
    try {
      const done = await deleteMineFile(item.key);
      setChat((now) => now.filter((one) => one.key !== item.key));
      toast({ message: t('share.mine.deleteDone', { name: item.name, size: formatSize(done.freedBytes) }), tone: 'success' });
    } catch (error) {
      toast({ message: t('share.mine.deleteFailed', { reason: error instanceof Error ? error.message : String(error) }), tone: 'error' });
    }
  };
  return { chat, mail, remove };
}

const sumSize = (list: readonly ReceivedItem[]) => formatSize(list.reduce((total, item) => total + item.size, 0));

/**
 * What is on the list right now, summed: the shares shown (their files counted once while nothing is
 * searched, since one file shared twice is stored once) and the files sent, so it follows the chip and the search.
 */
function summaryOf(shares: readonly Share[], files: readonly ReceivedItem[], held: ShareSizes | null, whole: boolean): string {
  const parts: string[] = [];
  if (shares.length && held) {
    const bytes = whole ? held.total : shares.reduce((total, share) => total + (held.sizes[share.id] ?? 0), 0);
    parts.push(t('share.mine.summary.shares', { count: shares.length, size: formatSize(bytes) }));
  }
  if (files.length) parts.push(t('share.mine.summary.files', { count: files.length, size: sumSize(files) }));
  return parts.join(' · ');
}

/** The kind chips (with counts and sizes) and the share summary, on one line. */
function KindBar({ filter, onFilter, links, chat, mail, summary }: Readonly<{ filter: Filter; onFilter: (id: Filter) => void; links: number; chat: readonly ReceivedItem[]; mail: readonly ReceivedItem[]; summary: string }>) {
  const kinds: readonly { readonly id: Filter; readonly label: string }[] = [
    { id: 'all', label: t('share.mine.filter.all') },
    { id: 'links', label: `${t('share.mine.filter.links')} ${links}` },
    ...(chat.length ? [{ id: 'chat-attachment' as const, label: `chat-attachment ${chat.length} · ${sumSize(chat)}` }] : []),
    ...(mail.length ? [{ id: 'mail-attachment' as const, label: `mail-attachment ${mail.length} · ${sumSize(mail)}` }] : []),
  ];
  const showKinds = kinds.length > 2;
  if (!showKinds && !summary) return null;
  return (
    <div class="share-chips share-chips-mine">
      {showKinds ? (
        <div class="share-chips-group" role="group" aria-label={t('share.mine.filter.label')}>
          {kinds.map((one) => (
            <Chip key={one.id} size="sm" selected={filter === one.id} onClick={() => onFilter(one.id)} label={one.label} />
          ))}
        </div>
      ) : null}
      {summary ? (
        <span class="share-mine-summary" role="status">
          {summary}
        </span>
      ) : null}
    </div>
  );
}

export function MineList({ shares, selected, onOpen, onNew, path, only = null, onClearPath }: Readonly<Props>) {
  const [text, setText] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const menu = useContextMenu();
  const held = useShareSizes(shares.length);
  const sent = useSentFiles();
  const ofPath = (share: Share) => !path || (only ? only.has(share.id) : covers(share, path));
  const withLinks = filter === 'all' || filter === 'links';
  const shown = withLinks ? shares.filter((share) => ofPath(share) && matches(share, text)) : [];
  const needle = text.trim().toLowerCase();
  const fileMatch = (item: ReceivedItem) => !needle || item.name.toLowerCase().includes(needle);
  const chatShown = filter === 'all' || filter === 'chat-attachment' ? sent.chat : [];
  const mailShown = filter === 'all' || filter === 'mail-attachment' ? sent.mail : [];
  const files = path ? [] : [...chatShown, ...mailShown].filter(fileMatch);
  return (
    <div class="share-list-pane">
      <SearchField label={t('share.mine.search')} hideLabel placeholder={t('share.mine.search')} value={text} onValue={setText} size="sm" />
      {path ? (
        <p class="share-path-filter">
          <Icon name="filter" size={14} />
          <span>{t('share.mine.forPath', { path })}</span>
          <Button size="xs" variant="ghost" onClick={onClearPath}>
            {t('share.mine.allShares')}
          </Button>
        </p>
      ) : (
        <KindBar filter={filter} onFilter={setFilter} links={shares.length} chat={sent.chat} mail={sent.mail} summary={summaryOf(shown, files, held, needle === '')} />
      )}
      <MineRows onDeleteFile={(item) => void sent.remove(item)} sizes={held?.sizes} files={files} shares={shares} shown={shown} selected={selected} onOpen={onOpen} onNew={onNew} openMenu={(at, share) => menu.openAt(at, shareMenu(share, onOpen), shareTitle(share))} />
      {menu.element}
    </div>
  );
}

interface RowsProps {
  readonly onDeleteFile: (item: ReceivedItem) => void;
  readonly files: readonly ReceivedItem[];
  readonly sizes: ShareSizes['sizes'] | undefined;
  readonly shares: readonly Share[];
  readonly shown: readonly Share[];
  readonly selected: string | null;
  readonly onOpen: (id: string) => void;
  readonly onNew: () => void;
  readonly openMenu: (at: { x: number; y: number }, share: Share) => void;
}

function MineRows({ onDeleteFile, files, sizes, shares, shown, selected, onOpen, onNew, openMenu }: Readonly<RowsProps>) {
  if (shares.length === 0) {
    return (
      <EmptyState
        icon="share"
        title={t('share.mine.emptyTitle')}
        body={t('share.mine.emptyBody')}
        action={
          <Button variant="primary" icon="plus" onClick={onNew}>
            {t('share.new')}
          </Button>
        }
      />
    );
  }
  if (shown.length === 0 && files.length === 0) return <EmptyState icon="search" title={t('share.mine.noMatch')} />;
  return (
    <ul class="share-rows share-dense" aria-label={t('share.tab.mine')}>
      {shown.map((share) => (
        <ShareRow key={share.id} share={share} size={sizes?.[share.id]} selected={share.id === selected} onOpen={onOpen} onMenu={(at) => openMenu(at, share)} />
      ))}
      {files.map((item) => (
        <FileRow key={item.key} item={item} onDelete={item.source === 'chat' ? onDeleteFile : undefined} />
      ))}
    </ul>
  );
}

interface RowProps {
  readonly share: Share;
  readonly selected?: boolean;
  /** What the share holds, once known. */
  readonly size?: number;
  readonly onOpen: (id: string) => void;
  /** Right click; without it the browser's own menu shows. */
  readonly onMenu?: (at: { x: number; y: number }) => void;
  readonly onRevoked?: () => void;
}

/** One of your shares in a list: open it, copy its link, or the rest from its menu. */
export function ShareRow({ share, size, selected = false, onOpen, onMenu, onRevoked }: Readonly<RowProps>) {
  return (
    <li
      class={cx('share-row', selected && 'share-row-open')}
      onContextMenu={
        onMenu
          ? (event) => {
              event.preventDefault();
              onMenu({ x: event.clientX, y: event.clientY });
            }
          : undefined
      }
    >
      <button type="button" class="share-row-main" aria-current={selected ? 'true' : undefined} onClick={() => onOpen(share.id)}>
        <Icon name={shareIcon(share)} size={20} />
        <span class="share-row-text">
          <span class="share-row-title">{shareTitle(share)}</span>
          <span class="share-row-sub">
            {size === undefined ? null : (
              <>
                <span class="share-row-size">{formatSize(size)}</span>
                <span aria-hidden="true">·</span>
              </>
            )}
            <span>{accessLabel(share)}</span>
            <span aria-hidden="true">·</span>
            <span class={cx(isExpired(share) && 'text-fg-error')}>{expiryLabel(share)}</span>
          </span>
        </span>
      </button>
      <span class="share-row-actions">
        <IconButton icon="copy" size="sm" variant="ghost" label={t('share.action.copyLink')} onClick={() => copyLink(share)} />
        <MenuButton entries={shareMenu(share, onOpen, onRevoked)} label={t('share.action.more')} size="sm" variant="ghost" />
      </span>
    </li>
  );
}
