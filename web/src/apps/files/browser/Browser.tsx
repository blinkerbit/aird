// A folder's contents (or the starred entries): path bar, toolbar, the
// selection bar, then the entries as a list or a grid, with every state a
// folder can be in (loading, empty, nothing matching, gone, not allowed,
// failed, or an old copy while the server can't be reached).
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import { setSelection } from '@actions';
import { Button, IconButton } from '@kit/button';
import { DropHint, useFileDrop } from '@kit/drop';
import { useBreakpoint } from '@kit/layout';
import { createSelection, VirtualList, type RowState, type Selection } from '@kit/list';
import { useContextMenu, type MenuEntry, type MenuItem } from '@kit/menu';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { Chip } from '@kit/chip';
import { parentPath } from '@lib/files';
import { t } from '@lib/i18n';
import { navigate, useSetting } from '@shell';
import { showInfo } from '../dialogs';
import { favorites, loadFavorites } from '../data/favorites';
import { folderState, foldersVersion, entryAt, loadFolder, visibleEntries } from '../data/folders';
import { filterFromQuery, filterToQuery, isFiltering, passes, type TypeFilter } from '../data/kinds';
import { folderLabel } from '../data/ops';
import { allowed, entryUrl, folderUrl, refOf, writableAt } from '../data/refs';
import { nextSort, parseSort, sortEntries, sortSetting, type SortKey, type SortOrder } from '../data/sort';
import { fileTags, shownTags, type TagsState } from '../data/tags';
import { baseName, type FileEntry, type Folder } from '../data/types';
import { startUploads } from '../uploads';
import { Crumbs } from './Crumbs';
import { dragSource, dropOver, dropTarget } from './dnd';
import { EntryGrid } from './EntryGrid';
import { entryMenu, folderMenu } from './menus';
import { EntryRow, EntryTile } from './rows';
import { SelectionBar } from './SelectionBar';
import { Toolbar, type View } from './Toolbar';
import { VaultDoor } from '../vault/Door';

export interface BrowserProps {
  /** The folder shown ('' the top). Ignored for the starred view. */
  readonly folder: string;
  readonly starred: boolean;
  readonly query: Readonly<Record<string, string | undefined>>;
}

/** What the list shows and how it is doing. */
interface Source {
  readonly status: 'loading' | 'ready' | 'failed' | 'missing' | 'forbidden';
  readonly entries: readonly FileEntry[];
  readonly folder: Folder | null;
  /** The server couldn't be reached on the last refresh: this is the copy from before. */
  readonly stale: boolean;
  readonly error: string;
  readonly retry: () => void;
}

/** A second open within this long is a double click's second half: ignored. */
const OPEN_GUARD_MS = 600;
/** A tap held this long was a long press (the menu opened): not a tap. */
const LONG_PRESS_MS = 450;
/** Starred entries whose folders are read to show them; more are listed by path only. */
const STARRED_FOLDERS = 40;

function useFolderSource(folder: string): Source {
  const state = folderState(folder).value;
  useEffect(() => {
    loadFolder(folder).catch(() => undefined);
  }, [folder]);
  return {
    status: state.status,
    entries: visibleEntries(state, folder),
    folder: state.folder,
    stale: state.status === 'ready' && state.error !== '',
    error: state.error,
    retry: () => {
      loadFolder(folder, true).catch(() => undefined);
    },
  };
}

/** A starred path as its folder lists it, or a stand-in until that folder is read. */
function starredEntry(path: string): FileEntry | null {
  return entryAt(path);
}

function useStarredSource(): Source {
  const state = favorites.value;
  // Re-read when any folder changes, so entries appear as their folders load.
  const version = foldersVersion.value;
  useEffect(() => {
    loadFavorites(true).catch(() => undefined);
  }, []);
  useEffect(() => {
    const parents = [...new Set(state.paths.map(parentPath))].slice(0, STARRED_FOLDERS);
    for (const parent of parents) loadFolder(parent).catch(() => undefined);
  }, [state.paths]);
  const entries = useMemo(() => state.paths.map(starredEntry).filter((entry): entry is FileEntry => entry !== null), [state.paths, version]);
  const status = state.status === 'idle' ? 'loading' : state.status;
  return {
    status,
    entries,
    folder: null,
    stale: false,
    error: '',
    retry: () => {
      loadFavorites(true).catch(() => undefined);
    },
  };
}

