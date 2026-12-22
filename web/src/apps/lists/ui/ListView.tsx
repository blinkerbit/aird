// One list: its header (name, who has it, progress, tools), the "since you
// last looked" line when others changed it, and its outline. Opening it reads
// the mentions of you in its lines (their dots stay while it is open).
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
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
import { copyReference } from '@lib/refs';
import type { ListView as ListViewName } from '@lib/planner/types';
import { navigate, t, useSetting } from '@shell';
import type { Removed } from '../data/activity';
import { progressLabel } from '../data/format';
import type { GroupRecord, ItemRecord, ListRecord } from '../data/model';
import { chatsOf, HIDE_DONE, newItemId, progress, soloPeople, toMarkdown } from '../data/model';
import { readListMentions, useLineMentions } from '../data/mentions';
import { changeItems, createList, flushText, isSealedList, refusal, removeList, updateList, useListRecord, useOutline } from '../data/store';
import { plannerOn } from '../data/tasks';
import { personOf } from '../data/who';
import { registerListsIcons } from '../icons';
import { Board } from './views/Board';
import { Timeline } from './views/Timeline';
import { useListView, ViewSwitch } from './views/ViewSwitch';
import { WorkloadView } from './views/Workload';
import { ListBadge, ListLocked } from '../e2ee/ui';
import type { ActivityGroup } from '../data/who';
import { restoreDepth } from '../data/who';
import { chatName } from '../e2ee/chat';
import { ChatShare } from './ChatShare';
import { ItemDialog } from './ItemDialog';
import { ListDialog } from './ListDialog';
import { Outline } from './Outline';
import { ActivityPanel, type PanelData } from './who/ActivityPanel';
import { Folding, SinceLine } from './who/SinceLine';
import type { Place } from './who/state';
import { keepPlace, placeIn, usePassed, useWho } from './who/state';
import { whoPeople, whoView } from './who/view';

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

/** Put a removed item back where it was, with a new id (the usual create). */
function restore(list: ListRecord, items: readonly ItemRecord[], removed: Removed): void {
  const { item } = removed;
  const above = [...items].reverse().find((entry) => entry.order < item.order);
  changeItems(list.id, {
    create: {
      [newItemId()]: {
        // Its references come back without telling anyone again.
        quiet: true,
        text: item.text,
        kind: item.kind,
        done: item.done,
        depth: restoreDepth(item.depth, above),
        order: item.order,
        notes: item.notes,
        labels: item.labels,
      },
    },
    label: t('lists.change.restore'),
  });
}

interface BodyProps {
  readonly list: ListRecord;
  readonly items: readonly ItemRecord[];
  readonly stale: boolean;
  readonly note: string | null;
  readonly groups: readonly GroupRecord[];
  readonly me: string;
}

/** The view this person picked for the list (Planner), but the outline while a line is asked for (?note=), until another is picked. */
function useShownView(list: ListRecord, note: string | null): readonly [boolean, ListViewName, (next: ListViewName) => void] {
  const planner = plannerOn();
  if (planner) registerListsIcons();
  const [chosenView, setChosenView] = useListView(list);
  const [toNote, setToNote] = useState(note !== null);
  useEffect(() => setToNote(note !== null), [note]);
  const setView = (next: ListViewName) => {
    setToNote(false);
    setChosenView(next);
  };
  return [planner, planner && !toNote ? chosenView : 'outline', setView];
}

