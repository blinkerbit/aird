// How Files names things to the rest of the app: URLs, entity refs for the
// actions layer and drags, and what the server lets this person do.
import type { ActionContext } from '@contracts/actions';
import type { EntityRef } from '@contracts/wire.generated';
import { useMe } from '@shell';
import { encodePath } from '@lib/files';
import { entryAt } from './folders';
import { baseName, type FileEntry } from './types';

export const FILE_KIND = 'files.path';

/** A folder's page: /files/Work/Q1/ ('' is /files/). */
export function folderUrl(path: string): string {
  return path ? `/files/${encodePath(path)}/` : '/files/';
}

/** A file's page: /files/Work/report.pdf. */
export function fileUrl(path: string): string {
  return `/files/${encodePath(path)}`;
}

export function entryUrl(entry: Pick<FileEntry, 'path' | 'isDir'>): string {
  return entry.isDir ? folderUrl(entry.path) : fileUrl(entry.path);
}

/** The editor's page for a text file. */
export function editUrl(path: string): string {
  return `/edit/${encodePath(path)}`;
}

export function refOf(entry: FileEntry): EntityRef {
  return { kind: FILE_KIND, id: entry.path, title: entry.name, url: entryUrl(entry) };
}

/** Whether every selected item is a Files path (and there is at least one). */
export function isFilesSelection(ctx: ActionContext): boolean {
  return ctx.selection.length > 0 && ctx.selection.every((ref) => ref.kind === FILE_KIND);
}

/** The selected paths' entries, as their folders were last read (a ref alone when not). */
export function selectedEntries(ctx: ActionContext): FileEntry[] {
  return ctx.selection
    .filter((ref) => ref.kind === FILE_KIND)
    .map(
      (ref) =>
        entryAt(ref.id) ?? {
          path: ref.id,
          name: ref.title ?? baseName(ref.id),
          isDir: ref.url?.endsWith('/') ?? false,
          size: 0,
          childCount: null,
          modified: 0,
          shared: false,
          tags: [],
        },
    );
}

/**
 * Whether the server lets this person do something (its feature flags, as
 * /api/me reports them). A flag the server doesn't report counts as on: the
 * server still says no if it disagrees.
 */
export function allowed(flag: string): boolean {
  return useMe()?.flags[flag] !== false;
}

/** Whether a plugin (OneDrive, GitLab) is on for this person. */
export function pluginOn(plugin: string): boolean {
  return useMe()?.plugins[plugin] === true;
}

/** Paths under another person's files ('@ana/…', reached through their tags) can't be tagged or starred here. */
export function isOwnPath(path: string): boolean {
  return !path.startsWith('@');
}

/** The mount at the top of `path` ('Media' for 'Media/2024/a.jpg'), as the top folder lists it, or null. */
function mountOf(path: string): FileEntry | null {
  const top = path.split('/')[0] ?? '';
  const entry = top ? entryAt(top) : null;
  return entry?.mount ? entry : null;
}

/** An admin's mount folder itself (it stays where the admin put it). */
export function isMountRoot(entry: Pick<FileEntry, 'mount'>): boolean {
  return entry.mount === true;
}

/** Whether things in `path` may change: false inside a read-only mount (when the top folder has been read). */
export function writableAt(path: string): boolean {
  return mountOf(path)?.writable !== false;
}

/** Whether an entry may be renamed, moved or deleted: not a mount folder, not in a read-only mount. */
export function changeable(entry: FileEntry): boolean {
  return !isMountRoot(entry) && writableAt(entry.path);
}
