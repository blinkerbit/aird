// The lists you can open: pinned ones first, then each of your groups, then
// the rest; a search box and filters on top. Each group has its own menu
// (new list, settings and sharing, remove) and a list can be filed into a
// group from its menu or by dragging it onto the group. A list with changes
// you haven't seen shows their count and a bold title.
import { useEffect, useState } from 'preact/hooks';
import type { TargetedDragEvent } from 'preact';
import type { IconName } from '@contracts/ui';
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { confirmDialog } from '@kit/dialog';
import { SearchField } from '@kit/field';
import { Icon } from '@kit/icons';
import type { MenuEntry } from '@kit/menu';
import { MenuButton, useContextMenu } from '@kit/menu';
import { EmptyState, ErrorState, Skeleton, Spinner } from '@kit/states';
import { beginDrag, dragGesture, endDrag, t, useSetting } from '@shell';
import { refreshUnread, unreadCounts } from '../data/activity';
import { lineMentions, useLineMentions } from '../data/mentions';
import { isOverdue, progressLabel, whenLabel } from '../data/format';
import type { GroupRecord, ListRecord, TagView } from '../data/model';
import { groupLists, listMatches, PINNED } from '../data/model';
import type { IndexState } from '../data/store';
import { removeGroup, updateList } from '../data/store';

const DRAG_TYPE = 'application/x-aird-list';
type Filter = 'all' | 'mine' | 'shared' | 'due';
const FILTERS: readonly Filter[] = ['all', 'mine', 'shared', 'due'];

export interface RailProps {
  readonly index: IndexState;
  readonly selected: string | null;
  readonly onNewList: (groupId: string | null) => void;
  readonly onEditGroup: (group: GroupRecord | null) => void;
}

function filterOf(filter: Filter, list: ListRecord): boolean {
  if (filter === 'mine') return list.mine;
  if (filter === 'shared') return !list.mine;
  if (filter === 'due') return list.nextDue !== null;
  return true;
}

function listIcon(list: ListRecord): IconName {
  if (list.visibility === 'public') return 'globe';
  return list.participants.length || !list.mine ? 'users' : 'lock';
}

