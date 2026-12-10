// "Shared by me": every share you made, newest first, named after what it
// shares, with who can open it and when it stops working.
import { useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { SearchField } from '@kit/field';
import { Icon } from '@kit/icons';
import type { MenuEntry } from '@kit/menu';
import { MenuButton, useContextMenu } from '@kit/menu';
import { EmptyState } from '@kit/states';
import { toast } from '@kit/toast';
import { cx } from '@kit/cx';
import { t } from '@shell';
import { revokeShare } from './api';
import type { Share } from './model';
import { isExpired } from './model';
import { accessLabel, copyCode, copyLink, expiryLabel, shareIcon, shareTitle } from './parts';
import { dropShare } from './store';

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

export function MineList({ shares, selected, onOpen, onNew, path, only = null, onClearPath }: Readonly<Props>) {
  const [text, setText] = useState('');
  const menu = useContextMenu();
  const ofPath = (share: Share) => !path || (only ? only.has(share.id) : covers(share, path));
  const shown = shares.filter((share) => ofPath(share) && matches(share, text));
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
      ) : null}
      <MineRows shares={shares} shown={shown} selected={selected} onOpen={onOpen} onNew={onNew} openMenu={(at, share) => menu.openAt(at, shareMenu(share, onOpen), shareTitle(share))} />
      {menu.element}
    </div>
  );
}

interface RowsProps {
  readonly shares: readonly Share[];
  readonly shown: readonly Share[];
  readonly selected: string | null;
  readonly onOpen: (id: string) => void;
  readonly onNew: () => void;
  readonly openMenu: (at: { x: number; y: number }, share: Share) => void;
}

function MineRows({ shares, shown, selected, onOpen, onNew, openMenu }: Readonly<RowsProps>) {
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
  if (shown.length === 0) return <EmptyState icon="search" title={t('share.mine.noMatch')} />;
  return (
    <ul class="share-rows" aria-label={t('share.tab.mine')}>
      {shown.map((share) => (
        <ShareRow key={share.id} share={share} selected={share.id === selected} onOpen={onOpen} onMenu={(at) => openMenu(at, share)} />
      ))}
    </ul>
  );
}

interface RowProps {
  readonly share: Share;
  readonly selected?: boolean;
  readonly onOpen: (id: string) => void;
  /** Right click; without it the browser's own menu shows. */
  readonly onMenu?: (at: { x: number; y: number }) => void;
  readonly onRevoked?: () => void;
}

/** One of your shares in a list: open it, copy its link, or the rest from its menu. */
export function ShareRow({ share, selected = false, onOpen, onMenu, onRevoked }: Readonly<RowProps>) {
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