function ListBody({ list, items, stale, note, groups, me }: Readonly<BodyProps>) {
  const [planner, view, setView] = useShownView(list, note);
  const [showActivity, setShowActivity] = useState(false);
  const [hidden, setHidden] = useSetting<Readonly<Record<string, boolean>> | undefined>(HIDE_DONE);
  const hideDone = Boolean(hidden?.[list.id]);
  const [finding, setFinding] = useState(false);
  const [find, setFind] = useState('');
  const [label, setLabel] = useState<string | null>(null);
  const [details, setDetails] = useState<string | null>(null);
  const [settings, setSettings] = useState(false);
  const [share, setShare] = useState(false);
  const detailItem = details ? (items.find((item) => item.id === details) ?? null) : null;
  // Lines someone mentioned you in: read once seen here, dotted while the list stays open.
  const mentions = useLineMentions();
  const [mentioned, setMentioned] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const read = readListMentions(list.id);
    if (read.size) setMentioned((was) => new Set([...was, ...read]));
  }, [list.id, mentions]);

  // Who changed what since you last looked, and live while you watch.
  const who = useWho(list.id, me);
  const [onlyChanges, setOnlyChanges] = useState(false);
  const [folded, setFolded] = useState(false);
  const [restored, setRestored] = useState<ReadonlySet<string>>(new Set());
  const [jump, setJump] = useState<{ readonly id: string; readonly seq: number } | null>(null);
  const body = useRef<HTMLElement>(null);
  const place = useRef<Place | null>(null);
  const people = useMemo(() => whoPeople(who), [who.opened, who.latest]);
  const whoRows = useMemo(() => whoView(who, items, restored, people), [who.opened, who.latest, who.calm, who.live, who.settled, items, restored, people]);
  const lineOpen = Boolean(who.opened && who.opened.changes > 0 && !who.calm && !folded);
  // Not while showing only changes: folding then would drop the reader back into the whole list.
  usePassed(body, lineOpen && !onlyChanges, whoRows.key, () => setFolded(true));

  /** Turn Show only changes off, keeping the reader's place (unless a jump is about to move it anyway). */
  const showAll = (keep = true) => {
    if (!onlyChanges) return;
    place.current = keep ? placeIn(body.current) : null;
    setOnlyChanges(false);
  };
  useLayoutEffect(() => {
    if (onlyChanges || !place.current) return;
    keepPlace(body.current, place.current);
    place.current = null;
  }, [onlyChanges]);
  const markSeen = () => {
    showAll();
    void who.markSeenNow().catch(() => undefined);
  };
  const onRestore = (removed: Removed) => {
    restore(list, items, removed);
    setRestored(new Set([...restored, removed.itemId]));
  };

  // The Activity panel (drawn by the shell) shows this list while it is open.
  const jumpTo = (group: ActivityGroup) => {
    const here = group.itemIds.filter((id) => items.some((item) => item.id === id));
    const first = here[0];
    if (!first) return;
    if (onlyChanges && here.some((id) => !whoRows.changed.has(id))) showAll(false);
    setJump({ id: first, seq: (jump?.seq ?? 0) + 1 });
    who.wash(here, group.by, false);
  };
  const panelData: PanelData = {
    activity: who.latest,
    failed: who.latest === null && who.failed,
    people,
    onJump: jumpTo,
    onRetry: who.reload,
  };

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
    <div class="lists-view-wrap" data-activity={showActivity ? '' : undefined}>
    <article ref={body} class="lists-view" aria-labelledby={`list-${list.id}`}>
      <ListHeader list={list} items={items} planner={planner}>
        <IconButton icon="history" label={t('lists.who.activity')} size="sm" variant="ghost" pressed={showActivity} onClick={() => setShowActivity((on) => !on)} />
        <IconButton icon="search" label={t('lists.find.label')} size="sm" variant="ghost" pressed={finding} onClick={toggleFind} />
        <IconButton icon={hideDone ? 'eye' : 'eye-off'} label={hideDone ? t('lists.showDone') : t('lists.hideDone')} size="sm" variant="ghost" pressed={hideDone} onClick={toggleHide} />
        {list.mine ? <IconButton icon="user-plus" label={t('lists.share')} size="sm" variant="ghost" onClick={() => setSettings(true)} /> : null}
        <MenuButton entries={listMenu(list, items, { settings: () => setSettings(true), chat: () => setShare(true) }, planner)} label={t('lists.more')} icon="more" variant="ghost" size="sm" />
      </ListHeader>
      {planner ? <ViewSwitch list={list} value={view} onChange={setView} /> : null}
      {who.opened ? (
        <Folding open={lineOpen}>
          <SinceLine activity={who.opened} people={whoRows.people} onlyChanges={onlyChanges} onOnlyChanges={() => (onlyChanges ? showAll() : setOnlyChanges(true))} onMarkSeen={markSeen} />
        </Folding>
      ) : null}
      {finding ? <FindBar items={items} find={find} label={label} onFind={setFind} onLabel={setLabel} /> : null}
      <ListLocked list={list} />
      {list.notes ? <p class="lists-notes">{list.notes}</p> : null}
      {stale ? (
        <p class="lists-quiet" role="status">
          {t('lists.stale')}
        </p>
      ) : null}
      {view === 'outline' ? (
        <Outline
          list={list}
          items={items}
          me={me}
          hideDone={hideDone}
          find={find}
          label={label}
          target={note}
          onDetails={setDetails}
          who={whoRows}
          onlyChanges={onlyChanges}
          onRestore={onRestore}
          jump={jump}
          mentioned={mentioned}
        />
      ) : (
        <OtherView view={view} list={list} items={items} me={me} onDetails={setDetails} nameOf={(username) => personOf(people, username).name || username} />
      )}
      <ItemDialog list={list} item={detailItem} items={items} me={me} onClose={() => setDetails(null)} />
      <ListDialog open={settings} list={list} groups={groups} me={me} onClose={() => setSettings(false)} />
      <ChatShare open={share} listId={list.id} title={list.title} onClose={() => setShare(false)} />
    </article>
    {showActivity ? <ActivityPanel data={panelData} onClose={() => setShowActivity(false)} /> : null}
    </div>
  );
}

