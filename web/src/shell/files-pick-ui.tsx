// The Files pickers' dialogs (loaded on first use): browse with the
// breadcrumbs and the folder list, then Save here, or tick files (and folders,
// when asked) and confirm. A long folder gets a filter box.
import { FolderDown, FolderPlus, Square, SquareCheck } from 'lucide';
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { getEngine, isEngineError } from '@engine';
import { Button } from '@kit/button';
import { cx } from '@kit/cx';
import { Dialog, type DialogSlot } from '@kit/dialog';
import { TextField } from '@kit/field';
import { Icon, registerIcons } from '@kit/icons';
import { EmptyState, ErrorState, Spinner } from '@kit/states';
import { encodePath, fileIcon, formatSize, joinPath } from '@lib/files';
import { t } from '@lib/i18n';
import type { PickedFile, PickFilesOptions, PickFolderOptions } from './files-pick';
import { me } from './state';

/** The pickers' own icons; pickFiles() and pickFolder() call this before showing a dialog. */
export function registerPickerIcons(): void {
  registerIcons({ 'folder-down': FolderDown, 'folder-plus': FolderPlus, square: Square, 'square-check': SquareCheck });
}

/** Folders longer than this get a filter box. */
const FILTER_FROM = 12;

/** Where the last pick was made, so the next picker opens there. */
let lastFolder = '';

interface RawEntry {
  readonly name?: unknown;
  readonly is_dir?: unknown;
  readonly size_bytes?: unknown;
}

const order = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function toEntries(folder: string, reply: unknown): PickedFile[] {
  const raw = typeof reply === 'object' && reply !== null ? (reply as { files?: unknown }).files : undefined;
  return (Array.isArray(raw) ? (raw as RawEntry[]) : [])
    .filter((entry) => typeof entry.name === 'string' && entry.name !== '')
    .map((entry) => {
      const name = entry.name as string;
      const isDir = entry.is_dir === true;
      return { path: joinPath(folder, name), name, isDir, size: !isDir && typeof entry.size_bytes === 'number' ? entry.size_bytes : 0 };
    })
    .sort((a, b) => Number(b.isDir) - Number(a.isDir) || order.compare(a.name, b.name));
}

interface Listing {
  readonly entries: readonly PickedFile[] | null;
  readonly failed: boolean;
  readonly retry: () => void;
}

/** What `folder` holds; a folder that is gone (moved, deleted) sends the picker to the top. */
function useListing(folder: string, onGone: () => void): Listing {
  const [entries, setEntries] = useState<readonly PickedFile[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    const stop = new AbortController();
    setEntries(null);
    setFailed(false);
    getEngine()
      .http.get<unknown>(`/api/files/${encodePath(folder)}`, { signal: stop.signal })
      .then(
        (reply) => setEntries(toEntries(folder, reply)),
        (error: unknown) => {
          if (stop.signal.aborted) return;
          if (folder && isEngineError(error, 'not_found')) onGone();
          else setFailed(true);
        },
      );
    return () => stop.abort();
  }, [folder, tries]);
  return { entries, failed, retry: () => setTries((count) => count + 1) };
}

function Crumbs({ folder, onOpen }: Readonly<{ folder: string; onOpen: (folder: string) => void }>) {
  const parts = folder ? folder.split('/') : [];
  return (
    <nav class="files-pick-crumbs" aria-label={t('core.files.where')}>
      <button type="button" class="link" aria-current={parts.length ? undefined : 'location'} onClick={() => onOpen('')}>
        {t('core.files.home')}
      </button>
      {parts.map((part, index) => (
        <span key={`${index}-${part}`}>
          {' / '}
          <button
            type="button"
            class="link"
            aria-current={index === parts.length - 1 ? 'location' : undefined}
            onClick={() => onOpen(parts.slice(0, index + 1).join('/'))}
          >
            {part}
          </button>
        </span>
      ))}
    </nav>
  );
}

interface BrowseProps {
  readonly listing: Listing;
  /** What to list (folders only, or everything). */
  readonly shown: (entries: readonly PickedFile[]) => readonly PickedFile[];
  readonly empty: string;
  readonly row: (entry: PickedFile) => ComponentChildren;
  readonly folder: string;
}

