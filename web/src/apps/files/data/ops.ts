// Changes to files and folders, shown at once and undoable where they can be:
// a delete waits out its Undo window before it is sent (deletes are for good),
// a move or rename is moved back, a copy is deleted again.
import { navigate } from '@shell';
import { getEngine } from '@engine';
import { toast, UNDO_MS } from '@kit/toast';
import { encodePath, joinPath, parentPath } from '@lib/files';
import { t } from '@lib/i18n';
import type { MessageKey } from '@contracts/ui';
import * as api from './api';
import { failureOf, type OpFailure } from './api';
import { dropFavorites, moveFavorites } from './favorites';
import { folderState, invalidate, loadFolder, patchFolder, setHidden } from './folders';
import { baseName, type FileEntry } from './types';

/** The longest name the server takes. */
export const NAME_MAX = 255;

/** Why `name` can't be used in a folder holding `siblings`, or null when it can. `self` is the entry being renamed. */
export function nameProblem(name: string, siblings: readonly FileEntry[], self: string | null = null): string | null {
  const trimmed = name.trim();
  if (!trimmed) return t('files.name.empty');
  if (trimmed === '.' || trimmed === '..' || /[/\\]/.test(trimmed)) return t('files.name.slash');
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return t('files.name.control');
  if (trimmed.length > NAME_MAX) return t('files.name.long', { count: NAME_MAX });
  const clash = siblings.find((entry) => entry.name === trimmed && entry.path !== self);
  if (clash) return clash.isDir ? t('files.name.folderExists') : t('files.name.fileExists');
  return null;
}

