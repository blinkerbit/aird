// Aird paths and the page's own URLs. A path is relative to the person's top
// folder, '/'-separated, '' being the top. /gitlab?path=<folder> is the deep
// link Files uses; tab, open (an entry of that folder, or '.' for the folder
// itself) and mr add to it.
import { encodePath, joinPath, parentPath } from '@lib/files';

export { joinPath, parentPath };

export type Tab = 'overview' | 'files' | 'mrs' | 'board';
export const TABS: readonly Tab[] = ['overview', 'files', 'mrs', 'board'];

/** `open` for the folder's own comments (no entry can be called '.'). */
export const THIS_FOLDER = '.';

/** Without slashes at either end: '/a/b/' → 'a/b'. */
export function trimSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '/') start++;
  while (end > start && value[end - 1] === '/') end--;
  return value.slice(start, end);
}

/** Without slashes at the end: 'https://gitlab.com/' → 'https://gitlab.com'. */
export function trimEndSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
}

/**
 * A folder from the URL or a form, as the server's own page reads it:
 * backslashes become slashes, empty and '.' parts go, and any '..' means the top.
 */
export function cleanPath(raw: string | undefined | null): string {
  const parts = (raw ?? '')
    .replaceAll('\\', '/')
    .split('/')
    .filter((part) => part !== '' && part !== '.');
  return parts.includes('..') ? '' : parts.join('/');
}

/** The last part of a path ('' for the top). */
export function baseName(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? path : path.slice(slash + 1);
}

export interface Crumb {
  readonly name: string;
  readonly path: string;
}

/** Each folder from the top down to `path`, the top ('') first. */
export function crumbsOf(path: string): Crumb[] {
  const parts = path ? path.split('/') : [];
  return [{ name: '', path: '' }, ...parts.map((name, index) => ({ name, path: parts.slice(0, index + 1).join('/') }))];
}

export function tabOf(raw: string | undefined): Tab {
  return TABS.find((tab) => tab === raw) ?? 'overview';
}

/** A merge request number from the URL, or null. */
export function mrOf(raw: string | undefined): number | null {
  if (!raw || !/^\d{1,9}$/.test(raw)) return null;
  const iid = Number(raw);
  return iid > 0 ? iid : null;
}

/** An entry name from the URL: one path part, or THIS_FOLDER. */
export function openOf(raw: string | undefined): string | null {
  if (raw === undefined || raw === '') return null;
  if (raw === THIS_FOLDER) return raw;
  return raw.includes('/') || raw.includes('\\') || raw === '..' ? null : raw;
}

export interface Place {
  readonly path: string;
  readonly tab: Tab;
  /** An entry of the folder whose comments are open (Files tab), THIS_FOLDER for the folder's own. */
  readonly open?: string | null;
  /** A merge request open on the Merge requests tab. */
  readonly mr?: number | null;
}

/** /gitlab?path=…&tab=…&open=…&mr=…, leaving out what is at its default. */
export function gitlabHref(place: Place): string {
  const params = new URLSearchParams();
  if (place.path) params.set('path', place.path);
  if (place.tab !== 'overview') params.set('tab', place.tab);
  if (place.open && place.tab === 'files') params.set('open', place.open);
  if (place.mr && place.tab === 'mrs') params.set('mr', String(place.mr));
  const search = params.toString();
  return search ? `/gitlab?${search}` : '/gitlab';
}

/** Where Files shows a folder (/files/Work/) or a file (/files/Work/report.pdf). */
export function filesHref(path: string, isDir: boolean): string {
  if (!path) return '/files/';
  return isDir ? `/files/${encodePath(path)}/` : `/files/${encodePath(path)}`;
}
