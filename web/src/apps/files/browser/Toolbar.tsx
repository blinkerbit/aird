// The bar above the list: filter this folder by name, kind or tag; sort; list
// or grid; and the folder's own actions (upload, new folder, and a menu with
// the rest). Kind and tag filters live in the URL (?type=, ?ext=, ?tag=), as
// on the old page, so a filtered folder can be linked to.
import { Button, IconButton } from '@kit/button';
import { promptDialog } from '@kit/dialog';
import { SearchField } from '@kit/field';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { t } from '@lib/i18n';
import { CATEGORIES, isFiltering, parseExtensions, toggleCategory, type TypeFilter } from '../data/kinds';
import type { SortKey, SortOrder } from '../data/sort';
import { folderMenu } from './menus';

export type View = 'list' | 'grid';

export interface ToolbarProps {
  readonly phone: boolean;
  readonly name: string;
  readonly onName: (value: string) => void;
  readonly filter: TypeFilter;
  readonly onFilter: (filter: TypeFilter) => void;
  readonly order: SortOrder;
  readonly onSort: (key: SortKey, descending?: boolean) => void;
  readonly view: View;
  readonly onView: (view: View) => void;
  readonly showHidden: boolean;
  readonly onShowHidden: (show: boolean) => void;
  /** The folder's actions apply (not the starred view). */
  readonly inFolder: boolean;
  /** Extra menu entries for the folder (info, copy link, starred). */
  readonly extra: readonly MenuEntry[];
}

const SORT_KEYS: readonly SortKey[] = ['name', 'modified', 'size', 'kind'];

function sortEntries(order: SortOrder, onSort: ToolbarProps['onSort']): MenuEntry[] {
  return [
    ...SORT_KEYS.map((key): MenuEntry => ({ id: `sort-${key}`, label: t(`files.sort.${key}`), checked: order.key === key, run: () => onSort(key) })),
    { kind: 'separator' },
    { id: 'sort-asc', label: t('files.sort.ascending'), checked: !order.descending, run: () => onSort(order.key, false) },
    { id: 'sort-desc', label: t('files.sort.descending'), checked: order.descending, run: () => onSort(order.key, true) },
  ];
}

async function askExtensions(filter: TypeFilter, onFilter: ToolbarProps['onFilter']): Promise<void> {
  const text = await promptDialog({
    title: t('files.filter.extTitle'),
    label: t('files.filter.extLabel'),
    placeholder: '.heic, .psd',
    value: filter.extensions.join(', '),
    confirmLabel: t('files.filter.apply'),
    validate: (value) => (value.trim() && !parseExtensions(value).length ? t('files.filter.extInvalid') : null),
  });
  if (text === null) return;
  onFilter({ ...filter, extensions: parseExtensions(text) });
}

function typeEntries(filter: TypeFilter, onFilter: ToolbarProps['onFilter']): MenuEntry[] {
  return [
    ...CATEGORIES.map((category): MenuEntry => ({
      id: `type-${category}`,
      label: t(`files.category.${category}`),
      checked: filter.categories.includes(category),
      run: () => onFilter(toggleCategory(filter, category)),
    })),
    { kind: 'separator' },
    {
      id: 'type-ext',
      label: filter.extensions.length ? t('files.filter.extSome', { list: filter.extensions.join(' ') }) : t('files.filter.ext'),
      run: () => askExtensions(filter, onFilter),
    },
    ...(isFiltering(filter) ? [{ id: 'type-clear', label: t('files.filter.clearTypes'), icon: 'x', run: () => onFilter({ categories: [], extensions: [] }) } satisfies MenuEntry] : []),
  ];
}

function typeLabel(count: number): string {
  return count ? t('files.filter.typeCount', { count }) : t('files.filter.type');
}

/** "New folder": a labelled button, or just its icon on a phone. */
function NewFolderButton({ entry, phone }: Readonly<{ entry: MenuEntry | undefined; phone: boolean }>) {
  if (!entry || entry.kind === 'separator' || entry.kind === 'heading') return null;
  const run = () => entry.run?.();
  if (phone) return <IconButton icon="folder-plus" label={entry.label} shortcut={entry.shortcut} onClick={run} />;
  return (
    <Button size="sm" variant="secondary" icon="folder-plus" onClick={run}>
      {entry.label}
    </Button>
  );
}

/** The other way to show the folder: a button on a wide screen, a menu entry on a phone. */
function ViewButton({ view, onView }: Readonly<Pick<ToolbarProps, 'view' | 'onView'>>) {
  if (view === 'grid') return <IconButton icon="list" label={t('files.toolbar.listView')} onClick={() => onView('list')} />;
  return <IconButton icon="layout-grid" label={t('files.toolbar.gridView')} onClick={() => onView('grid')} />;
}

function viewEntry(view: View, onView: ToolbarProps['onView']): MenuEntry {
  if (view === 'grid') return { id: 'view', label: t('files.toolbar.showList'), icon: 'list', run: () => onView('list') };
  return { id: 'view', label: t('files.toolbar.showGrid'), icon: 'layout-grid', run: () => onView('grid') };
}

export function Toolbar(props: Readonly<ToolbarProps>) {
  const { phone, name, onName, filter, onFilter, order, onSort, view, onView, showHidden, onShowHidden, inFolder, extra } = props;
  const upload = inFolder ? folderMenu(new Set(['files.upload', 'files.upload-folder'])) : [];
  const newFolder = inFolder ? folderMenu(new Set(['files.new-folder']))[0] : undefined;
  const more: MenuEntry[] = [
    // On a phone this sits in the menu, so the name filter has room for its words.
    ...(phone ? [viewEntry(view, onView)] : []),
    ...(inFolder ? folderMenu(new Set(['files.refresh', 'files.search', 'files.gitlab'])) : []),
    { id: 'hidden', label: t('files.toolbar.showHidden'), checked: showHidden, run: () => onShowHidden(!showHidden) },
    ...(extra.length ? [{ kind: 'separator' } satisfies MenuEntry, ...extra] : []),
  ];
  const typeCount = filter.categories.length + filter.extensions.length;
  return (
    <div class="files-toolbar" role="toolbar" aria-label={t('files.toolbar.label')}>
      <div class="files-toolbar-filters">
        <SearchField label={t('files.filter.name')} placeholder={t('files.filter.namePlaceholder')} value={name} onValue={onName} size="sm" class="files-name-filter" />
        <MenuButton label={t('files.filter.type')} icon="filter" size="sm" variant={typeCount ? 'soft' : 'ghost'} entries={typeEntries(filter, onFilter)}>
          {phone ? null : typeLabel(typeCount)}
        </MenuButton>
        {phone || view === 'grid' ? (
          <MenuButton label={t('files.sort.label')} icon="arrow-up-down" size="sm" variant="ghost" entries={sortEntries(order, onSort)}>
            {phone ? null : t(`files.sort.${order.key}`)}
          </MenuButton>
        ) : null}
        {phone ? null : <ViewButton view={view} onView={onView} />}
      </div>
      <div class="files-toolbar-actions">
        <NewFolderButton entry={newFolder} phone={phone} />
        {upload.length ? (
          <MenuButton label={t('files.toolbar.upload')} icon="upload" size="sm" variant="primary" entries={upload}>
            {phone ? null : t('files.toolbar.upload')}
          </MenuButton>
        ) : null}
        <MenuButton label={t('files.toolbar.more')} icon="more" size="sm" variant="ghost" entries={more} />
      </div>
    </div>
  );
}
