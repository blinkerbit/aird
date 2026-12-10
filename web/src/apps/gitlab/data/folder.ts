// The entries of a folder, as Files lists them (GET /api/files/<folder>).
// This is Aird's own listing, not GitLab's, so it goes through the engine: a
// 401 here really means signed out.
import { getEngine } from '@engine';
import { encodePath } from '@lib/files';
import { isRaw } from './api';

export interface Entry {
  readonly name: string;
  /** From the person's top folder. */
  readonly path: string;
  readonly isDir: boolean;
  readonly size: number;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Folders first, then files, each by name as people sort them (2 before 10). */
export function sortEntries(entries: readonly Entry[]): Entry[] {
  return [...entries].sort((a, b) => Number(b.isDir) - Number(a.isDir) || collator.compare(a.name, b.name));
}

export function toEntries(folder: string, reply: unknown): Entry[] {
  const files = isRaw(reply) && Array.isArray(reply['files']) ? (reply['files'] as readonly unknown[]) : [];
  const entries = files.filter(isRaw).flatMap((raw) => {
    const name = typeof raw['name'] === 'string' ? raw['name'] : '';
    if (!name || name.includes('/') || name === '.' || name === '..') return [];
    const size = typeof raw['size_bytes'] === 'number' ? raw['size_bytes'] : 0;
    return [{ name, path: folder ? `${folder}/${name}` : name, isDir: raw['is_dir'] === true, size }];
  });
  return sortEntries(entries);
}

export async function readFolder(path: string, signal?: AbortSignal): Promise<Entry[]> {
  const reply = await getEngine().http.get<unknown>(`/api/files/${encodePath(path)}`, signal ? { signal } : {});
  return toEntries(path, reply);
}