function matches(entry: FileEntry, filter: TypeFilter, tag: string, name: string, tags: TagsState): boolean {
  if (!passes(filter, entry)) return false;
  if (tag && !shownTags(entry, null, tags).some((shown) => shown.name === tag)) return false;
  return !name || entry.name.toLowerCase().includes(name);
}

/** Change the query (filters) without a new history entry. */
function setQuery(changes: Readonly<Record<string, string | undefined>>, query: BrowserProps['query']): void {
  const next = new URLSearchParams();
  for (const [key, value] of Object.entries({ ...query, ...changes })) if (value) next.set(key, value);
  const text = next.toString();
  const search = text ? `?${text}` : '';
  navigate(globalThis.location.pathname + search, { replace: true });
}

/** The sorted column's heading says which way; the others are just their name. */
function sortedLabel(label: string, active: boolean, descending: boolean): string | undefined {
  if (!active) return undefined;
  return descending ? t('files.col.sortedDown', { column: label }) : t('files.col.sortedUp', { column: label });
}

/**
 * A column heading that sorts by it. The list is a listbox, not a table, so the
 * headings are plain buttons: pressed for the column sorted by, whose
 * name says the direction.
 */
function HeaderCell({ label, sortKey, order, onSort, class: className }: Readonly<{ label: string; sortKey: SortKey; order: SortOrder; onSort: (key: SortKey) => void; class: string }>) {
  const active = order.key === sortKey;
  return (
    <span class={className}>
      <button type="button" class={`files-head-btn${active ? ' files-head-active' : ''}`} aria-pressed={active} aria-label={sortedLabel(label, active, order.descending)} onClick={() => onSort(sortKey)}>
        {label}
        <span class="files-head-arrow" aria-hidden="true">
          {active && order.descending ? '▼' : '▲'}
        </span>
      </button>
    </span>
  );
}

function ListHeader({ order, onSort, allTicked, someTicked, onTickAll }: Readonly<{ order: SortOrder; onSort: (key: SortKey) => void; allTicked: boolean; someTicked: boolean; onTickAll: () => void }>) {
  return (
    <div class="files-head" role="group" aria-label={t('files.sort.label')}>
      <span class="files-head-check">
        <input
          type="checkbox"
          class="checkbox checkbox-xs"
          aria-label={t('files.selection.allLabel')}
          checked={allTicked}
          ref={(el) => {
            if (el) el.indeterminate = someTicked && !allTicked;
          }}
          onChange={onTickAll}
        />
      </span>
      <HeaderCell label={t('files.col.name')} sortKey="name" order={order} onSort={onSort} class="files-head-name" />
      <HeaderCell label={t('files.col.size')} sortKey="size" order={order} onSort={onSort} class="files-col-size" />
      <HeaderCell label={t('files.col.modified')} sortKey="modified" order={order} onSort={onSort} class="files-col-date" />
      <span class="files-head-more" aria-hidden="true" />
    </div>
  );
}

interface EmptyProps {
  readonly source: Source;
  readonly starred: boolean;
  readonly folder: string;
  readonly filtering: boolean;
  readonly total: number;
  readonly hidden: number;
  /** A tag filter waits for the person's tag list. */
  readonly waiting: boolean;
  readonly onClear: () => void;
  readonly onShowHidden: () => void;
}

