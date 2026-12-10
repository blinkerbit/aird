// Choose files and folders from the person's Aird to attach, or (folder mode)
// a folder to save into: breadcrumbs, a filter, and a list that works from the
// keyboard. Listings come from /api/files and are kept for 8 s while the
// dialog is open, as on the old page; the choice survives moving between
// folders.
import type { JSX, TargetedKeyboardEvent, TargetedMouseEvent } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { SearchField } from '@kit/field';
import { Icon } from '@kit/icons';
import { EmptyState, ErrorState, Spinner } from '@kit/states';
import { t } from '@shell';
import { chatApi } from '../../data/api';
import { errorText } from './errors';
import { ABOVE, finePointer, gridMove, isTypingKey, itemIndex, typeInto } from './grid-nav';
import { type FolderEntry, joinRel, normalizeRel } from './paths';

/** A chosen file or folder: its path from the person's root, without a leading slash. */
export interface PickedPath {
  readonly path: string;
  readonly isDir: boolean;
}

export interface FileBrowserDialogProps {
  open: boolean;
  onClose: () => void;
  /**
   * 'pick': the chosen files and folders. 'folder': the folder being viewed,
   * as one entry ('' is the root). onClose follows.
   */
  onPick: (entries: PickedPath[]) => void;
  /** Defaults to "Attach files" ('pick') or "Save to a folder in your Aird" ('folder'). */
  title?: string;
  /** 'pick' (the default) chooses files and folders; 'folder' chooses where to save. */
  mode?: 'pick' | 'folder';
  /** The confirm button: "Attach" or "Save here" by default. */
  confirmLabel?: string;
  /** Most entries one pick returns (the server takes 10 attachments per message). */
  limit?: number;
}

const CACHE_MS = 8000;
const LIMIT = 10;

interface Listing {
  readonly phase: 'loading' | 'ready' | 'error';
  readonly files: readonly FolderEntry[];
  readonly error: string;
}

const LOADING: Listing = { phase: 'loading', files: [], error: '' };

/** A listing and the folder (and try) it answers. */
interface Loaded {
  readonly dir: string;
  readonly attempt: number;
  readonly listing: Listing;
}

/** Folders first, then A to Z (numbers in order). */
function sortEntries(files: readonly FolderEntry[]): FolderEntry[] {
  return [...files].sort(
    (a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }),
  );
}

function useFolder(open: boolean, dir: string): { listing: Listing; retry: () => void } {
  const cache = useRef(new Map<string, { readonly files: readonly FolderEntry[]; readonly at: number }>());
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (open) cache.current.clear();
    else setLoaded(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const settle = (listing: Listing) => setLoaded({ dir, attempt, listing });
    const cached = cache.current.get(dir);
    if (cached && Date.now() - cached.at < CACHE_MS) {
      settle({ phase: 'ready', files: cached.files, error: '' });
      return;
    }
    const own = new AbortController();
    chatApi.listFolder(dir, own.signal).then(
      (data) => {
        if (own.signal.aborted) return;
        const list: unknown = data.files;
        if (!Array.isArray(list)) {
          settle({ phase: 'error', files: [], error: t('chat.picker.browseListFailed') });
          return;
        }
        const files = sortEntries(list as FolderEntry[]);
        cache.current.set(dir, { files, at: Date.now() });
        settle({ phase: 'ready', files, error: '' });
      },
      (error: unknown) => {
        if (!own.signal.aborted) settle({ phase: 'error', files: [], error: errorText(error, t('chat.picker.browseListFailed')) });
      },
    );
    return () => own.abort();
  }, [open, dir, attempt]);

  // Until this folder has answered (this try), it is loading: never show another folder's
  // entries under this one's path, where a click would choose the wrong file.
  const listing = loaded?.dir === dir && loaded.attempt === attempt ? loaded.listing : LOADING;
  return { listing, retry: () => setAttempt((n) => n + 1) };
}

