// Files as references ('~/' tokens, docs/references-api.md): the suggestions
// (your files whose names hold the words typed, or the ones changed most
// recently when nothing is), a short name from the server's registry, the
// peek and large view (loaded when first shown), the Files link "Go to Files"
// opens, and the read-only copy for "Let people here see it?", which lets the
// place's people view and download the file. Files in folders mounted for you
// (OneDrive and other cloud folders included) work the same way. A file
// renamed or moved outside Aird reads "Moved or deleted"; its owner can point
// the reference at it again with "Find by name" (the `gone` part).
//   GET  /api/next/files/find?q=&limit=  {files: [{path, name, size, modified, folder}], partial}
//   GET  /api/next/files/stat?path=      {path, name, size, modified, folder}
//   POST /api/next/files/relink          {name, path} → {name, path, title}
import type { ComponentType } from 'preact';
import type { RefKindDef, RefKindExtras, RefOption, RefToken, ResolvedRef } from '@contracts/refs';
import { getEngine, isEngineError } from '@engine';
import { encodePath, fileIcon, formatSize, parentPath } from '@lib/files';
import { t } from '@lib/i18n';
import { serverName } from '@lib/refs/api';
import { previewOf } from './data/kinds';
import { isRaw, list, num, text } from './data/types';

/** A file of yours, as the server found it. */
export interface FoundFile {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  /** Milliseconds; 0 when unknown. */
  readonly modified: number;
  /** The folder it is in ('' for the top). */
  readonly folder: string;
}

export function toFound(raw: unknown): FoundFile | null {
  if (!isRaw(raw)) return null;
  const path = text(raw['path'])
    .split('/')
    .filter((part) => part !== '')
    .join('/');
  if (!path) return null;
  return { path, name: text(raw['name']) || path.split('/').pop() || path, size: num(raw['size']), modified: num(raw['modified']), folder: text(raw['folder']) || parentPath(path) };
}

/** Your files matching `q` (every word in the name), best first; recent ones for an empty `q`. */
export async function findFiles(q: string, limit: number, signal?: AbortSignal): Promise<readonly FoundFile[]> {
  const reply = await getEngine().http.get<unknown>('/api/next/files/find', { query: { q, limit: String(limit) }, ...(signal ? { signal } : {}) });
  return list(isRaw(reply) ? reply['files'] : null)
    .map(toFound)
    .filter((file): file is FoundFile => file !== null);
}

/** Size, date and folder of a file of yours; null when it isn't there any more. */
export async function statFile(path: string, signal?: AbortSignal): Promise<FoundFile | null> {
  try {
    return toFound(await getEngine().http.get<unknown>('/api/next/files/stat', { query: { path }, ...(signal ? { signal } : {}) }));
  } catch (error) {
    if (signal?.aborted) throw error;
    if (isEngineError(error, 'not_found')) return null;
    throw error;
  }
}

/** Point the reference `name` (yours) at `path` from now on ("Find by name"). */
export async function relinkFile(name: string, path: string): Promise<void> {
  await getEngine().http.post<unknown>('/api/next/files/relink', { name, path });
}

/** The icon for a file's kind (core icons only: the suggestions draw outside Files). */
export function fileKindIcon(name: string): string {
  const preview = previewOf(name);
  if (preview === 'video') return 'film';
  if (preview === 'audio') return 'music';
  return fileIcon('', name);
}

/** "Work/Q1 · 1.2 MB", or "Your files · 1.2 MB" at the top. */
export function fileSubtitle(file: Pick<FoundFile, 'folder' | 'size'>): string {
  const where = file.folder || t('files.ref.top');
  return t('files.ref.subtitle', { folder: where, size: formatSize(file.size) });
}

export function optionOf(file: FoundFile): RefOption {
  return { kind: 'file', id: file.path, title: file.name, subtitle: fileSubtitle(file), icon: fileKindIcon(file.name), personal: true };
}

async function searchFiles(textTyped: string, opts: { limit: number; signal: AbortSignal }): Promise<readonly RefOption[]> {
  const found = await findFiles(textTyped.trim(), opts.limit, opts.signal);
  return found.map(optionOf);
}

/** "Go to Files": the file in Files for its owner; the server's link (the /r/ page) for anyone else. */
export function fileHref(item: ResolvedRef): string {
  const entity = item.entity;
  if (!item.shareId && entity?.id) return `/files/${encodePath(entity.id)}`;
  return entity?.url || '/files/';
}

/** Whose file a reference is, and where: your own (by path), or a copy shared with the place. */
export function fileTarget(item: ResolvedRef): { readonly own: string } | { readonly share: string } | null {
  if (item.shareId) return { share: item.shareId };
  const path = item.entity?.id;
  return path ? { own: path } : null;
}

/** What "Moved or deleted" can offer: "Find by name", for the reference's owner. */
export interface RefGoneProps {
  readonly token: RefToken;
  readonly item: ResolvedRef;
}

export interface FileKindDef extends RefKindDef, RefKindExtras {
  /** Shown under "Moved or deleted file" (asked of the kit: see docs/build-notes/references-builders.md). */
  readonly gone: () => Promise<{ default: ComponentType<RefGoneProps> }>;
}

const fileKind: FileKindDef = {
  kind: 'file',
  icon: 'file',
  label: 'core.refs.kind.file',
  search: searchFiles,
  name: serverName,
  peek: () => import('./refs/peek'),
  view: () => import('./refs/peek').then((module) => ({ default: module.FileView })),
  gone: () => import('./refs/peek').then((module) => ({ default: module.FindByName })),
  href: fileHref,
  // The server builds the copy from the reference's own path ({path, name, size}); this is what it is asked for.
  snapshot: (option: RefOption) => Promise.resolve({ path: option.id }),
};

const defs: readonly RefKindDef[] = [fileKind];

export default defs;