/** Why there is nothing to show, and the way on. */
function Nothing({ source, starred, folder, filtering, total, hidden, waiting, onClear, onShowHidden }: Readonly<EmptyProps>) {
  if (source.status === 'loading' || waiting) return <Skeleton lines={8} avatar class="files-skeleton" />;
  if (source.status === 'missing')
    return (
      <EmptyState
        icon="folder"
        title={t('files.state.missing')}
        body={t('files.state.missingBody')}
        action={
          <Button size="sm" onClick={() => navigate(folderUrl(parentPath(folder)))}>
            {t('files.state.goUp', { folder: folderLabel(parentPath(folder)) })}
          </Button>
        }
      />
    );
  if (source.status === 'forbidden') return <EmptyState icon="lock" title={t('files.state.forbidden')} body={t('files.state.forbiddenBody')} />;
  if (source.status === 'failed') return <ErrorState title={t('files.state.failed')} body={source.error || t('files.state.failedBody')} onRetry={source.retry} />;
  if (filtering && total > 0)
    return (
      <EmptyState
        icon="filter"
        title={t('files.state.noMatch')}
        body={t('files.state.noMatchBody', { count: total })}
        action={
          <Button size="sm" onClick={onClear}>
            {t('files.filter.clearAll')}
          </Button>
        }
      />
    );
  if (starred) return <EmptyState icon="star" title={t('files.state.noStars')} body={t('files.state.noStarsBody')} />;
  if (hidden > 0)
    return (
      <EmptyState
        icon="eye-off"
        title={t('files.state.onlyHidden', { count: hidden })}
        action={
          <Button size="sm" onClick={onShowHidden}>
            {t('files.toolbar.showHidden')}
          </Button>
        }
      />
    );
  const ways = folderMenu(new Set(['files.upload', 'files.new-folder'])).filter((way): way is MenuItem => way.kind !== 'separator' && way.kind !== 'heading');
  const buttons = ways.map((way) => (
    <Button key={way.id} size="sm" variant={way.id === 'files.upload' ? 'primary' : 'secondary'} icon={way.icon} onClick={() => way.run?.()}>
      {way.label}
    </Button>
  ));
  return (
    <EmptyState
      icon="folder-open"
      title={t('files.state.empty')}
      body={ways.length ? t('files.state.emptyBody') : undefined}
      action={ways.length ? <span class="files-empty-actions">{buttons}</span> : undefined}
    />
  );
}

export function Browser(props: Readonly<BrowserProps>) {
  return props.starred ? <StarredBrowser {...props} /> : <FolderBrowser {...props} />;
}

function FolderBrowser(props: Readonly<BrowserProps>) {
  const source = useFolderSource(props.folder);
  return <BrowserView {...props} source={source} />;
}

function StarredBrowser(props: Readonly<BrowserProps>) {
  const source = useStarredSource();
  return <BrowserView {...props} source={source} />;
}

/** The filters in force, with a way to drop each and all. */
function FilterBar({ tag, filter, shown, total, onTag, onFilter, onClear }: Readonly<{ tag: string; filter: TypeFilter; shown: number; total: number; onTag: (tag: string) => void; onFilter: (filter: TypeFilter) => void; onClear: () => void }>) {
  return (
    <div class="files-filters" aria-live="polite">
      {tag ? <Chip label={t('files.filter.tagged', { tag })} icon="tag" size="sm" onRemove={() => onTag('')} /> : null}
      {isFiltering(filter) ? <Chip label={t('files.filter.typeCount', { count: filter.categories.length + filter.extensions.length })} icon="filter" size="sm" onRemove={() => onFilter({ categories: [], extensions: [] })} /> : null}
      <span class="files-filters-count">{t('files.filter.shown', { shown, total })}</span>
      <Button size="xs" variant="link" onClick={onClear}>
        {t('files.filter.clearAll')}
      </Button>
    </div>
  );
}

function Foot({ count, hidden, onShowHidden, onRefresh, busy }: Readonly<{ count: number; hidden: number; onShowHidden: () => void; onRefresh: (() => void) | null; busy: boolean }>) {
  return (
    <footer class="files-foot">
      <span>{t('files.foot.count', { count })}</span>
      {hidden > 0 ? (
        <Button size="xs" variant="link" onClick={onShowHidden}>
          {t('files.foot.hidden', { count: hidden })}
        </Button>
      ) : null}
      {onRefresh ? <IconButton icon="refresh" size="xs" label={t('files.action.refresh')} busy={busy} onClick={onRefresh} /> : null}
    </footer>
  );
}

/** The folder's own entry, for "Folder details" (the top has none in any listing). */
function folderEntry(folder: string, count: number): FileEntry {
  return entryAt(folder) ?? { path: folder, name: baseName(folder) || t('files.home'), isDir: true, size: 0, childCount: count, modified: 0, shared: false, tags: [] };
}

