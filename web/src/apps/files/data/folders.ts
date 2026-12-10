// Folders as the screen sees them: each one read from the server once, kept
// while the tab is open, read again in the background when it is shown again
// or after a change, so going back up the tree is instant.
import { signal, type ReadonlySignal, type Signal } from '@preact/signals';
import { getEngine, isEngineError } from '@engine';
import { encodePath, parentPath } from '@lib/files';
import { toFolder, type FileEntry, type Folder } from './types';

export type FolderStatus = 'loading' | 'ready' | 'failed' | 'missing' | 'forbidden';

export interface FolderState {
  readonly status: FolderStatus;
  /** The last good copy, kept while a refresh runs or fails. */
  readonly folder: Folder | null;
  /** A refresh is running over a copy already shown. */
  readonly refreshing: boolean;
  /** Why it failed, for the error state. */
  readonly error: string;
}

const INITIAL: FolderState = { status: 'loading', folder: null, refreshing: false, error: '' };
/** Folders read this long ago are read again when shown. */
const FRESH_MS = 5_000;
/** At most this many folders are kept. */
const KEEP = 64;

interface Entry {
  readonly state: Signal<FolderState>;
  loadedAt: number;
  running: Promise<void> | null;
  /** A forced read asked for while one was on its way: it runs once that one is done. */
  again: Promise<void> | null;
  /** Entries hidden while a delete waits out its Undo window. */
  hidden: ReadonlySet<string>;
}

const folders = new Map<string, Entry>();
/** Bumped on every change to any folder, for views that span folders (favorites). */
export const foldersVersion = signal(0);

function entryFor(path: string): Entry {
  let entry = folders.get(path);
  if (!entry) {
    entry = { state: signal(INITIAL), loadedAt: 0, running: null, again: null, hidden: new Set() };
    folders.set(path, entry);
    if (folders.size > KEEP) {
      const oldest = folders.keys().next().value;
      if (oldest !== undefined && oldest !== path) folders.delete(oldest);
    }
  }
  return entry;
}

function failedStatus(error: unknown): FolderStatus {
  if (isEngineError(error, 'not_found')) return 'missing';
  if (isEngineError(error, 'forbidden')) return 'forbidden';
  return 'failed';
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : '';
}

async function read(path: string, entry: Entry): Promise<void> {
  const before = entry.state.value;
  entry.state.value = before.folder ? { ...before, refreshing: true } : { ...INITIAL };
  try {
    const reply = await getEngine().http.get<unknown>(`/api/files/${encodePath(path)}`);
    entry.loadedAt = Date.now();
    entry.state.value = { status: 'ready', folder: toFolder(path, reply), refreshing: false, error: '' };
    foldersVersion.value += 1;
  } catch (error) {
    const status = failedStatus(error);
    // A refresh that fails keeps what was shown (marked stale by the screen).
    const keep = status === 'failed' ? entry.state.value.folder : null;
    entry.state.value = { status: keep ? 'ready' : status, folder: keep, refreshing: false, error: reason(error) };
    if (keep) throw error;
  } finally {
    entry.running = null;
  }
}

/**
 * Read `path` now, or join a read already running. Forced, it never settles
 * for a read that may have started before the change it is asked to show: it
 * reads once more after that one. Rejects only when a shown copy could not be
 * refreshed.
 */
export function loadFolder(path: string, force = false): Promise<void> {
  const entry = entryFor(path);
  if (entry.running) {
    if (!force) return entry.running;
    entry.again ??= entry.running
      .catch(() => undefined)
      .then(() => {
        entry.again = null;
        return loadFolder(path, true);
      });
    return entry.again;
  }
  if (!force && entry.state.value.status === 'ready' && Date.now() - entry.loadedAt < FRESH_MS) return Promise.resolve();
  entry.running = read(path, entry);
  return entry.running;
}

/** The folder's state; reading it starts a load when needed. */
export function folderState(path: string): ReadonlySignal<FolderState> {
  return entryFor(path).state;
}

/** The entries shown for a folder: what the server listed, less any waiting to be deleted. */
export function visibleEntries(state: FolderState, path: string): readonly FileEntry[] {
  const hidden = folders.get(path)?.hidden;
  const entries = state.folder?.entries ?? [];
  return hidden?.size ? entries.filter((entry) => !hidden.has(entry.path)) : entries;
}

/** Hide (or show again) entries while a delete waits out its Undo window. */
export function setHidden(folder: string, paths: readonly string[], hidden: boolean): void {
  const entry = entryFor(folder);
  const next = new Set(entry.hidden);
  for (const path of paths) {
    if (hidden) next.add(path);
    else next.delete(path);
  }
  entry.hidden = next;
  // A new state object makes the screen draw again.
  entry.state.value = { ...entry.state.value };
}

/** Change a folder's copy at once (an entry renamed, added or gone), before the server's answer. */
export function patchFolder(path: string, change: (entries: readonly FileEntry[]) => readonly FileEntry[]): void {
  const entry = folders.get(path);
  const folder = entry?.state.value.folder;
  if (!entry || !folder) return;
  entry.state.value = { ...entry.state.value, folder: { ...folder, entries: change(folder.entries) } };
  foldersVersion.value += 1;
}

/** Mark folders as changed: those shown read again now, the others when next shown. */
export function invalidate(paths: readonly string[]): void {
  for (const path of new Set(paths)) {
    const entry = folders.get(path);
    if (!entry) continue;
    entry.loadedAt = 0;
    void loadFolder(path, true).catch(() => undefined);
  }
}

/** The entry at `path` as its folder was last read, or null when that folder isn't known. */
export function entryAt(path: string): FileEntry | null {
  const folder = folders.get(parentPath(path))?.state.value.folder;
  return folder?.entries.find((entry) => entry.path === path) ?? null;
}

/** Tests: forget every folder. */
export function resetFoldersForTests(): void {
  folders.clear();
  foldersVersion.value = 0;
}
