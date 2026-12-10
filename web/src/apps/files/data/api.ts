// What Files asks the server. The writes are the endpoints Android and
// aird-cli already use (/mkdir, /delete, /rename, /copy, /move): form posts
// that answer JSON when asked for it, plain text when they fail.
import { getEngine, isEngineError } from '@engine';
import { encodePath } from '@lib/files';
import { isRaw, list, num, text } from './types';

/** Why a write failed, in words the screen turns into a message. */
export type OpFailure = 'exists' | 'missing' | 'denied' | 'invalid' | 'too_large' | 'offline' | 'failed';

export class OpError extends Error {
  constructor(
    readonly failure: OpFailure,
    message: string,
  ) {
    super(message);
    this.name = 'OpError';
  }
}

/** The failure an error from the server means. */
export function failureOf(error: unknown): OpFailure {
  if (error instanceof OpError) return error.failure;
  if (isEngineError(error, 'conflict')) return 'exists';
  if (isEngineError(error, 'not_found')) return 'missing';
  if (isEngineError(error, 'forbidden') || isEngineError(error, 'disabled')) return 'denied';
  if (isEngineError(error, 'bad_request')) return 'invalid';
  if (isEngineError(error, 'too_large')) return 'too_large';
  if (isEngineError(error, 'offline') || isEngineError(error, 'timeout')) return 'offline';
  return 'failed';
}

function form(fields: Readonly<Record<string, string>>): URLSearchParams {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return body;
}

async function postForm(url: string, fields: Readonly<Record<string, string>>): Promise<unknown> {
  return getEngine().http.request<unknown>(url, { method: 'POST', body: form(fields) });
}

/** Make folder `name` in `parent`; the new folder's path. */
export async function makeFolder(parent: string, name: string): Promise<string> {
  const reply = await postForm('/mkdir', { parent, name });
  const path = isRaw(reply) ? text(reply['path']) : '';
  return path || (parent ? `${parent}/${name}` : name);
}

/** Give `path` a new name in the same folder. The old endpoint replaces what has that name, so callers check first. */
export async function renameEntry(path: string, newName: string): Promise<void> {
  await postForm('/rename', { path, new_name: newName });
}

/** Copy `path` to `dest` (a full path, which must not exist yet). */
export async function copyEntry(path: string, dest: string): Promise<void> {
  await postForm('/copy', { path, dest });
}

/** Move `path` to `dest` (a full path, which must not exist yet). */
export async function moveEntry(path: string, dest: string): Promise<void> {
  await postForm('/move', { path, dest });
}

export interface ItemResult {
  readonly path: string;
  readonly ok: boolean;
  /** The server's words when it refused. */
  readonly error: string;
}

/** Deletes sent at once. */
const DELETE_PARALLEL = 4;

/** The form a delete sends: a folder goes with all it holds. */
export function deleteForm(path: string): Record<string, string> {
  return { path, recursive: '1' };
}

async function deleteOne(path: string): Promise<ItemResult> {
  // An empty path is the person's whole top folder; never send it.
  if (!path || path === '/' || path === '.') return { path, ok: false, error: 'invalid' };
  try {
    await postForm('/delete', deleteForm(path));
    return { path, ok: true, error: '' };
  } catch (error) {
    // Gone already is what a delete wanted.
    if (isEngineError(error, 'not_found')) return { path, ok: true, error: '' };
    return { path, ok: false, error: error instanceof Error ? error.message : '' };
  }
}

/**
 * Delete files and folders (folders with all they hold), for good. One result
 * per path. Each goes through /delete, which refuses mount folders, read-only
 * mounts and read-only shared paths; /api/bulk checks none of those.
 */
export async function deleteEntries(paths: readonly string[]): Promise<readonly ItemResult[]> {
  const out: ItemResult[] = [];
  let next = 0;
  const worker = async () => {
    while (next < paths.length) {
      const path = paths[next++] ?? '';
      out.push(await deleteOne(path));
    }
  };
  await Promise.all(Array.from({ length: Math.min(DELETE_PARALLEL, paths.length) }, worker));
  return out;
}

/** The favourite folders and files, newest first. */
export async function readFavorites(signal?: AbortSignal): Promise<readonly string[]> {
  const reply = await getEngine().http.get<unknown>('/api/favorites', { signal });
  return list(isRaw(reply) ? reply['favorites'] : null).filter((path): path is string => typeof path === 'string');
}

/** Star or unstar `path`; whether it is a favourite now. */
export async function toggleFavorite(path: string): Promise<boolean> {
  const reply = await getEngine().http.post<unknown>('/api/favorites/toggle', { path });
  return isRaw(reply) && reply['favorited'] === true;
}

export interface FolderSize {
  readonly bytes: number;
  readonly files: number;
}

/** How much a folder holds, counted on the server (slow for big trees). */
export async function readFolderSize(path: string, signal?: AbortSignal): Promise<FolderSize> {
  const reply = await getEngine().http.get<unknown>('/api/folder-size', { query: { path }, signal, timeoutMs: 0 });
  const raw = isRaw(reply) ? reply : {};
  return { bytes: num(raw['bytes']), files: num(raw['files']) };
}

/** Files and folders zipped on the server, as one download. */
export async function downloadZip(
  paths: readonly string[],
  filename: string,
  options: { readonly signal?: AbortSignal; readonly onProgress?: (loaded: number, total: number | null) => void } = {},
): Promise<Blob> {
  return getEngine().http.request<Blob>('/api/download/zip', {
    method: 'POST',
    json: { paths, filename },
    // Asked for so a refusal comes back as words, not just its status.
    headers: { Accept: 'application/json' },
    expect: 'blob',
    timeoutMs: 0,
    signal: options.signal,
    onProgress: options.onProgress,
  });
}

/** The largest file the browser editor opens (the server's own limit). */
export const EDIT_MAX_BYTES = 50 * 1024 * 1024;

/** A file's bytes, for the viewer and the editor to decode (any encoding). */
export async function readBytes(
  path: string,
  options: { readonly signal?: AbortSignal; readonly onProgress?: (loaded: number, total: number | null) => void } = {},
): Promise<ArrayBuffer> {
  const blob = await getEngine().http.get<Blob>(`/files/${encodePath(path)}`, {
    query: { mode: 'raw' },
    // Asked for so a refusal comes back as words.
    headers: { Accept: 'application/json' },
    expect: 'blob',
    signal: options.signal,
    onProgress: options.onProgress,
    timeoutMs: 0,
  });
  return blob.arrayBuffer();
}

/** Save a text file the editor changed. */
export async function saveText(path: string, content: string): Promise<void> {
  await getEngine().http.post<unknown>('/edit', { path, content }, { timeoutMs: 120_000 });
}

/** Where a file is downloaded from (the old URL; Android uses it too). */
export function downloadUrl(path: string): string {
  return `/files/${encodePath(path)}?download=1`;
}

/** Where a file's bytes are read from for showing it in the page (images, video, audio, PDF). */
export function rawUrl(path: string): string {
  return `/files/${encodePath(path)}?mode=raw`;
}