/** The toolbar's More menu additions: Starred and Folder details, or the way back from Starred. */
function extraMenu(starred: boolean, folder: string, count: number): MenuEntry[] {
  if (starred) return [{ id: 'home', label: t('files.home'), icon: 'home', run: () => navigate(folderUrl('')) }];
  const items: MenuEntry[] = [{ id: 'starred', label: t('files.starred.open'), icon: 'star', run: () => navigate(`${folderUrl('')}?starred=1`) }];
  if (folder) items.push({ id: 'info', label: t('files.toolbar.folderInfo'), icon: 'info', run: () => showInfo(folderEntry(folder, count)) });
  return items;
}

function StaleNote({ onRetry }: Readonly<{ onRetry: () => void }>) {
  return (
    <div class="files-stale" role="status">
      <span>{t('files.state.stale')}</span>
      <Button size="xs" variant="link" onClick={onRetry}>
        {t('files.state.retry')}
      </Button>
    </div>
  );
}

const pathOf = (entry: FileEntry): string => entry.path;

/** A click on a column heading turns its order round; the sort menu says which way. */
function sortFor(order: SortOrder, key: SortKey, descending?: boolean): SortOrder {
  return descending === undefined ? nextSort(order, key) : { key, descending };
}

function listLabel(starred: boolean, folder: string): string {
  return t('files.list.label', { folder: starred ? t('files.starred.title') : folderLabel(folder) });
}
/** A tile: a 4:3 picture and two lines of text under it. */
const tileHeight = (width: number): number => Math.round(width * 0.75) + 64;

interface CellProps {
  readonly entry: FileEntry;
  readonly state: RowState;
  readonly tile: boolean;
  readonly phone: boolean;
  readonly starred: boolean;
  readonly folder: Folder | null;
  /** On a phone with something ticked, a tap ticks the row instead of opening it. */
  readonly tapTicks: boolean;
  readonly dragged: () => readonly FileEntry[];
  readonly onMenu: (entry: FileEntry, element: HTMLElement) => void;
  readonly onTag: (tag: string) => void;
}

/** One entry, as a row or a tile, wired for dragging, dropping and phone taps. */
function Cell({ entry, state, tile, phone, starred, folder, tapTicks, dragged, onMenu, onTag }: CellProps) {
  const pressAt = useRef(0);
  const target = entry.isDir && !starred ? dropTarget(entry.path) : null;
  const props = {
    entry,
    state,
    folder,
    where: starred ? folderLabel(parentPath(entry.path)) : null,
    onMenu,
    onTag,
    dropTarget: dropOver.value === entry.path,
  };
  const onClick = (event: MouseEvent) => {
    // A long press opened the menu: let the row swallow its click.
    if (Date.now() - pressAt.current > LONG_PRESS_MS) return;
    event.stopPropagation();
    state.toggle(event);
  };
  return (
    <div
      class="files-entry"
      {...(phone ? {} : dragSource(entry, dragged))}
      {...(target ?? {})}
      onPointerDown={() => {
        pressAt.current = Date.now();
      }}
      onClick={tapTicks && !tile ? onClick : undefined}
    >
      {tile ? <EntryTile {...props} /> : <EntryRow {...props} phone={phone} />}
    </div>
  );
}

/** The name filter (on the page) and the type and tag filters (in the URL, so a link keeps them). */
function useFilters(query: BrowserProps['query']) {
  const [name, setName] = useState('');
  const filter = filterFromQuery(query['type'], query['ext']);
  const tag = query['tag'] ?? '';
  const needle = name.trim().toLowerCase();
  return {
    name,
    setName,
    filter,
    tag,
    needle,
    filtering: isFiltering(filter) || tag !== '' || needle !== '',
    clear: () => {
      setName('');
      setQuery({ type: undefined, ext: undefined, tag: undefined }, query);
    },
    setFilter: (next: TypeFilter) => setQuery({ type: undefined, ext: undefined, ...filterToQuery(next) }, query),
    setTag: (next: string) => setQuery({ tag: next || undefined }, query),
  };
}

