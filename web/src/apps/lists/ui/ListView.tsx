// One list: its header (name, who has it, progress, tools) and its outline.
import { useEffect, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { confirmDialog } from '@kit/dialog';
import { SearchField } from '@kit/field';
import { Icon } from '@kit/icons';
import type { MenuEntry } from '@kit/menu';
import { MenuButton } from '@kit/menu';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t, useSetting } from '@shell';
import { progressLabel } from '../data/format';
import type { GroupRecord, ItemRecord, ListRecord } from '../data/model';
import { HIDE_DONE, progress, toMarkdown } from '../data/model';
import { flushText, removeList, updateList, useListRecord, useOutline } from '../data/store';
import { ChatShare } from './ChatShare';
import { ItemDialog } from './ItemDialog';
import { ListDialog } from './ListDialog';
import { Outline } from './Outline';

export interface ListViewProps {
  readonly id: string;
  /** A line to show (from ?note=). */
  readonly note: string | null;
  readonly groups: readonly GroupRecord[];
  readonly me: string;
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function copy(text: string): void {
  void navigator.clipboard.writeText(text).then(
    () => toast({ message: t('lists.copied'), tone: 'success' }),
    () => undefined,
  );
}

export function ListView({ id, note, groups, me }: Readonly<ListViewProps>) {
  const list = useListRecord(id);
  const outline = useOutline(id);
  // Typed text goes out before the list closes.
  useEffect(() => () => flushText(id), [id]);

  if (list === null) {
    return (
      <EmptyState
        icon="list-checks"
        title={t('lists.gone.title')}
        body={t('lists.gone.body')}
        action={
          <Button variant="secondary" icon="arrow-left" onClick={() => navigate('/lists')}>
            {t('lists.back')}
          </Button>
        }
      />
    );
  }
  if (outline.status === 'error' && !outline.items.length) {
    return <ErrorState title={t('lists.error.load')} body={outline.error ?? undefined} onRetry={() => navigate(`/lists?id=${encodeURIComponent(id)}`, { replace: true })} />;
  }
  if (list === undefined || (outline.status === 'loading' && !outline.items.length)) {
    return (
      <div class="lists-view" aria-busy="true">
        <Skeleton lines={6} />
      </div>
    );
  }
  return <ListBody list={list} items={outline.items} stale={outline.stale} note={note} groups={groups} me={me} />;
}

interface BodyProps {
  readonly list: ListRecord;
  readonly items: readonly ItemRecord[];
  readonly stale: boolean;
  readonly note: string | null;
  readonly groups: readonly GroupRecord[];
  readonly me: string;
}

function ListBody({ list, items, stale, note, groups, me }: Readonly<BodyProps>) {
  const [hidden, setHidden] = useSetting<Readonly<Record<string, boolean>> | undefined>(HIDE_DONE);
  const hideDone = Boolean(hidden?.[list.id]);
  const [finding, setFinding] = useState(false);
  const [find, setFind] = useState('');
  const [label, setLabel] = useState<string | null>(null);
  const [details, setDetails] = useState<string | null>(null);
  const [settings, setSettings] = useState(false);
  const [share, setShare] = useState(false);
  const detailItem = details ? (items.find((item) => item.id === details) ?? null) : null;

  const toggleFind = () => {
    if (finding) {
      setFind('');
      setLabel(null);
    }
    setFinding(!finding);
  };
  const toggleHide = () => {
    const next = { ...hidden };
    if (hideDone) delete next[list.id];
    else next[list.id] = true;
    setHidden(next);
  };

  return (
    <article class="lists-view" aria-labelledby={`list-${list.id}`}>
      <ListHeader list={list} items={items}>
        <IconButton icon="search" label={t('lists.find.label')} size="sm" variant="ghost" pressed={finding} onClick={toggleFind} />
        <IconButton icon={hideDone ? 'eye' : 'eye-off'} label={hideDone ? t('lists.showDone') : t('lists.hideDone')} size="sm" variant="ghost" pressed={hideDone} onClick={toggleHide} />
        {list.mine ? <IconButton icon="user-plus" label={t('lists.share')} size="sm" variant="ghost" onClick={() => setSettings(true)} /> : null}
        <MenuButton entries={listMenu(list, items, { settings: () => setSettings(true), chat: () => setShare(true) })} label={t('lists.more')} icon="more" variant="ghost" size="sm" />
      </ListHeader>
      {finding ? <FindBar items={items} find={find} label={label} onFind={setFind} onLabel={setLabel} /> : null}
      {list.notes ? <p class="lists-notes">{list.notes}</p> : null}
      {stale ? (
        <p class="lists-quiet" role="status">
          {t('lists.stale')}
        </p>
      ) : null}
      <Outline list={list} items={items} me={me} hideDone={hideDone} find={find} label={label} target={note} onDetails={setDetails} />
      <ItemDialog list={list} item={detailItem} items={items} me={me} onClose={() => setDetails(null)} />
      <ListDialog open={settings} list={list} groups={groups} me={me} onClose={() => setSettings(false)} />
      <ChatShare open={share} listId={list.id} onClose={() => setShare(false)} />
    </article>
  );
}

function whoHasIt(list: ListRecord): string {
  if (!list.mine) return t('lists.meta.from', { owner: list.organizer });
  if (list.visibility === 'public') return t('lists.meta.public');
  return list.participants.length ? t('lists.meta.sharedByYou', { count: list.participants.length }) : t('lists.meta.onlyYou');
}

/** The list's name (double-click or the pencil renames it), who has it, progress and tags; `children` are the tools. */
function ListHeader({ list, items, children }: Readonly<{ list: ListRecord; items: readonly ItemRecord[]; children: ComponentChildren }>) {
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState('');
  const rename = () => {
    if (!list.mine) return;
    setTitle(list.title);
    setRenaming(true);
  };
  const finish = (keep: boolean) => {
    setRenaming(false);
    const next = title.trim();
    if (keep && next && next !== list.title) updateList(list.id, { title: next }, t('lists.change.rename'));
  };

  return (
    <header class="lists-view-head">
      <a class="lists-back btn btn-ghost btn-sm btn-square" href="/lists" aria-label={t('lists.back')}>
        <Icon name="arrow-left" size={18} />
      </a>
      <div class="min-w-0 flex-1">
        {renaming ? (
          <input
            class="input input-sm lists-rename"
            value={title}
            aria-label={t('lists.settings.name')}
            maxLength={200}
            ref={(element) => element?.focus()}
            onInput={(event) => setTitle(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') finish(true);
              if (event.key === 'Escape') finish(false);
            }}
            onBlur={() => finish(true)}
          />
        ) : (
          <h2 id={`list-${list.id}`} class="lists-view-title" onDblClick={rename}>
            {list.title || t('lists.untitled')}
          </h2>
        )}
        <p class="lists-view-meta">
          <span class="inline-flex items-center gap-1">
            <Icon name={list.visibility === 'private' ? 'lock' : 'globe'} size={12} />
            {whoHasIt(list)}
          </span>
          <span>{progressLabel(progress(items), items.length)}</span>
          {list.readOnly ? <Chip label={t('lists.meta.readOnly')} size="sm" icon="lock" /> : null}
          {list.canEdit ? null : <Chip label={t('lists.meta.viewOnly')} size="sm" icon="eye" />}
          {list.tags.map((tag) => (
            <Chip key={tag.name} label={tag.label || tag.name} size="sm" icon="tag" />
          ))}
        </p>
      </div>
      <div class="lists-view-tools">
        {list.mine ? <IconButton icon="pencil" label={t('lists.rename')} size="sm" variant="ghost" onClick={rename} /> : null}
        {children}
      </div>
    </header>
  );
}

interface FindBarProps {
  readonly items: readonly ItemRecord[];
  readonly find: string;
  readonly label: string | null;
  readonly onFind: (text: string) => void;
  readonly onLabel: (label: string | null) => void;
}

function FindBar({ items, find, label, onFind, onLabel }: Readonly<FindBarProps>) {
  const labels = [...new Set(items.flatMap((item) => item.labels))].sort((a, b) => a.localeCompare(b));
  return (
    <div class="lists-find">
      <SearchField label={t('lists.find.label')} hideLabel placeholder={t('lists.find.placeholder')} value={find} onValue={onFind} size="sm" autoFocus />
      {labels.length ? (
        <div class="lists-find-tags" role="group" aria-label={t('lists.find.tags')}>
          {labels.map((name) => (
            <Chip key={name} label={`#${name}`} size="sm" selected={label === name} onClick={() => onLabel(label === name ? null : name)} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

async function remove(list: ListRecord): Promise<void> {
  const { mine } = list;
  const ok = await confirmDialog({
    title: mine ? t('lists.delete.title', { title: list.title }) : t('lists.leave.title', { title: list.title }),
    body: mine ? t('lists.delete.body') : t('lists.leave.body'),
    confirmLabel: mine ? t('lists.delete.confirm') : t('lists.leave.confirm'),
    danger: true,
  });
  if (!ok) return;
  removeList(list.id, mine ? t('lists.change.deleteList') : t('lists.change.leave'));
  toast({ message: mine ? t('lists.delete.done') : t('lists.leave.done') });
  navigate('/lists');
}

function listMenu(list: ListRecord, items: readonly ItemRecord[], open: { readonly settings: () => void; readonly chat: () => void }): MenuEntry[] {
  const link = `${location.origin}/lists?id=${encodeURIComponent(list.id)}`;
  const markdown = () => toMarkdown(list.title, list.notes, items);
  const chat: MenuEntry[] = list.mayShare ? [{ id: 'chat', label: t('lists.chat.title'), icon: 'message', run: open.chat }] : [];
  return [
    { id: 'settings', label: list.mine ? t('lists.settings.title') : t('lists.settings.details'), icon: 'settings', run: open.settings },
    ...chat,
    { id: 'copy', label: t('lists.copyLink'), icon: 'link', run: () => copy(link) },
    { id: 'preview', label: t('lists.preview'), icon: 'external-link', run: () => window.open(`/lists/${encodeURIComponent(list.id)}/preview`, '_blank', 'noopener') },
    { kind: 'separator' },
    { id: 'markdown', label: t('lists.export.download'), icon: 'download', run: () => download(`${list.title || 'list'}.md`, markdown()) },
    { id: 'markdownCopy', label: t('lists.export.copy'), icon: 'copy', run: () => copy(markdown()) },
    { kind: 'separator' },
    { id: 'remove', label: list.mine ? t('lists.delete.confirm') : t('lists.leave.confirm'), icon: list.mine ? 'trash' : 'log-out', danger: true, run: () => remove(list) },
  ];
}
