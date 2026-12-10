// Inline path autocomplete for the composer, as on the old page: a word that
// looks like a path ("docs/", "./notes", ".env") lists matching files and
// folders from the person's Aird, and Tab completes it bash-style. The
// composer owns the popup; these helpers match, list (cached for 8 s) and
// complete.
import { chatApi } from '../../data/api';
import {
  commonPrefix,
  type FolderEntry,
  formatRelPath,
  joinRel,
  matchFiles,
  normalizeRel,
  parsePathInput,
  restyleCompleted,
} from './paths';

export interface PathHit {
  /** The entry's own name. */
  readonly name: string;
  readonly isDir: boolean;
  /** Path from the person's root, no slash at either end: what to stage. */
  readonly rel: string;
  /**
   * Text that replaces the typed word: the completed path in the style the
   * person typed ("./x", "/x" or "x"; "~/" dropped), folders ending in "/".
   */
  readonly insert: string;
}

/** The word at the caret and where it sits in the text. */
export interface PathWord {
  readonly word: string;
  readonly start: number;
  readonly end: number;
}

/** Most suggestions shown for one word. */
export const SUGGEST_LIMIT = 24;
const CACHE_MS = 8000;
const URL_START = /^[a-z]+:\/\//i;
const DOT_NAME = /^\.[\w-]/;
const SPACE = /\s/;

/**
 * True for a word that looks like a path: it has a slash or backslash, or
 * starts with "./", "../" or ".name". Never a URL, a mention or a mailto link.
 */
export function looksLikePath(word: string): boolean {
  const w = word.trim();
  if (!w || w.startsWith('@') || w.toLowerCase().startsWith('mailto:') || URL_START.test(w)) return false;
  return w.includes('/') || w.includes('\\') || DOT_NAME.test(w);
}

/** The word that ends at `caret` (back to the last space, tab or line break); null right after a space. */
export function pathWordAt(text: string, caret: number = text.length): PathWord | null {
  const end = Math.min(Math.max(caret, 0), text.length);
  let start = end;
  while (start > 0 && !SPACE.test(text.charAt(start - 1))) start -= 1;
  if (start === end) return null;
  return { word: text.slice(start, end), start, end };
}

const listings = new Map<string, { readonly files: readonly FolderEntry[]; readonly at: number }>();

interface Cycle {
  /** The text the last step returned: a call with this word steps on. */
  readonly text: string;
  readonly word: string;
  readonly dir: string;
  readonly entries: readonly FolderEntry[];
  readonly index: number;
}

let cycle: Cycle | null = null;

/** Forget cached folder listings and any Tab cycle in progress. */
export function clearPathCache(): void {
  listings.clear();
  cycle = null;
}

function missing(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 400 || status === 403 || status === 404;
}

/**
 * A folder's entries, cached for 8 s. A folder that doesn't exist (or isn't a
 * folder) lists as empty; other failures, aborts included, reject.
 */
export async function listFolderCached(rel: string, signal?: AbortSignal): Promise<readonly FolderEntry[]> {
  const key = normalizeRel(rel);
  const cached = listings.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.files;
  let files: readonly FolderEntry[] = [];
  try {
    const data = await chatApi.listFolder(key, signal);
    const list: unknown = data.files;
    files = Array.isArray(list) ? (list as FolderEntry[]) : [];
  } catch (error) {
    if (!missing(error)) throw error;
  }
  listings.set(key, { files, at: Date.now() });
  return files;
}

function hitFor(word: string, dir: string, entry: FolderEntry): PathHit {
  const isDir = entry.is_dir;
  return {
    name: entry.name,
    isDir,
    rel: joinRel(dir, entry.name),
    insert: restyleCompleted(word, formatRelPath(dir, entry.name, isDir)),
  };
}

/** Up to 24 files and folders whose names start like the word's last part, A to Z. */
export async function suggestPaths(word: string, signal?: AbortSignal): Promise<PathHit[]> {
  const { dir, prefix } = parsePathInput(word);
  const folder = normalizeRel(dir);
  const files = await listFolderCached(folder, signal);
  return matchFiles(files, prefix)
    .slice(0, SUGGEST_LIMIT)
    .map((entry) => hitFor(word, folder, entry));
}

function stepCycle(from: Cycle, step: number): { text: string; hit: PathHit | null } {
  const count = from.entries.length;
  let index: number;
  if (from.index >= 0) index = from.index + step;
  else index = step > 0 ? step - 1 : count + step;
  index = ((index % count) + count) % count;
  const entry = from.entries[index];
  if (!entry) return { text: from.text, hit: null };
  const hit = hitFor(from.word, from.dir, entry);
  cycle = { ...from, index, text: hit.insert };
  return { text: hit.insert, hit };
}

const labelOf = (entry: FolderEntry): string => `${entry.name}${entry.is_dir ? '/' : ''}`;

/**
 * Tab completion. The word grows to what all its matches share; a single match
 * completes (a folder gains its "/", so the next Tab lists inside it). When the
 * word can't grow, Tab steps through the matches: `step` 1 for Tab, -1 for
 * Shift+Tab (0 completes without stepping). Calling again with the text it
 * returned keeps stepping through the same matches; any other word starts
 * over. `hit` is the entry the text now names, or null.
 */
export async function completePath(
  word: string,
  step: number,
  signal?: AbortSignal,
): Promise<{ text: string; hit: PathHit | null }> {
  if (cycle?.text === word && step !== 0) return stepCycle(cycle, step);
  cycle = null;
  const { dir, prefix } = parsePathInput(word);
  const folder = normalizeRel(dir);
  const entries = matchFiles(await listFolderCached(folder, signal), prefix);
  const [first] = entries;
  if (!first) return { text: word, hit: null };
  if (entries.length === 1) {
    const hit = hitFor(word, folder, first);
    return { text: hit.insert, hit };
  }
  const common = commonPrefix(entries.map(labelOf));
  const lower = (value: string) => value.toLowerCase();
  if (common.length > prefix.length) {
    const isDir = common.endsWith('/');
    const name = isDir ? common.slice(0, -1) : common;
    const named = entries.find((e) => lower(e.name) === lower(name) && e.is_dir === isDir);
    return {
      text: restyleCompleted(word, formatRelPath(folder, name, isDir)),
      hit: named ? hitFor(word, folder, named) : null,
    };
  }
  if (step === 0) return { text: word, hit: null };
  return stepCycle({ text: word, word, dir: folder, entries, index: -1 }, step);
}