/** The folder's entries, with the loading, failed and empty states, and a filter box when it is long. */
function Browse({ listing, shown, empty, row, folder }: Readonly<BrowseProps>) {
  const [filter, setFilter] = useState('');
  useEffect(() => {
    setFilter('');
  }, [folder]);
  if (listing.failed) return <ErrorState title={t('core.files.failed')} onRetry={listing.retry} />;
  if (!listing.entries) return <Spinner label={t('core.files.loading')} />;
  const all = shown(listing.entries);
  if (!all.length) return <EmptyState icon="folder-open" title={empty} />;
  const needle = filter.trim().toLowerCase();
  const matching = needle ? all.filter((entry) => entry.name.toLowerCase().includes(needle)) : all;
  return (
    <>
      {all.length > FILTER_FROM ? (
        <TextField label={t('core.files.filter')} hideLabel type="search" icon="search" size="sm" clearable value={filter} onValue={setFilter} class="files-pick-filter" />
      ) : null}
      {matching.length ? (
        <ul class="files-pick-list">
          {matching.map((entry) => (
            <li key={entry.path}>{row(entry)}</li>
          ))}
        </ul>
      ) : (
        <p class="files-pick-none">{t('core.files.noMatch')}</p>
      )}
    </>
  );
}

function OpenFolder({ entry, onOpen }: Readonly<{ entry: PickedFile; onOpen: (path: string) => void }>) {
  return (
    <button type="button" class="files-pick-row" onClick={() => onOpen(entry.path)}>
      <Icon name="folder" size={18} />
      <span class="truncate">{entry.name}</span>
      <Icon name="chevron-right" size={16} />
    </button>
  );
}

/** A name the server takes for a new folder, or why not (before asking it). */
function folderNameProblem(name: string): string | null {
  return name === '.' || name === '..' || /[/\\]/.test(name) ? t('core.files.folderNameInvalid') : null;
}

/** What went wrong making folder `name`, in words. */
function folderFailure(error: unknown, name: string): string {
  if (isEngineError(error, 'conflict')) return t('core.files.folderExists', { name });
  if (isEngineError(error, 'bad_request')) return t('core.files.folderNameInvalid');
  if (isEngineError(error, 'forbidden')) return t('core.files.folderNotAllowed');
  return t('core.files.folderFailed');
}

/** "New folder" in the folder picker: a name, then the new folder opens. */
function NewFolder({ folder, onMade }: Readonly<{ folder: string; onMade: (path: string) => void }>) {
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setNaming(false);
  }, [folder]);
  if (!naming) {
    return (
      <Button
        variant="ghost"
        size="sm"
        icon="folder-plus"
        class="files-pick-new"
        onClick={() => {
          setName('');
          setError(null);
          setNaming(true);
        }}
      >
        {t('core.files.newFolder')}
      </Button>
    );
  }
  const wanted = name.trim();
  const make = async (event: Event) => {
    event.preventDefault();
    const problem = folderNameProblem(wanted);
    if (problem || !wanted || busy) {
      setError(problem);
      return;
    }
    setBusy(true);
    try {
      const reply = await getEngine().http.post<{ path?: unknown }>('/mkdir', undefined, { query: { parent: folder, name: wanted } });
      setNaming(false);
      onMade(typeof reply?.path === 'string' ? reply.path : joinPath(folder, wanted));
    } catch (failure: unknown) {
      setError(folderFailure(failure, wanted));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form class="files-pick-newform" onSubmit={(event) => void make(event)}>
      <TextField
        label={t('core.files.folderName')}
        hideLabel
        placeholder={t('core.files.folderName')}
        size="sm"
        icon="folder-plus"
        value={name}
        onValue={(value) => {
          setName(value);
          setError(null);
        }}
        error={error}
        autoFocus
        maxLength={255}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          // Close the row, not the whole picker.
          event.stopPropagation();
          event.preventDefault();
          setNaming(false);
        }}
      />
      <Button type="submit" variant="primary" size="sm" busy={busy} disabled={!wanted}>
        {t('core.files.createFolder')}
      </Button>
      <Button variant="ghost" size="sm" onClick={() => setNaming(false)}>
        {t('core.action.cancel')}
      </Button>
    </form>
  );
}