/** Board, Timeline or Workload (Planner). */
function OtherView({ view, ...props }: Readonly<{ view: 'board' | 'timeline' | 'workload'; list: ListRecord; items: readonly ItemRecord[]; me: string; onDetails: (id: string) => void; nameOf: (username: string) => string }>) {
  if (view === 'board') return <Board {...props} />;
  if (view === 'timeline') return <Timeline {...props} />;
  return <WorkloadView {...props} />;
}

/** Who has the list: its owner, everyone, or the chats it's shared in and the people invited one by one ("Family group chat · LSVK"). */
function whoHasIt(list: ListRecord): string {
  if (!list.mine) return t('lists.meta.from', { owner: list.organizer });
  if (list.visibility === 'public') return t('lists.meta.public');
  const chats = chatsOf(list);
  if (!chats.length) return list.participants.length ? t('lists.meta.sharedByYou', { count: list.participants.length }) : t('lists.meta.onlyYou');
  const parts = chats
    .filter((chat) => chat.mine)
    .map((chat) => {
      // An end-to-end group's name opens here ("A group chat" until it does).
      const name = chatName(chat.conversationId, chat.title, chat.sealedTitle) || t('lists.chat.untitled');
      if (chat.sealedTitle && name === t('lists.e2ee.aGroup')) return t('lists.meta.sealedGroupChat');
      return chat.kind === 'group' ? t('lists.meta.groupChat', { name }) : t('lists.meta.directChat', { name });
    });
  const elsewhere = chats.filter((chat) => !chat.mine).length;
  if (elsewhere) parts.push(t('lists.meta.otherChats', { count: elsewhere }));
  const solo = soloPeople(list.participants, chats);
  if (solo.length) parts.push(solo.length <= 2 ? solo.join(', ') : t('lists.meta.people', { count: solo.length }));
  return parts.join(' · ');
}

