// What one entry looks like: a list row (desktop columns, or two lines on a
// phone) and a grid tile. Both are drawn inside the kit's list option, so
// nothing in them takes focus: the tick box, the "more" button and the tag
// chips are pointer shortcuts, and the keyboard reaches the same things through
// Space, the context-menu key and the filter menu.
import type { TargetedMouseEvent } from 'preact';
import { Chip } from '@kit/chip';
import { Icon } from '@kit/icons';
import { RowCheck, type RowState } from '@kit/list';
import { t } from '@lib/i18n';
import { AutoChipFor, showAutoTags } from '../autotags';
import { autoName, shownAutoTags } from '../data/autotags';
import { favoriteSet } from '../data/favorites';
import { fullDate, listDate, sizeText } from '../data/format';
import { shownTags } from '../data/tags';
import type { FileEntry, Folder } from '../data/types';
import { EntryIcon } from './EntryIcon';

/** How many tag chips a row shows before "+N". */
const ROW_TAGS = 2;

export interface EntryViewProps {
  readonly entry: FileEntry;
  readonly state: RowState;
  readonly folder: Folder | null;
  /** Show the folder the entry is in (starred and filtered views). */
  readonly where?: string | null;
  readonly onMenu: (entry: FileEntry, at: HTMLElement) => void;
  readonly onTag: (tag: string) => void;
  /** A drop of files or entries is over this folder. */
  readonly dropTarget?: boolean;
}

function stop(event: TargetedMouseEvent<HTMLElement>): void {
  event.stopPropagation();
}

/** Star and shared marks after the name. */
function Marks({ entry }: Readonly<{ entry: FileEntry }>) {
  const starred = favoriteSet.value.has(entry.path);
  return (
    <>
      {starred ? (
        <span class="files-mark files-mark-star" title={t('files.row.starred')}>
          <Icon name="star" size={13} />
          <span class="sr-only">{t('files.row.starred')}</span>
        </span>
      ) : null}
      {entry.shared ? (
        <span class="files-mark" title={t('files.row.shared')}>
          <Icon name="link" size={13} />
          <span class="sr-only">{t('files.row.shared')}</span>
        </span>
      ) : null}
    </>
  );
}

/**
 * The entry's tags (its own and those on a folder above), as chips; a click
 * filters by that tag. Then the automatic ones (✦, outlined): hovering says
 * why, a click shows them with Remove and Put back.
 */
function Tags({ entry, folder, onTag, max }: Readonly<{ entry: FileEntry; folder: Folder | null; onTag: (tag: string) => void; max: number }>) {
  const tags = shownTags(entry, folder).toSorted((a, b) => a.name.localeCompare(b.name));
  const auto = shownAutoTags(entry);
  if (!tags.length && !auto.length) return null;
  const shown = tags.slice(0, max);
  const autoShown = auto.slice(0, Math.max(0, max - shown.length));
  const more = tags.length - shown.length + auto.length - autoShown.length;
  const names = [...tags.map((tag) => tag.name), ...auto.map((tag) => `✦ ${autoName(tag.key)}`)];
  const shownCount = shown.length + autoShown.length;
  return (
    <span class="files-tags">
      <span class="sr-only">{t('files.row.tags', { tags: names.join(', ') })}</span>
      {shown.map((tag) => (
        <span
          key={tag.name}
          class="files-tag"
          aria-hidden="true"
          title={t('files.row.filterByTag', { tag: tag.name })}
          onClick={(event) => {
            stop(event);
            onTag(tag.name);
          }}
        >
          <Chip label={tag.name} color={tag.color} size="sm" />
        </span>
      ))}
      {autoShown.map((tag) => (
        <span
          key={`auto:${tag.key}`}
          class="files-tag files-tag-auto"
          aria-hidden="true"
          onClick={(event) => {
            stop(event);
            void showAutoTags(entry);
          }}
        >
          <AutoChipFor tag={tag} />
        </span>
      ))}
      {more > 0 ? (
        <span class="files-tag-more" aria-hidden="true" title={names.slice(shownCount).join(', ')}>
          {t('files.row.moreTags', { count: more })}
        </span>
      ) : null}
    </span>
  );
}