function allTags(lists: readonly ListRecord[]): TagView[] {
  const byName = new Map(lists.flatMap((list) => list.tags).map((tag) => [tag.name, tag]));
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** What the rail can do to a list or group; shared by its parts. */
interface RailActions {
  readonly pins: ReadonlySet<string>;
  readonly myGroups: readonly GroupRecord[];
  readonly togglePin: (list: ListRecord) => void;
  readonly fileInto: (listId: string, groupId: string | null) => void;
  readonly openMenu: (event: MouseEvent, entries: readonly MenuEntry[], label: string) => void;
  readonly onNewList: (groupId: string | null) => void;
  readonly onEditGroup: (group: GroupRecord) => void;
}

function listEntries(actions: RailActions, list: ListRecord): MenuEntry[] {
  const pinned = actions.pins.has(list.id);
  const pin: MenuEntry = { id: 'pin', label: pinned ? t('lists.rail.unpin') : t('lists.rail.pin'), icon: pinned ? 'pin-off' : 'pin', run: () => actions.togglePin(list) };
  if (!actions.myGroups.length) return [pin];
  return [
    pin,
    {
      id: 'file',
      label: t('lists.rail.fileInto'),
      icon: 'folder',
      items: [
        { id: 'none', label: t('lists.settings.noGroup'), checked: !list.groupId, run: () => actions.fileInto(list.id, null) },
        ...actions.myGroups.map((group) => ({ id: group.id, label: group.name, checked: list.groupId === group.id, run: () => actions.fileInto(list.id, group.id) })),
      ],
    },
  ];
}

function groupEntries(actions: RailActions, group: GroupRecord): MenuEntry[] {
  const entries: MenuEntry[] = [
    { id: 'new', label: t('lists.rail.newInGroup'), icon: 'plus', run: () => actions.onNewList(group.id) },
    { id: 'edit', label: group.mine ? t('lists.group.settings') : t('lists.group.details'), icon: group.mine ? 'pencil' : 'info', run: () => actions.onEditGroup(group) },
  ];
  if (!group.mine) return entries;
  const remove = async () => {
    const ok = await confirmDialog({ title: t('lists.group.removeTitle', { name: group.name }), body: t('lists.group.removeBody'), confirmLabel: t('lists.group.remove'), danger: true });
    if (ok) removeGroup(group.id);
  };
  return [...entries, { kind: 'separator' }, { id: 'remove', label: t('lists.group.remove'), icon: 'trash', danger: true, run: remove }];
}

function ListRow({ list, selected, actions }: Readonly<{ list: ListRecord; selected: boolean; actions: RailActions }>) {
  const label = progressLabel(list.progress, list.itemCount);
  const unseen = unreadCounts.value.lists.get(list.id) ?? 0;
  const mentioned = lineMentions.value.some((mention) => mention.listId === list.id);
  return (
    <li>
      <a
        class="lists-rail-row"
        href={`/lists?id=${encodeURIComponent(list.id)}`}
        aria-current={selected ? 'page' : undefined}
        data-unread={unseen ? '' : undefined}
        data-mentioned={mentioned ? '' : undefined}
        draggable
        onDragStart={(event: TargetedDragEvent<HTMLAnchorElement>) => {
          beginDrag({ kind: 'list', id: list.id, slug: list.slug, title: list.title || t('lists.untitled') }, event);
        }}
        onDragEnd={() => endDrag()}
        onContextMenu={(event) => actions.openMenu(event, listEntries(actions, list), list.title)}
      >
        <span class="lists-rail-icon" aria-hidden="true">
          <Icon name={listIcon(list)} size={16} />
        </span>
        <span class="min-w-0 flex-1">
          <span class="lists-rail-title">
            {actions.pins.has(list.id) ? <Icon name="pin" size={12} /> : null}
            {list.title || t('lists.untitled')}
          </span>
          <span class="lists-rail-sub">
            {label}
            {list.nextDue ? <span data-tone={isOverdue(list.nextDue, false) ? 'error' : undefined}> · {t('lists.rail.due', { when: whenLabel(list.nextDue) })}</span> : null}
            {list.mine ? '' : ` · ${list.organizer}`}
          </span>
        </span>
        {mentioned ? <span class="lists-mention-dot" role="img" aria-label={t('lists.mention.list')} title={t('lists.mention.list')} /> : null}
        {unseen ? (
          <span class="lists-rail-pill" role="img" aria-label={t('lists.who.unseen', { count: unseen })}>
            {unseen > 99 ? '99+' : unseen}
          </span>
        ) : null}
        {list.progress.total > 0 ? <span class="lists-ring" style={{ '--done': String(list.progress.done / list.progress.total) }} role="img" aria-label={label} /> : null}
      </a>
    </li>
  );
}

interface SectionProps {
  readonly group: GroupRecord | null;
  readonly lists: readonly ListRecord[];
  /** Show a heading (there are groups). */
  readonly titled: boolean;
  readonly selected: string | null;
  readonly actions: RailActions;
}

function Section({ group, lists, titled, selected, actions }: Readonly<SectionProps>) {
  const [closed, setClosed] = useState(false);
  const [dropping, setDropping] = useState(false);
  // Lists can be dropped on your own groups and on "Other lists".
  const target = group === null || group.mine;
  const drop = {
    onDragOver: (event: TargetedDragEvent<HTMLElement>) => {
      if (!target || dragGesture.value?.kind !== 'list') return;
      event.preventDefault();
      setDropping(true);
    },
    onDragLeave: () => setDropping(false),
    onDrop: (event: TargetedDragEvent<HTMLElement>) => {
      event.preventDefault();
      setDropping(false);
      const dragged = dragGesture.value;
      const id = dragged?.kind === 'list' ? dragged.id : event.dataTransfer?.getData(DRAG_TYPE);
      if (id) actions.fileInto(id, group?.id ?? null);
    },
  };
  return (
    <section class="lists-rail-section" data-drop={dropping ? '' : undefined} aria-label={group?.name ?? t('lists.rail.ungrouped')} {...drop}>
      {titled ? (
        <h3 class="lists-rail-head">
          <button type="button" class="lists-rail-fold" aria-expanded={!closed} onClick={() => setClosed(!closed)}>
            <Icon name={closed ? 'chevron-right' : 'chevron-down'} size={14} />
            <Icon name={group ? 'folder' : 'list-checks'} size={14} />
            <span class="truncate">{group ? group.name : t('lists.rail.ungrouped')}</span>
            <span class="lists-rail-count">{lists.length}</span>
            {group?.participants.length ? <Icon name="users" size={12} /> : null}
          </button>
          {group ? <MenuButton entries={groupEntries(actions, group)} label={t('lists.group.actions', { name: group.name })} icon="more" variant="ghost" size="xs" /> : null}
        </h3>
      ) : null}
      <SectionRows closed={closed} lists={lists} selected={selected} actions={actions} />
    </section>
  );
}

function SectionRows({ closed, lists, selected, actions }: Readonly<{ closed: boolean; lists: readonly ListRecord[]; selected: string | null; actions: RailActions }>) {
  if (closed) return null;
  if (!lists.length) return <p class="lists-quiet">{t('lists.rail.emptyGroup')}</p>;
  return (
    <ul class="lists-rail-rows">
      {lists.map((list) => (
        <ListRow key={list.id} list={list} selected={list.id === selected} actions={actions} />
      ))}
    </ul>
  );
}

export function Rail({ index, selected, onNewList, onEditGroup }: Readonly<RailProps>) {
  // Templates (Planner) are offered under New from template, not listed here.
  const lists = index.lists.filter((list) => !list.isTemplate);
  const [text, setText] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [tag, setTag] = useState<string | null>(null);
  const [pinned, setPinned] = useSetting<readonly string[] | undefined>(PINNED);
  const menu = useContextMenu();
  // Lists someone mentioned you in get a dot (kept current while the rail shows).
  useLineMentions();
  // The counts are kept fresh by the section's always-on part (AlwaysOn.tsx); ask once more on showing.
  useEffect(() => {
    void refreshUnread();
  }, []);

  if (index.status !== 'ready' && !lists.length) {
    return (
      <nav class="lists-rail" aria-label={t('lists.rail.label')} aria-busy={index.status === 'loading' ? 'true' : undefined}>
        {index.status === 'error' ? <ErrorState title={t('lists.error.load')} onRetry={index.refresh} /> : <Skeleton lines={8} />}
      </nav>
    );
  }

  const pins = new Set(pinned ?? []);
  const actions: RailActions = {
    pins,
    myGroups: index.groups.filter((group) => group.mine),
    togglePin: (list) => {
      const next = pins.has(list.id) ? [...pins].filter((id) => id !== list.id) : [...pins, list.id];
      // Pins of lists that are gone are dropped as the next pin is saved.
      setPinned(next.filter((id) => lists.some((entry) => entry.id === id)));
    },
    fileInto: (id, groupId) => {
      const list = lists.find((entry) => entry.id === id);
      if (list && (list.groupId ?? null) !== groupId) updateList(id, { groupId }, t('lists.change.file'));
    },
    openMenu: (event, entries, label) => {
      event.preventDefault();
      menu.openAt({ x: event.clientX, y: event.clientY }, entries, label);
    },
    onNewList,
    onEditGroup,
  };
  const searching = text.trim() !== '' || filter !== 'all' || tag !== null;
  const shown = lists.filter((list) => filterOf(filter, list) && listMatches(list, text) && (!tag || list.tags.some((entry) => entry.name === tag)));
  const sections = groupLists(
    shown.filter((list) => !pins.has(list.id)),
    index.groups,
  ).filter(({ group, lists }) => (group ? !searching || lists.length > 0 : lists.length > 0 || !index.groups.length));
  const pinnedLists = shown.filter((list) => pins.has(list.id));

  return (
    <nav class="lists-rail" aria-label={t('lists.rail.label')}>
      <div class="lists-rail-top">
        <SearchField label={t('lists.rail.search')} hideLabel placeholder={t('lists.rail.search')} value={text} onValue={setText} size="sm" />
        <div class="lists-rail-filters" role="group" aria-label={t('lists.rail.filters')}>
          {FILTERS.map((value) => (
            <Chip key={value} label={t(`lists.rail.filter.${value}`)} size="sm" selected={filter === value} onClick={() => setFilter(value)} />
          ))}
          {allTags(lists).map((entry) => (
            <Chip key={entry.name} label={`#${entry.label || entry.name}`} size="sm" selected={tag === entry.name} onClick={() => setTag(tag === entry.name ? null : entry.name)} />
          ))}
        </div>
      </div>
      {index.pendingTitles.length ? (
        <ul class="lists-rail-rows">
          {index.pendingTitles.map((title, at) => (
            <li key={`pending-${at}`} class="lists-rail-row" aria-busy="true">
              <Spinner size="xs" />
              <span class="lists-rail-title">{title}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {pinnedLists.length ? (
        <section class="lists-rail-section" aria-label={t('lists.rail.pinned')}>
          <h3 class="lists-rail-head">
            <Icon name="pin" size={14} />
            <span class="flex-1">{t('lists.rail.pinned')}</span>
          </h3>
          <SectionRows closed={false} lists={pinnedLists} selected={selected} actions={actions} />
        </section>
      ) : null}
      {sections.map(({ group, lists }) => (
        <Section key={group?.id ?? 'rest'} group={group} lists={lists} titled={index.groups.length > 0} selected={selected} actions={actions} />
      ))}
      <RailFoot index={index} shown={shown.length} onNewList={onNewList} onEditGroup={onEditGroup} />
      {menu.element}
    </nav>
  );
}

function RailFoot({ index, shown, onNewList, onEditGroup }: Readonly<{ index: IndexState; shown: number; onNewList: (groupId: string | null) => void; onEditGroup: (group: GroupRecord | null) => void }>) {
  return (
    <>
      {!index.lists.some((list) => !list.isTemplate) && !index.pendingTitles.length ? (
        <EmptyState
          icon="list-checks"
          title={t('lists.empty.title')}
          body={t('lists.empty.body')}
          action={
            <Button variant="primary" icon="plus" onClick={() => onNewList(null)}>
              {t('lists.new.title')}
            </Button>
          }
        />
      ) : null}
      {index.lists.some((list) => !list.isTemplate) && !shown ? <p class="lists-quiet">{t('lists.rail.noMatch')}</p> : null}
      <div class="lists-rail-foot">
        <Button size="sm" variant="ghost" icon="folder" onClick={() => onEditGroup(null)}>
          {t('lists.group.new')}
        </Button>
        <IconButton icon="refresh" label={t('lists.refresh')} size="sm" variant="ghost" onClick={index.refresh} />
      </div>
    </>
  );
}