export function FolderDialog({ title, confirmLabel, start, newFolder = true, slot }: Readonly<PickFolderOptions & { slot: DialogSlot<string> }>) {
  const [folder, setFolder] = useState(start ?? lastFolder);
  const listing = useListing(folder, () => setFolder(''));
  // Folder creation is on unless the admin turned it off.
  const canMake = newFolder && me.value?.flags['folder_create'] !== false;
  const pick = () => {
    lastFolder = folder;
    slot.done(folder);
  };
  return (
    <Dialog
      open={slot.open}
      onClose={() => slot.done(null)}
      onClosed={slot.closed}
      title={title}
      size="md"
      class="files-pick"
      footer={
        <>
          <Button variant="ghost" onClick={() => slot.done(null)}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" icon="folder-down" onClick={pick}>
            {confirmLabel ?? t('core.files.saveHere')}
          </Button>
        </>
      }
    >
      <div class="files-pick-bar">
        <Crumbs folder={folder} onOpen={setFolder} />
        {canMake ? <NewFolder folder={folder} onMade={setFolder} /> : null}
      </div>
      <Browse
        listing={listing}
        folder={folder}
        shown={(entries) => entries.filter((entry) => entry.isDir)}
        empty={t('core.files.noFolders')}
        row={(entry) => <OpenFolder entry={entry} onOpen={setFolder} />}
      />
    </Dialog>
  );
}

export function FilesDialog(props: Readonly<PickFilesOptions & { slot: DialogSlot<PickedFile[]> }>) {
  const { title, confirmLabel, single = false, folders = false, note, confirm, start, slot } = props;
  const [folder, setFolder] = useState(start ?? lastFolder);
  const [picked, setPicked] = useState<ReadonlyMap<string, PickedFile>>(new Map());
  const [busy, setBusy] = useState(false);
  const listing = useListing(folder, () => setFolder(''));

  const toggle = (entry: PickedFile) => {
    if (single) {
      setPicked(picked.has(entry.path) ? new Map() : new Map([[entry.path, entry]]));
      return;
    }
    const next = new Map(picked);
    if (next.has(entry.path)) next.delete(entry.path);
    else next.set(entry.path, entry);
    setPicked(next);
  };

  const finish = async () => {
    const chosen = [...picked.values()];
    lastFolder = folder;
    if (confirm) {
      setBusy(true);
      let keepOpen = false;
      try {
        keepOpen = (await confirm(chosen)) === false;
      } finally {
        setBusy(false);
      }
      if (keepOpen) return;
    }
    slot.done(chosen);
  };

  const row = (entry: PickedFile) => {
    const on = picked.has(entry.path);
    if (entry.isDir && !folders) return <OpenFolder entry={entry} onOpen={setFolder} />;
    if (entry.isDir) {
      return (
        <div class={cx('files-pick-pair', on && 'files-pick-picked')}>
          <button type="button" class="files-pick-tick" aria-pressed={on} aria-label={t('core.files.pickNamed', { name: entry.name })} onClick={() => toggle(entry)}>
            <Icon name={on ? 'square-check' : 'square'} size={18} />
          </button>
          <OpenFolder entry={entry} onOpen={setFolder} />
        </div>
      );
    }
    const said = note?.(entry) ?? null;
    return (
      <button type="button" class={cx('files-pick-row', on && 'files-pick-picked')} aria-pressed={on} onClick={() => toggle(entry)}>
        <Icon name={on ? 'square-check' : fileIcon('', entry.name)} size={18} />
        <span class="truncate">{entry.name}</span>
        {said ? <span class="files-pick-note">{said}</span> : null}
        <span class="files-pick-size">{formatSize(entry.size)}</span>
      </button>
    );
  };

  return (
    <Dialog
      open={slot.open}
      onClose={() => slot.done(null)}
      onClosed={slot.closed}
      title={title}
      size="md"
      class="files-pick"
      dismissable={!picked.size}
      footer={
        <>
          <Button variant="ghost" onClick={() => slot.done(null)}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" disabled={!picked.size} busy={busy} onClick={() => void finish()}>
            {confirmLabel(picked.size)}
          </Button>
        </>
      }
    >
      <Crumbs folder={folder} onOpen={setFolder} />
      <Browse listing={listing} folder={folder} shown={(entries) => entries} empty={t('core.files.empty')} row={row} />
    </Dialog>
  );
}
