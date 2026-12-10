// Sorting, grouping and searching a share's files on the guest page.
import type { GuestFile } from './boot';

export type SortBy = 'name' | 'newest' | 'largest';

export interface FileGroup {
  /** The folder ('' for the top), as shared. */
  readonly folder: string;
  readonly files: readonly GuestFile[];
}

export function baseName(path: string): string {
  const parts = path.split('/');
  return parts[parts.length - 1] || path;
}

export function folderOf(path: string): string {
  const at = path.lastIndexOf('/');
  return at > 0 ? path.slice(0, at) : '';
}

/** The folder every file is in, so headings can leave it out ('' when none). */
export function commonFolder(paths: readonly string[]): string {
  if (!paths.length) return '';
  let common = folderOf(paths[0] ?? '');
  for (const path of paths) {
    while (common && path !== common && !path.startsWith(`${common}/`)) common = folderOf(common);
    if (!common) return '';
  }
  return common;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function sortFiles(files: readonly GuestFile[], by: SortBy): GuestFile[] {
  const list = [...files];
  if (by === 'newest') list.sort((a, b) => (b.modified ?? -1) - (a.modified ?? -1) || collator.compare(a.path, b.path));
  else if (by === 'largest') list.sort((a, b) => (b.size ?? -1) - (a.size ?? -1) || collator.compare(a.path, b.path));
  else list.sort((a, b) => collator.compare(folderOf(a.path), folderOf(b.path)) || collator.compare(baseName(a.path), baseName(b.path)));
  return list;
}

export function matchesText(file: GuestFile, text: string): boolean {
  const q = text.trim().toLowerCase();
  return !q || file.path.toLowerCase().includes(q);
}

/** Files by folder, folders in name order (files keep the order given). */
export function groupByFolder(files: readonly GuestFile[]): FileGroup[] {
  const groups = new Map<string, GuestFile[]>();
  for (const file of files) {
    const folder = folderOf(file.path);
    const list = groups.get(folder) ?? [];
    list.push(file);
    groups.set(folder, list);
  }
  return [...groups.entries()].sort(([a], [b]) => collator.compare(a, b)).map(([folder, list]) => ({ folder, files: list }));
}

export type PreviewKind = 'image' | 'video' | 'audio' | 'pdf' | 'text';

const PREVIEW: ReadonlyArray<readonly [PreviewKind, ReadonlySet<string>]> = [
  ['image', new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico'])],
  ['video', new Set(['mp4', 'webm', 'm4v', 'mov', 'ogv'])],
  ['audio', new Set(['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac'])],
  ['pdf', new Set(['pdf'])],
  ['text', new Set(['txt', 'md', 'log', 'csv', 'tsv', 'json', 'yml', 'yaml', 'toml', 'ini', 'py', 'js', 'ts', 'tsx', 'jsx', 'css', 'go', 'rs', 'java', 'c', 'h', 'cpp', 'sh', 'sql'])],
];

/**
 * How the browser can show a file, or null (download only). Never HTML or SVG:
 * they would run as this site.
 */
export function previewKind(path: string): PreviewKind | null {
  const name = baseName(path);
  const dot = name.lastIndexOf('.');
  if (dot < 1) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  return PREVIEW.find(([, extensions]) => extensions.has(extension))?.[0] ?? null;
}