/** Opens an entry, once: a double click's second click is ignored. */
function useOpen(): (entry: FileEntry) => void {
  const last = useRef(0);
  return (entry) => {
    const now = Date.now();
    if (now - last.current < OPEN_GUARD_MS) return;
    last.current = now;
    navigate(entryUrl(entry));
  };
}

/** An entry's menu: for the whole selection when the entry is part of it. */
function useEntryMenu(selected: ReadonlySet<string>, picked: readonly FileEntry[]) {
  const menu = useContextMenu();
  const show = (entry: FileEntry, at: { x: number; y: number } | HTMLElement) => {
    const targets = selected.has(entry.path) && picked.length > 1 ? picked : [entry];
    const items = entryMenu(targets);
    if (!items.length) return;
    const label = targets.length > 1 ? t('files.selection.count', { count: targets.length }) : entry.name;
    if (at instanceof HTMLElement) menu.openFrom(at, items, label);
    else menu.openAt(at, items, label);
  };
  return { show, element: menu.element };
}

interface CollectionProps {
  readonly view: View;
  readonly phone: boolean;
  readonly entries: readonly FileEntry[];
  readonly selection: Selection;
  readonly label: string;
  readonly tapTicks: boolean;
  readonly onOpen: (entry: FileEntry) => void;
  readonly onMenu: (entry: FileEntry, at: { x: number; y: number } | HTMLElement) => void;
  readonly cell: (entry: FileEntry, state: RowState, tile: boolean) => JSX.Element;
}

/** The entries as a list or a grid of tiles. */
function Collection({ view, phone, entries, selection, label, tapTicks, onOpen, onMenu, cell }: CollectionProps) {
  const shared = { items: entries, selection, label, onOpen, onContextMenu: onMenu, getKey: pathOf };
  if (view === 'grid') return <EntryGrid {...shared} render={(entry, state) => cell(entry, state, true)} minTile={phone ? 140 : 168} tileHeight={tileHeight} openOnClick tapToggles={tapTicks} />;
  return <VirtualList {...shared} estimateSize={phone ? 64 : 48} render={(entry, state) => cell(entry, state, false)} openOnClick={!tapTicks} class="files-list" />;
}

interface TopProps {
  readonly phone: boolean;
  readonly starred: boolean;
  readonly folder: string;
  readonly filters: ReturnType<typeof useFilters>;
  readonly order: SortOrder;
  readonly onSort: (key: SortKey, descending?: boolean) => void;
  readonly view: View;
  readonly onView: (view: View) => void;
  readonly showHidden: boolean;
  readonly onShowHidden: (show: boolean) => void;
  readonly source: Source;
  readonly selection: Selection;
  readonly keys: readonly string[];
  readonly shown: number;
  readonly total: number;
}

/** Above the list: where this is, the tools, the filters in force, notes, the selection and the column headings. */
function Top({ phone, starred, folder, filters, order, onSort, view, onView, showHidden, onShowHidden, source, selection, keys, shown, total }: TopProps) {
  const ticked = selection.selected.value;
  const someTicked = keys.some((key) => ticked.has(key));
  const allTicked = keys.length > 0 && keys.every((key) => ticked.has(key));
  return (
    <header class={phone ? 'files-top files-top-phone' : 'files-top'}>
      <Crumbs path={starred ? '' : folder} phone={phone} title={starred ? t('files.starred.title') : undefined} />
      <Toolbar
        phone={phone}
        name={filters.name}
        onName={filters.setName}
        filter={filters.filter}
        onFilter={filters.setFilter}
        order={order}
        onSort={onSort}
        view={view}
        onView={onView}
        showHidden={showHidden}
        onShowHidden={onShowHidden}
        inFolder={!starred}
        extra={extraMenu(starred, folder, source.entries.length)}
      />
      {filters.filtering ? <FilterBar tag={filters.tag} filter={filters.filter} shown={shown} total={total} onTag={filters.setTag} onFilter={filters.setFilter} onClear={filters.clear} /> : null}
      {source.stale ? <StaleNote onRetry={source.retry} /> : null}
      {!starred && !folder ? <VaultDoor /> : null}
      {ticked.size > 0 ? <SelectionBar selection={selection} keys={keys} phone={phone} /> : null}
      {view === 'list' && !phone && shown > 0 ? (
        <ListHeader order={order} onSort={(key) => onSort(key)} allTicked={allTicked} someTicked={someTicked} onTickAll={() => (allTicked ? selection.clear() : selection.selectAll(keys))} />
      ) : null}
    </header>
  );
}