/** 'report.pdf' → 'report (2).pdf', the first number not in `taken`. */
export function freeName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const hasExtension = dot > 0 && dot < name.length - 1;
  const stem = hasExtension ? name.slice(0, dot) : name;
  const extension = hasExtension ? name.slice(dot) : '';
  const numbered = /^(.*) \((\d+)\)$/.exec(stem);
  const base = numbered?.[1] ?? stem;
  for (let index = numbered ? Number(numbered[2]) + 1 : 2; ; index += 1) {
    const candidate = `${base} (${index})${extension}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** What a failure means to the person. */
export function explain(failure: OpFailure): string {
  return t(`files.failure.${failure}`);
}

function plural(key: MessageKey, count: number, params: Readonly<Record<string, string | number>> = {}): string {
  return t(key, { count, ...params });
}

/** The folder's name for messages: 'Files' for the top. */
export function folderLabel(path: string): string {
  return path ? baseName(path) : t('files.home');
}

function folderUrl(path: string): string {
  return `/files/${encodePath(path)}${path ? '/' : ''}`;
}

/** Entries of a folder as last read, after reading it when it was never read. */
async function entriesOf(folder: string): Promise<readonly FileEntry[]> {
  await loadFolder(folder).catch(() => undefined);
  return folderState(folder).value.folder?.entries ?? [];
}

/** Run `work` over `items`, a few at a time. */
async function each<T, R>(items: readonly T[], work: (item: T) => Promise<R>, limit = 4): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array<PromiseSettledResult<R>>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      const item = items[index] as T;
      try {
        results[index] = { status: 'fulfilled', value: await work(item) };
      } catch (error) {
        results[index] = { status: 'rejected', reason: error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function firstFailure(results: readonly PromiseSettledResult<unknown>[]): OpFailure | null {
  const failed = results.find((result) => result.status === 'rejected');
  return failed ? failureOf(failed.reason) : null;
}

// -- New folder and rename ----------------------------------------------------------

/** Make a folder; its path. Throws an OpError-like failure the dialog shows. */
export async function createFolder(parent: string, name: string): Promise<string> {
  const path = await api.makeFolder(parent, name.trim());
  const entry: FileEntry = { path, name: baseName(path), isDir: true, size: 0, childCount: 0, modified: Date.now(), shared: false, tags: [] };
  patchFolder(parent, (entries) => [...entries.filter((item) => item.path !== path), entry]);
  invalidate([parent]);
  return path;
}

function renamed(entry: FileEntry, name: string): FileEntry {
  return { ...entry, name, path: joinPath(parentPath(entry.path), name) };
}

/** Give an entry a new name, with Undo. Resolves with its new path. */
export async function renameEntry(entry: FileEntry, newName: string): Promise<string> {
  const name = newName.trim();
  const folder = parentPath(entry.path);
  const siblings = await entriesOf(folder);
  // The old endpoint replaces whatever has the new name: never let it.
  const problem = nameProblem(name, siblings, entry.path);
  if (problem) throw new Error(problem);
  await api.renameEntry(entry.path, name);
  const after = renamed(entry, name);
  patchFolder(folder, (entries) => entries.map((item) => (item.path === entry.path ? after : item)));
  invalidate([folder]);
  void moveFavorites(entry.path, after.path);
  toast({
    message: t('files.renamed', { name }),
    tone: 'success',
    undo: async () => {
      const now = await entriesOf(folder);
      if (now.some((item) => item.name === entry.name)) {
        toast({ message: t('files.undoBlocked', { name: entry.name }), tone: 'error' });
        return;
      }
      await api.renameEntry(after.path, entry.name);
      patchFolder(folder, (entries) => entries.map((item) => (item.path === after.path ? entry : item)));
      invalidate([folder]);
      void moveFavorites(after.path, entry.path);
    },
  });
  return after.path;
}

// -- Move and copy -------------------------------------------------------------------

export type Transfer = 'move' | 'copy';

/** How to treat names already in the destination. */
export type ConflictChoice = 'keep-both' | 'skip';

export interface Plan {
  readonly source: FileEntry;
  readonly dest: string;
}

/** Paths that can't go into `dest`: the folder itself or one inside it, or (moves) what is already there. */
export function blockedFor(kind: Transfer, entries: readonly FileEntry[], dest: string): readonly FileEntry[] {
  return entries.filter((entry) => {
    if (entry.isDir && (dest === entry.path || dest.startsWith(`${entry.path}/`))) return true;
    return kind === 'move' && parentPath(entry.path) === dest;
  });
}

/** Where each entry lands in `dest`, and which names are taken there already. */
export async function planTransfer(kind: Transfer, entries: readonly FileEntry[], dest: string): Promise<{ plans: Plan[]; clashes: FileEntry[]; names: string[] }> {
  const blocked = new Set(blockedFor(kind, entries, dest).map((entry) => entry.path));
  const there = await entriesOf(dest);
  const taken = new Set(there.map((entry) => entry.name));
  const plans: Plan[] = [];
  const clashes: FileEntry[] = [];
  for (const entry of entries) {
    if (blocked.has(entry.path)) continue;
    if (taken.has(entry.name)) clashes.push(entry);
    plans.push({ source: entry, dest: joinPath(dest, entry.name) });
  }
  return { plans, clashes, names: [...taken] };
}

/** Plans with clashing names renamed ('keep-both') or left out ('skip'). */
export function resolveClashes(plans: readonly Plan[], there: readonly string[], choice: ConflictChoice): Plan[] {
  const taken = new Set(there);
  const out: Plan[] = [];
  for (const plan of plans) {
    const folder = parentPath(plan.dest);
    const name = baseName(plan.dest);
    if (taken.has(name)) {
      if (choice === 'skip') continue;
      const free = freeName(name, taken);
      taken.add(free);
      out.push({ ...plan, dest: joinPath(folder, free) });
    } else {
      taken.add(name);
      out.push(plan);
    }
  }
  return out;
}

/** Move or copy as planned; a toast says how it went, with Undo and a way to the folder. */
export async function runTransfer(kind: Transfer, plans: readonly Plan[], dest: string): Promise<void> {
  if (!plans.length) return;
  const sources = [...new Set(plans.map((plan) => parentPath(plan.source.path)))];
  if (kind === 'move') {
    // Gone from where they were at once; back if the move fails.
    for (const folder of sources) {
      const moving = new Set(plans.filter((plan) => parentPath(plan.source.path) === folder).map((plan) => plan.source.path));
      patchFolder(folder, (entries) => entries.filter((entry) => !moving.has(entry.path)));
    }
  }
  const send = kind === 'move' ? api.moveEntry : api.copyEntry;
  const results = await each(plans, (plan) => send(plan.source.path, plan.dest));
  const done = plans.filter((_, index) => results[index]?.status === 'fulfilled');
  invalidate([...sources, dest]);
  if (kind === 'move') for (const plan of done) void moveFavorites(plan.source.path, plan.dest);
  const failure = firstFailure(results);
  if (failure) {
    toast({
      message: t(kind === 'move' ? 'files.moveFailed' : 'files.copyFailed', { failed: plans.length - done.length, count: plans.length, reason: explain(failure) }),
      tone: 'error',
    });
  }
  if (!done.length) return;
  const where = folderLabel(dest);
  toast({
    message: plural(kind === 'move' ? 'files.moved' : 'files.copied', done.length, { folder: where }),
    tone: 'success',
    action: { label: t('files.openFolder'), run: () => navigate(folderUrl(dest)) },
    undo: async () => {
      if (kind === 'move') {
        await each(done, (plan) => api.moveEntry(plan.dest, plan.source.path));
        for (const plan of done) void moveFavorites(plan.dest, plan.source.path);
      } else {
        await api.deleteEntries(done.map((plan) => plan.dest));
      }
      invalidate([...sources, dest]);
    },
  });
}

// -- Delete ---------------------------------------------------------------------------

interface PendingDelete {
  readonly entries: readonly FileEntry[];
  readonly timer: ReturnType<typeof setTimeout>;
}

const pending = new Set<PendingDelete>();
/** Paths whose delete request is out and not answered yet. */
const sending = new Set<string>();

function hideIn(entries: readonly FileEntry[], hidden: boolean): void {
  const byFolder = new Map<string, string[]>();
  for (const entry of entries) {
    const folder = parentPath(entry.path);
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), entry.path]);
  }
  for (const [folder, paths] of byFolder) setHidden(folder, paths, hidden);
}

async function sendDelete(entries: readonly FileEntry[]): Promise<void> {
  const folders = [...new Set(entries.map((entry) => parentPath(entry.path)))];
  const paths = entries.map((entry) => entry.path);
  for (const path of paths) sending.add(path);
  try {
    const results = await api.deleteEntries(paths);
    const failed = new Set(results.filter((result) => !result.ok).map((result) => result.path));
    const gone = new Set(paths.filter((path) => !failed.has(path)));
    for (const folder of folders) patchFolder(folder, (list) => list.filter((entry) => !gone.has(entry.path)));
    hideIn(entries, false);
    void dropFavorites([...gone]);
    if (failed.size) {
      const first = results.find((result) => !result.ok);
      toast({ message: t('files.deleteFailed', { failed: failed.size, count: entries.length, reason: first?.error || explain('failed') }), tone: 'error' });
    }
  } catch (error) {
    hideIn(entries, false);
    toast({ message: t('files.deleteFailed', { failed: entries.length, count: entries.length, reason: explain(failureOf(error)) }), tone: 'error' });
  } finally {
    for (const path of paths) sending.delete(path);
    invalidate(folders);
  }
}

/**
 * Delete for good, after the Undo window: the entries disappear at once and
 * the delete is sent when the toast's Undo is no longer offered. Hiding or
 * closing the page inside the window sends it then (see commitDeletes and
 * flushDeletes).
 */
export function deleteLater(entries: readonly FileEntry[]): void {
  if (!entries.length) return;
  hideIn(entries, true);
  let undone = false;
  const item: PendingDelete = {
    entries,
    timer: setTimeout(() => {
      pending.delete(item);
      if (!undone) void sendDelete(entries);
    }, UNDO_MS),
  };
  pending.add(item);
  const first = entries[0];
  toast({
    message: entries.length === 1 && first ? t('files.deletedOne', { name: first.name }) : plural('files.deleted', entries.length),
    timeoutMs: UNDO_MS,
    undo: () => {
      undone = true;
      clearTimeout(item.timer);
      pending.delete(item);
      hideIn(entries, false);
    },
  });
}

/** Whether a delete is waiting out its Undo window. */
export function deletesPending(): boolean {
  return pending.size > 0;
}

/** Send the deletes waiting out their Undo window now (the page is being hidden). */
export function commitDeletes(): void {
  for (const item of [...pending]) {
    clearTimeout(item.timer);
    pending.delete(item);
    void sendDelete(item.entries);
  }
}

/**
 * The page is going away: send the deletes not yet answered, as beacons the
 * browser delivers after the page is gone (one small form each, so they fit
 * the browser's 64 KiB for such requests; past that they are dropped and the
 * entries come back next time).
 */
export function flushDeletes(): void {
  const paths = new Set(sending);
  for (const item of pending) {
    clearTimeout(item.timer);
    for (const entry of item.entries) paths.add(entry.path);
  }
  pending.clear();
  const xsrf = getEngine().http.xsrf();
  for (const path of paths) {
    if (!path) continue;
    // A beacon can't carry headers: the XSRF token goes in the form, as Tornado accepts.
    const body = new URLSearchParams({ ...api.deleteForm(path), _xsrf: xsrf });
    if (!navigator.sendBeacon('/delete', body)) break;
  }
}

/** Tests: drop deletes waiting to be sent. */
export function resetOpsForTests(): void {
  for (const item of pending) clearTimeout(item.timer);
  pending.clear();
  sending.clear();
}