/** The "⋯" button: opens the same menu as a right click. */
function MoreButton({ entry, onMenu }: Readonly<{ entry: FileEntry; onMenu: EntryViewProps['onMenu'] }>) {
  return (
    <span
      class="files-more"
      aria-hidden="true"
      title={t('files.row.more', { name: entry.name })}
      onClick={(event) => {
        stop(event);
        onMenu(entry, event.currentTarget);
      }}
    >
      <Icon name="more" size={18} />
    </span>
  );
}

/** The line under the name: where the entry is (search and starred lists), and on a phone its size, date and tags. */
function SubLine({ entry, folder, where, onTag, phone, size, date }: Readonly<Pick<EntryViewProps, 'entry' | 'folder' | 'where' | 'onTag'> & { phone: boolean; size: string; date: string }>) {
  if (!phone && !where) return null;
  if (!phone) {
    return (
      <span class="files-row-sub">
        <span class="files-row-where">{where}</span>
      </span>
    );
  }
  return (
    <span class="files-row-sub">
      {where ? <span class="files-row-where">{where}</span> : null}
      {size ? <span>{size}</span> : null}
      {date ? <span title={fullDate(entry.modified)}>{date}</span> : null}
      <Tags entry={entry} folder={folder} onTag={onTag} max={ROW_TAGS} />
    </span>
  );
}

/** A row in the list. `phone` puts size and date on a second line. */
export function EntryRow({ entry, state, folder, where, onMenu, onTag, dropTarget, phone }: Readonly<EntryViewProps & { phone: boolean }>) {
  const size = sizeText(entry);
  const date = entry.modified ? listDate(entry.modified) : '';
  return (
    <div class={['files-row', phone ? 'files-row-phone' : '', dropTarget ? 'files-drop-target' : ''].filter(Boolean).join(' ')} data-dir={entry.isDir ? '' : undefined}>
      <RowCheck checked={state.selected} onToggle={state.toggle} />
      <EntryIcon entry={entry} size={phone ? 36 : 28} thumb={64} class="files-row-icon" />
      <span class="files-row-main">
        <span class="files-row-name">
          <span class="files-name" title={entry.name}>
            {entry.name}
          </span>
          <Marks entry={entry} />
          {phone ? null : <Tags entry={entry} folder={folder} onTag={onTag} max={ROW_TAGS} />}
        </span>
        <SubLine entry={entry} folder={folder} where={where} onTag={onTag} phone={phone} size={size} date={date} />
      </span>
      {phone ? null : <span class="files-col-size">{size}</span>}
      {phone ? null : (
        <span class="files-col-date" title={date ? fullDate(entry.modified) : undefined}>
          {date}
        </span>
      )}
      <MoreButton entry={entry} onMenu={onMenu} />
    </div>
  );
}

/** A tile in the grid: a picture (or icon), the name and its marks. */
export function EntryTile({ entry, state, onMenu, dropTarget }: Readonly<EntryViewProps>) {
  const classes = ['files-tile', state.selected ? 'files-tile-selected' : '', dropTarget ? 'files-drop-target' : ''].filter(Boolean).join(' ');
  const sub = [sizeText(entry), !entry.isDir && entry.modified ? listDate(entry.modified) : ''].filter(Boolean).join(' · ');
  return (
    <div class={classes}>
      <span class="files-tile-art">
        <EntryIcon entry={entry} size={48} thumb={256} class="files-tile-icon" />
      </span>
      <span class="files-tile-check">
        <RowCheck checked={state.selected} onToggle={state.toggle} />
      </span>
      <MoreButton entry={entry} onMenu={onMenu} />
      <span class="files-tile-name">
        <span class="files-name" title={entry.name}>
          {entry.name}
        </span>
        <Marks entry={entry} />
      </span>
      <span class="files-tile-sub">{sub}</span>
    </div>
  );
}