function BrowserView({ folder, starred, query, source }: Readonly<BrowserProps & { readonly source: Source }>) {
  const phone = useBreakpoint() === 'phone';
  const [viewSetting, setView] = useSetting<string>('files.view');
  const [sortValue, setSortValue] = useSetting<string | undefined>('files.sort');
  const [hiddenSetting, setShowHidden] = useSetting<boolean | undefined>('files.hidden');
  const showHidden = hiddenSetting === true;
  const filters = useFilters(query);
  const selection = useMemo(() => createSelection('multi'), []);
  const root = useRef<HTMLDivElement>(null);
  const open = useOpen();

  const view: View = viewSetting === 'grid' ? 'grid' : 'list';
  const order = parseSort(sortValue);
  const { filter, tag, needle } = filters;
  const all = source.entries;
  const visible = showHidden ? all : all.filter((entry) => !entry.name.startsWith('.'));
  const hidden = all.length - visible.length;
  const tags = fileTags.value;
  const entries = useMemo(
    () => sortEntries(visible.filter((entry) => matches(entry, filter, tag, needle, tags)), order),
    [visible, filter.categories.join(), filter.extensions.join(), tag, needle, order.key, order.descending, tags],
  );
  const keys = entries.map((entry) => entry.path);
  const selected = selection.selected.value;
  const picked = entries.filter((entry) => selected.has(entry.path));
  const menu = useEntryMenu(selected, picked);

  // What is no longer shown (deleted, moved, renamed, filtered out) is no longer ticked.
  useEffect(() => selection.retain(keys), [entries]);
  // The actions act on what is ticked.
  useEffect(() => {
    setSelection(picked.map(refOf));
  }, [selected, entries]);
  useEffect(() => () => setSelection([]), []);

  const canUpload = !starred && source.status === 'ready' && writableAt(folder) && allowed('file_upload');
  const dragging = useFileDrop(root, (files) => void startUploads(folder, files), { folders: true, enabled: canUpload });

  const sortBy = (key: SortKey, descending?: boolean) => setSortValue(sortSetting(sortFor(order, key, descending)));
  const tapTicks = phone && selected.size > 0;
  const cell = (entry: FileEntry, state: RowState, tile: boolean) => (
    <Cell entry={entry} state={state} tile={tile} phone={phone} starred={starred} folder={source.folder} tapTicks={tapTicks} dragged={() => picked} onMenu={menu.show} onTag={filters.setTag} />
  );

  return (
    <div ref={root} class={`files-browser files-view-${view}`}>
      <Top
        phone={phone}
        starred={starred}
        folder={folder}
        filters={filters}
        order={order}
        onSort={sortBy}
        view={view}
        onView={setView}
        showHidden={showHidden}
        onShowHidden={setShowHidden}
        source={source}
        selection={selection}
        keys={keys}
        shown={entries.length}
        total={visible.length}
      />
      <div class="files-body">
        {entries.length ? (
          <Collection view={view} phone={phone} entries={entries} selection={selection} label={listLabel(starred, folder)} tapTicks={tapTicks} onOpen={open} onMenu={menu.show} cell={cell} />
        ) : (
          <Nothing
            source={source}
            starred={starred}
            folder={folder}
            filtering={filters.filtering}
            total={visible.length}
            hidden={hidden}
            waiting={tag !== '' && (tags.status === 'idle' || tags.status === 'loading')}
            onClear={filters.clear}
            onShowHidden={() => setShowHidden(true)}
          />
        )}
      </div>
      {entries.length ? <Foot count={entries.length} hidden={showHidden ? 0 : hidden} onShowHidden={() => setShowHidden(true)} onRefresh={starred ? null : source.retry} busy={source.status === 'loading'} /> : null}
      <DropHint shown={dragging.value && dropOver.value === null} label={t('files.drop.here', { folder: folderLabel(folder) })} />
      {menu.element}
    </div>
  );
}
