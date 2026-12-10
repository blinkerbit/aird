// Files shared into chat from elsewhere ("Send to chat" in Files), queued the
// way the old page reads them: sessionStorage 'aird.chat.pendingAttachBatch'
// ([{path, isDir}]), the URL (?attach=<path>&attachDir=1) or sessionStorage
// 'aird.chat.pendingAttach' ({path, isDir}). Each is taken once.
import { signal } from '@preact/signals';
import { readRaw, writeRaw } from '@lib/storage';

const BATCH_KEY = 'aird.chat.pendingAttachBatch';
const ONE_KEY = 'aird.chat.pendingAttach';

export interface SharedPath {
  /** Relative to the person's files, no leading slash. */
  readonly path: string;
  readonly isDir: boolean;
}

/** Paths waiting for a conversation to be picked (or for the composer to take them). */
export const pendingShares = signal<readonly SharedPath[]>([]);

/** "a/./b/../c/" → "a/c", as the old chat page's normalizeRel did. */
export function normalizeRel(path: string): string {
  const parts: string[] = [];
  for (const seg of String(path || '').replaceAll('\\', '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

function parseList(raw: string | null): SharedPath[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    const list = Array.isArray(value) ? value : [value];
    return list
      .map((item) => {
        const entry = item as { path?: unknown; isDir?: unknown } | null;
        return { path: normalizeRel(typeof entry?.path === 'string' ? entry.path : ''), isDir: entry?.isDir === true };
      })
      .filter((item) => item.path);
  } catch {
    return [];
  }
}

/** Take whatever was queued for this page (once). */
export function takeShares(search: URLSearchParams): SharedPath[] {
  const batch = parseList(readRaw(BATCH_KEY, 'session'));
  if (batch.length) {
    writeRaw(BATCH_KEY, null, 'session');
    return batch;
  }
  const attach = search.get('attach');
  if (attach) {
    const path = normalizeRel(attach);
    return path ? [{ path, isDir: search.get('attachDir') === '1' }] : [];
  }
  const one = parseList(readRaw(ONE_KEY, 'session'));
  if (one.length) writeRaw(ONE_KEY, null, 'session');
  return one;
}