function Crumbs({ dir, onGo }: Readonly<{ dir: string; onGo: (dir: string) => void }>): JSX.Element {
  const box = useRef<HTMLOListElement>(null);
  const segments = dir ? dir.split('/') : [];
  useEffect(() => {
    if (box.current) box.current.scrollLeft = box.current.scrollWidth;
  }, [dir]);
  return (
    <nav aria-label={t('chat.picker.browsePath')} class="chat-browse-crumbs">
      <ol ref={box}>
        <li>
          <button type="button" class="chat-browse-crumb" aria-current={segments.length ? undefined : 'location'} onClick={() => onGo('')}>
            <Icon name="home" size={14} />
            <span>{t('chat.picker.browseRoot')}</span>
          </button>
        </li>
        {segments.map((segment, i) => {
          const path = segments.slice(0, i + 1).join('/');
          return (
            <li key={path}>
              <Icon name="chevron-right" size={12} class="opacity-50" />
              <button
                type="button"
                class="chat-browse-crumb"
                aria-current={i === segments.length - 1 ? 'location' : undefined}
                onClick={() => onGo(path)}
              >
                {segment}
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

function BrowseState(
  props: Readonly<{ listing: Listing; empty: boolean; filter: string; picking: boolean; onRetry: () => void }>,
): JSX.Element {
  const { listing, empty, filter, picking, onRetry } = props;
  if (listing.phase === 'loading') {
    return (
      <div class="chat-picker-center">
        <Spinner label={t('chat.picker.browseLoading')} />
      </div>
    );
  }
  if (listing.phase === 'error') return <ErrorState title={t('chat.picker.browseListFailed')} body={listing.error} onRetry={onRetry} />;
  if (!empty) return <></>;
  if (filter) return <EmptyState icon="search" title={t('chat.picker.browseNoMatch', { query: filter })} />;
  return <EmptyState icon="folder-open" title={picking ? t('chat.picker.browseEmpty') : t('chat.picker.browseNoFolders')} />;
}

function BrowseFooter(
  props: Readonly<{
    picking: boolean;
    dir: string;
    count: number;
    note: string;
    confirmLabel: string | undefined;
    onClear: () => void;
    onCancel: () => void;
    onConfirm: () => void;
  }>,
): JSX.Element {
  const { picking, dir, count, note, confirmLabel, onClear, onCancel, onConfirm } = props;
  const cancel = (
    <Button variant="ghost" onClick={onCancel}>
      {t('core.action.cancel')}
    </Button>
  );
  if (!picking) {
    return (
      <>
        <span class="chat-browse-status me-auto">{t('chat.picker.browseSaveTo', { folder: `/${dir}` })}</span>
        {cancel}
        <Button variant="primary" onClick={onConfirm}>
          {confirmLabel ?? t('chat.picker.browseSaveHere')}
        </Button>
      </>
    );
  }
  return (
    <>
      <span class="chat-browse-status me-auto" role="status">
        {note || (count ? t('chat.picker.browseSelected', { count }) : '')}
      </span>
      {count ? (
        <Button variant="ghost" size="sm" onClick={onClear}>
          {t('core.action.clear')}
        </Button>
      ) : null}
      {cancel}
      <Button variant="primary" disabled={!count} onClick={onConfirm}>
        {confirmLabel ?? t('chat.picker.browseAttach')}
      </Button>
    </>
  );
}

export function FileBrowserDialog(props: Readonly<FileBrowserDialogProps>): JSX.Element {
  const { open, onClose, onPick, title, mode = 'pick', confirmLabel, limit = LIMIT } = props;
  const picking = mode === 'pick';
  const [dir, setDir] = useState('');
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<readonly PickedPath[]>([]);
  const [active, setActive] = useState(0);
  const [note, setNote] = useState('');
  const { listing, retry } = useFolder(open, dir);
  const list = useRef<HTMLUListElement>(null);
  const filterInput = useRef<HTMLInputElement>(null);
  // The folder whose first entry gets focus once listed (moves made from the list).
  const focusFor = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    setDir('');
    setFilter('');
    setSelected([]);
    setActive(0);
    setNote('');
  }, [open]);

  const needle = filter.trim().toLowerCase();
  const entries = listing.files.filter((f) => (picking || f.is_dir) && (!needle || f.name.toLowerCase().includes(needle)));
  const current = Math.min(active, Math.max(entries.length - 1, 0));
  const chosen = (path: string) => selected.some((s) => s.path === path);

  // After moving to another folder from the list, focus its first entry once listed.
  useEffect(() => {
    if (listing.phase === 'loading' || focusFor.current !== dir) return;
    focusFor.current = null;
    (list.current?.querySelector<HTMLElement>('[data-index="0"]') ?? list.current)?.focus();
  }, [listing.phase, dir]);

  const focusEntry = (i: number) => {
    setActive(i);
    list.current?.querySelector<HTMLElement>(`[data-index="${i}"]`)?.focus();
  };

  const go = (next: string, fromList: boolean) => {
    const target = normalizeRel(next);
    focusFor.current = fromList ? target : null;
    if (fromList) list.current?.focus();
    setDir(target);
    setFilter('');
    setActive(0);
    setNote('');
  };

  const up = (fromList: boolean) => {
    if (dir) go(dir.split('/').slice(0, -1).join('/'), fromList);
  };

  const toggle = (entry: FolderEntry) => {
    const path = joinRel(dir, entry.name);
    if (chosen(path)) {
      setSelected(selected.filter((s) => s.path !== path));
      setNote('');
    } else if (selected.length >= limit) {
      setNote(t('chat.picker.browseLimit', { limit }));
    } else {
      setSelected([...selected, { path, isDir: entry.is_dir }]);
      setNote('');
    }
  };

  const selectAll = () => {
    const add = entries.map((e) => ({ path: joinRel(dir, e.name), isDir: e.is_dir })).filter((p) => !chosen(p.path));
    const room = Math.max(0, limit - selected.length);
    setSelected([...selected, ...add.slice(0, room)]);
    setNote(add.length > room ? t('chat.picker.browseLimit', { limit }) : '');
  };

  /** A press on an entry: folders open; files are chosen or let go (in folder mode only folders show). */
  const activate = (entry: FolderEntry) => {
    if (entry.is_dir) go(joinRel(dir, entry.name), true);
    else toggle(entry);
  };

  const confirm = () => {
    if (picking && !selected.length) return;
    onPick(picking ? [...selected] : [{ path: dir, isDir: true }]);
    onClose();
  };

  /** Keys with a meaning for the focused entry; true when handled. */
  const entryKey = (event: TargetedKeyboardEvent<HTMLUListElement>, entry: FolderEntry | undefined): boolean => {
    switch (event.key) {
      case 'Enter':
        if (entry) activate(entry);
        return true;
      case ' ':
        if (entry && picking) toggle(entry);
        else if (entry) activate(entry);
        return true;
      case 'ArrowRight':
        if (entry?.is_dir) go(joinRel(dir, entry.name), true);
        return true;
      case 'ArrowLeft':
      case 'Backspace':
        up(true);
        return true;
      case 'a':
      case 'A':
        if (!picking || !(event.ctrlKey || event.metaKey)) return false;
        selectAll();
        return true;
      default:
        return false;
    }
  };

  const onListKeyDown = (event: TargetedKeyboardEvent<HTMLUListElement>) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) return;
    const at = itemIndex(event.target);
    if (entryKey(event, entries[at])) {
      event.preventDefault();
      return;
    }
    if (isTypingKey(event)) {
      event.preventDefault();
      typeInto(filterInput.current, event.key, setFilter);
      return;
    }
    const next = gridMove(event.key, at < 0 ? current : at, entries.length, 1, event.ctrlKey || event.metaKey);
    if (next === null) return;
    event.preventDefault();
    if (next === ABOVE) filterInput.current?.focus();
    else focusEntry(next);
  };

  const onFilterKeyDown = (event: TargetedKeyboardEvent<HTMLInputElement>) => {
    const first = entries[0];
    if (event.key === 'ArrowDown' && first) {
      event.preventDefault();
      focusEntry(current);
    } else if (event.key === 'Enter' && !(event.ctrlKey || event.metaKey) && first) {
      event.preventDefault();
      activate(first);
    }
  };

  const onRowClick = (event: TargetedMouseEvent<HTMLLIElement>, entry: FolderEntry) => {
    const onCheck = event.target instanceof Element && event.target.closest('.chat-browse-check');
    if (onCheck) toggle(entry);
    else activate(entry);
  };

  const folderName = dir.split('/').at(-1) || t('chat.picker.browseRoot');
  const footer = (
    <BrowseFooter
      picking={picking}
      dir={dir}
      count={selected.length}
      note={note}
      confirmLabel={confirmLabel}
      onClear={() => {
        setSelected([]);
        setNote('');
      }}
      onCancel={onClose}
      onConfirm={confirm}
    />
  );

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title ?? (picking ? t('chat.picker.browseTitle') : t('chat.picker.browseFolderTitle'))}
      size="lg"
      initialFocus={finePointer() ? '.chat-browse-filter' : '.chat-browse-list'}
      footer={footer}
    >
      <div
        class="chat-browse"
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
          event.preventDefault();
          confirm();
        }}
      >
        <div class="chat-browse-bar">
          <IconButton icon="arrow-left" label={t('chat.picker.browseUp')} disabled={!dir} onClick={() => up(false)} />
          <Crumbs dir={dir} onGo={(next) => go(next, false)} />
        </div>
        <SearchField
          ref={filterInput}
          label={t('chat.picker.browseFilter')}
          placeholder={t('chat.picker.browseFilter')}
          value={filter}
          onValue={(value) => {
            setFilter(value);
            setActive(0);
          }}
          onKeyDown={onFilterKeyDown}
          size="sm"
          inputClass="chat-browse-filter"
          autoComplete="off"
        />
        <div class="chat-browse-scroll">
          <ul
            ref={list}
            role="listbox"
            tabIndex={-1}
            aria-label={t('chat.picker.browseIn', { folder: folderName })}
            aria-multiselectable={picking ? true : undefined}
            aria-busy={listing.phase === 'loading'}
            class="chat-browse-list"
            onKeyDown={onListKeyDown}
            onFocusIn={(event) => {
              const at = itemIndex(event.target);
              if (at >= 0) setActive(at);
            }}
          >
            {entries.map((entry, at) => {
              const path = joinRel(dir, entry.name);
              const on = picking && chosen(path);
              return (
                <li
                  key={entry.name}
                  role="option"
                  data-index={at}
                  tabIndex={at === current ? 0 : -1}
                  aria-selected={picking ? on : at === current}
                  aria-label={entry.is_dir ? t('chat.picker.browseFolderNamed', { name: entry.name }) : undefined}
                  class="chat-browse-row"
                  onClick={(event) => onRowClick(event, entry)}
                >
                  {picking ? (
                    <span class="chat-browse-check" data-on={on ? '' : undefined} aria-hidden="true">
                      {on ? <Icon name="check" size={14} /> : null}
                    </span>
                  ) : null}
                  <Icon name={entry.is_dir ? 'folder' : 'file'} size={18} class="chat-browse-icon" />
                  <span class="min-w-0 flex-1 truncate">{entry.name}</span>
                  {entry.is_dir ? <Icon name="chevron-right" size={16} class="opacity-60" /> : null}
                </li>
              );
            })}
          </ul>
          <BrowseState listing={listing} empty={!entries.length} filter={filter.trim()} picking={picking} onRetry={retry} />
        </div>
        <p class="chat-browse-hint">{picking ? t('chat.picker.browseHintPick') : t('chat.picker.browseHintFolder')}</p>
      </div>
    </Dialog>
  );
}