/** The list's name (double-click or the pencil renames it), who has it, progress and tags; `children` are the tools. */
function ListHeader({ list, items, planner, children }: Readonly<{ list: ListRecord; items: readonly ItemRecord[]; planner: boolean; children: ComponentChildren }>) {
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
        <ListBadge list={list} onMakePrivate={() => updateList(list.id, { visibility: 'private' }).done.then(() => undefined)} />
        {planner && isSealedList(list.id) ? <p class="lists-e2ee-calendar text-xs text-fg-muted">{t(list.hideCalendarTitles ? 'lists.e2ee.calendarHidden' : 'lists.e2ee.calendarTitles')}</p> : null}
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

/** A copy of the list, yours and private: its lines with their references (nobody is notified), not its people. */
export async function duplicateList(list: ListRecord): Promise<string | null> {
  flushText(list.id);
  try {
    const outcome = await createList({ title: t('lists.duplicate.title', { title: list.title || t('lists.untitled') }), copyOf: list.id, kind: list.kind, notes: list.notes, visibility: 'private' }).done;
    const id = outcome.created['list'] ?? null;
    toast({ message: t('lists.duplicate.done'), tone: 'success' });
    if (id) navigate(`/lists?id=${encodeURIComponent(id)}`);
    return id;
  } catch (failure) {
    toast({ message: refusal(failure), tone: 'error' });
    return null;
  }
}

function copyMention(list: ListRecord): void {
  void copyReference({ kind: 'list', name: list.slug.toLowerCase() }, list.title).then(
    () => toast({ message: t('lists.copied.mention'), tone: 'success' }),
    () => undefined,
  );
}

/** A copy of the list kept as a template (offered under New from template; not in the rail). */
export async function saveAsTemplate(list: ListRecord): Promise<void> {
  flushText(list.id);
  try {
    await createList({ title: list.title || t('lists.untitled'), copyOf: list.id, kind: list.kind, notes: list.notes, visibility: 'private', isTemplate: true, ...(list.view ? { view: list.view } : {}) }).done;
    toast({ message: t('lists.template.saved'), tone: 'success' });
  } catch (failure) {
    toast({ message: refusal(failure), tone: 'error' });
  }
}

function listMenu(list: ListRecord, items: readonly ItemRecord[], open: { readonly settings: () => void; readonly chat: () => void }, planner = false): MenuEntry[] {
  const link = `${location.origin}/lists?id=${encodeURIComponent(list.id)}`;
  const markdown = () => toMarkdown(list.title, list.notes, items);
  const chat: MenuEntry[] = list.mayShare ? [{ id: 'chat', label: t('lists.chat.title'), icon: 'message', run: open.chat }] : [];
  const mention: MenuEntry[] = list.slug ? [{ id: 'mention', label: t('lists.copyMention'), icon: 'at-sign', run: () => copyMention(list) }] : [];
  return [
    { id: 'settings', label: list.mine ? t('lists.settings.title') : t('lists.settings.details'), icon: 'settings', run: open.settings },
    ...chat,
    { id: 'copy', label: t('lists.copyLink'), icon: 'link', run: () => copy(link) },
    ...mention,
    { id: 'duplicate', label: t('lists.duplicate.label'), icon: 'copy', run: () => void duplicateList(list) },
    ...(planner ? [{ id: 'template', label: t('lists.template.save'), icon: 'layout-template', run: () => void saveAsTemplate(list) } satisfies MenuEntry] : []),
    { id: 'preview', label: t('lists.preview'), icon: 'external-link', run: () => window.open(`/lists/${encodeURIComponent(list.id)}/preview`, '_blank', 'noopener') },
    { kind: 'separator' },
    { id: 'markdown', label: t('lists.export.download'), icon: 'download', run: () => download(`${list.title || 'list'}.md`, markdown()) },
    { id: 'markdownCopy', label: t('lists.export.copy'), icon: 'copy', run: () => copy(markdown()) },
    { kind: 'separator' },
    { id: 'remove', label: list.mine ? t('lists.delete.confirm') : t('lists.leave.confirm'), icon: list.mine ? 'trash' : 'log-out', danger: true, run: () => remove(list) },
  ];
}
