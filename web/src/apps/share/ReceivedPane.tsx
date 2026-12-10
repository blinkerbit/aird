// "Received": what other people sent you, from chat, email, shares that name
// you and their tags, newest first. Your own tags go on any of them; a chat
// file can be taken off the list (the chat keeps it).
import { useEffect, useState } from 'preact/hooks';
import type { TagRef } from '@contracts/wire.generated';
import { Button, IconButton } from '@kit/button';
import { Chip, TagChip } from '@kit/chip';
import { Dialog, openDialog } from '@kit/dialog';
import type { DialogSlot } from '@kit/dialog';
import { Check, SearchField } from '@kit/field';
import { Icon } from '@kit/icons';
import type { MenuEntry } from '@kit/menu';
import { MenuButton, useContextMenu } from '@kit/menu';
import { EmptyState, Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { fileIcon, formatSize } from '@lib/files';
import { readStored, writeStored } from '@lib/storage';
import { navigate, t } from '@shell';
import { myTags, UserTagField, useUserTags } from '@shell/parts/tags';
import type { ReceivedItem, ReceivedSource } from './api';
import { hideReceived, setReceivedTags } from './api';
import { errorText, formatWhen } from './parts';
import type { MailState } from './store';
import { patchReceived, removeReceived, restoreReceived, timeOf } from './store';

type Filter = 'all' | ReceivedSource;
const FILTERS: readonly Filter[] = ['all', 'chat', 'mail', 'share', 'tag'];
const GROUP_KEY = 'share.received.group';

const SOURCE_ICON: Readonly<Record<ReceivedSource, string>> = { chat: 'message', mail: 'mail', share: 'link', tag: 'tag' };

export function itemIcon(item: ReceivedItem): string {
  if (item.kind === 'folder') return 'folder';
  if (item.kind === 'collection') return 'tag';
  return fileIcon('', item.name);
}

export function itemMatches(item: ReceivedItem, text: string): boolean {
  const q = text.trim().toLowerCase();
  if (!q) return true;
  return [item.name, item.sender, item.senderName ?? '', item.detail].some((value) => value.toLowerCase().includes(q));
}

function sourceLabel(source: Filter): string {
  return t(`share.received.source.${source}`);
}

async function editTags(item: ReceivedItem): Promise<void> {
  const ids = await openDialog<number[]>((slot) => <TagsDialog slot={slot} item={item} />);
  if (ids) patchReceived(item.key, { tagIds: ids });
}

function TagsDialog({ slot, item }: Readonly<{ slot: DialogSlot<number[]>; item: ReceivedItem }>) {
  const tags = useUserTags(item.tagIds);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setError(null);
    try {
      const ids = tags.send ? await tags.ids() : [...item.tagIds];
      slot.done(await setReceivedTags(item.key, ids));
    } catch (failure) {
      setError(errorText(failure, 'share.received.tagsFailed'));
      throw failure;
    }
  };
  return (
    <Dialog
      open={slot.open}
      onClose={() => slot.done(null)}
      onClosed={slot.closed}
      title={t('share.received.tagsTitle', { name: item.name })}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={() => slot.done(null)}>
            {t('share.cancel')}
          </Button>
          <Button variant="primary" onClick={save}>
            {t('share.detail.save')}
          </Button>
        </>
      }
    >
      <UserTagField tags={tags} hint={t('share.received.tagsHint')} />
      {error ? (
        <p class="share-form-problem" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}

async function hide(item: ReceivedItem): Promise<void> {
  removeReceived(item.key);
  try {
    await hideReceived(item.key);
    toast({ message: t('share.received.hidden', { name: item.name }) });
  } catch (failure) {
    restoreReceived(item);
    toast({ message: errorText(failure, 'share.received.hideFailed'), tone: 'error' });
  }
}

function openItem(item: ReceivedItem): void {
  if (!item.href) return;
  // Files and Mail open in the app; downloads and share pages in a new tab.
  if (item.href.startsWith('/mail') || item.href.startsWith('/files/')) navigate(item.href);
  else globalThis.open(item.href, '_blank', 'noopener');
}

export function itemMenu(item: ReceivedItem, onManage: (shareId: string) => void): MenuEntry[] {
  const entries: MenuEntry[] = [];
  if (item.href) entries.push({ id: 'open', label: t('share.received.open'), icon: 'external-link', run: () => openItem(item) });
  entries.push({ id: 'tags', label: t('share.received.tags'), icon: 'tag', run: () => editTags(item) });
  if (item.shareId && item.canEdit) entries.push({ id: 'manage', label: t('share.received.manage'), icon: 'settings', run: () => onManage(item.shareId ?? '') });
  if (item.source === 'chat') entries.push({ kind: 'separator' }, { id: 'hide', label: t('share.received.hide'), icon: 'eye-off', run: () => hide(item) });
  return entries;
}

interface Props {
  readonly items: readonly ReceivedItem[];
  readonly truncated: boolean;
  readonly mail: MailState;
  readonly onManage: (shareId: string) => void;
}

export function ReceivedPane({ items, truncated, mail, onManage }: Readonly<Props>) {
  const [text, setText] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [grouped, setGrouped] = useState(() => readStored<boolean>(GROUP_KEY) === true);
  const [tagNames, setTagNames] = useState<ReadonlyMap<number, string>>(new Map());
  const menu = useContextMenu();

  useEffect(() => {
    const controller = new AbortController();
    myTags(controller.signal).then(
      (tags) => setTagNames(new Map(tags.map((tag) => [tag.id, tag.name]))),
      () => undefined,
    );
    return () => controller.abort();
  }, [items.length]);

  const counts = new Map<Filter, number>(FILTERS.map((one) => [one, one === 'all' ? items.length : items.filter((item) => item.source === one).length]));
  const shown = items.filter((item) => (filter === 'all' || item.source === filter) && itemMatches(item, text));
  const groups = grouped ? groupBySender(shown) : [{ sender: '', items: shown }];

  const row = (item: ReceivedItem) => {
    const tags: TagRef[] = item.tagIds.flatMap((id) => {
      const name = tagNames.get(id);
      return name ? [{ id: String(id), name, color: 'neutral' as const }] : [];
    });
    const facts = [
      item.senderName || item.sender ? t('share.received.from', { name: item.senderName || item.sender }) : '',
      item.when ? formatWhen(timeOf(item.when)) : '',
      item.size ? formatSize(item.size) : '',
    ].filter(Boolean);
    return (
      <li
        key={item.key}
        class="share-row"
        onContextMenu={(event) => {
          event.preventDefault();
          menu.openAt({ x: event.clientX, y: event.clientY }, itemMenu(item, onManage), item.name);
        }}
      >
        <button type="button" class="share-row-main" onClick={() => openItem(item)} disabled={!item.href}>
          <Icon name={itemIcon(item)} size={20} />
          <span class="share-row-text">
            <span class="share-row-title">{item.name}</span>
            <span class="share-row-sub">
              <Icon name={SOURCE_ICON[item.source]} size={12} label={sourceLabel(item.source)} />
              {facts.map((fact, index) => (
                <span key={index}>{fact}</span>
              ))}
            </span>
            {item.detail ? <span class="share-row-detail">{item.detail}</span> : null}
            {tags.length ? (
              <span class="share-row-tags">
                {tags.map((tag) => (
                  <TagChip key={tag.id} tag={tag} />
                ))}
              </span>
            ) : null}
          </span>
        </button>
        <span class="share-row-actions">
          <IconButton icon="tag" size="sm" variant="ghost" label={t('share.received.tags')} onClick={() => editTags(item)} />
          <MenuButton entries={itemMenu(item, onManage)} label={t('share.action.more')} size="sm" variant="ghost" />
        </span>
      </li>
    );
  };

  return (
    <div class="share-list-pane">
      <SearchField label={t('share.received.search')} hideLabel placeholder={t('share.received.search')} value={text} onValue={setText} size="sm" />
      <div class="share-chips" role="group" aria-label={t('share.received.sources')}>
        {FILTERS.filter((one) => one === 'all' || (counts.get(one) ?? 0) > 0 || (one === 'mail' && mail === 'loading')).map((one) => (
          <Chip key={one} size="sm" selected={filter === one} onClick={() => setFilter(one)} label={`${sourceLabel(one)} ${counts.get(one) ?? 0}`} />
        ))}
        <Check
          size="sm"
          variant="switch"
          label={t('share.received.group')}
          checked={grouped}
          onChange={(next) => {
            setGrouped(next);
            writeStored(GROUP_KEY, next);
          }}
          class="share-group-switch"
        />
      </div>
      <MailNote mail={mail} />
      {items.length === 0 && mail !== 'loading' ? <EmptyState icon="inbox" title={t('share.received.emptyTitle')} body={t('share.received.emptyBody')} /> : null}
      {shown.length === 0 && items.length > 0 ? <EmptyState icon="search" title={t('share.received.noMatch')} /> : null}
      {groups.map((group) =>
        group.items.length ? (
          <section key={group.sender || 'all'} class="share-group" aria-label={group.sender || t('share.tab.received')}>
            {group.sender ? <h3 class="share-group-head">{group.sender}</h3> : null}
            <ul class="share-rows">{group.items.map(row)}</ul>
          </section>
        ) : null,
      )}
      {truncated ? <p class="share-muted">{t('share.received.truncated')}</p> : null}
      {menu.element}
    </div>
  );
}

function MailNote({ mail }: Readonly<{ mail: MailState }>) {
  if (mail === 'loading') {
    return (
      <p class="share-muted share-mail-note" role="status">
        <Spinner size="xs" />
        <span>{t('share.received.mailLoading')}</span>
      </p>
    );
  }
  if (mail !== 'failed') return null;
  return (
    <p class="share-muted share-mail-note" role="status">
      <Icon name="circle-alert" size={14} />
      <span>{t('share.received.mailFailed')}</span>
    </p>
  );
}

function groupBySender(items: readonly ReceivedItem[]): { sender: string; items: ReceivedItem[] }[] {
  const groups = new Map<string, ReceivedItem[]>();
  for (const item of items) {
    const who = item.senderName || item.sender || '?';
    const list = groups.get(who) ?? [];
    list.push(item);
    groups.set(who, list);
  }
  return [...groups.entries()].map(([sender, list]) => ({ sender, items: list }));
}
