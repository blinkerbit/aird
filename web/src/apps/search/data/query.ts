// What a search asks for, as the address carries it (/search?q=&mode=&pattern=&path=),
// and the small text helpers the results use.
import type { MessageKey } from '@contracts/ui';

export type Mode = 'content' | 'filename';

export interface Query {
  /** Text to find inside files, or in file names. */
  readonly text: string;
  readonly mode: Mode;
  /** Which files: a glob over paths in your files ("**" any folders, "*" any name). */
  readonly pattern: string;
}

/** Every file. The old page started at "**\/*.txt", which searched only .txt files. */
export const ALL_FILES = '**/*';
/** Longest text and pattern the server takes. */
export const TEXT_MAX = 4096;
export const PATTERN_MAX = 4096;

/** Patterns that work with the server's glob (one pattern; no {a,b}, lists or !). */
export const QUICK_PATTERNS: readonly { readonly id: string; readonly pattern: string }[] = [
  { id: 'all', pattern: ALL_FILES },
  { id: 'txt', pattern: '**/*.txt' },
  { id: 'md', pattern: '**/*.md' },
  { id: 'csv', pattern: '**/*.csv' },
  { id: 'log', pattern: '**/*.log' },
  { id: 'py', pattern: '**/*.py' },
  { id: 'js', pattern: '**/*.js' },
];

/** A folder of your files (from ?path=) as it starts a pattern: no slashes at the ends. */
export function cleanFolder(path: string): string {
  return path.split('/').filter((part) => part && part !== '.').join('/');
}

/** The pattern for every file under a folder (or all files). */
export function folderPattern(folder: string): string {
  const clean = cleanFolder(folder);
  return clean ? `${clean}/${ALL_FILES}` : ALL_FILES;
}

/** Why the server would refuse a pattern (the i18n key), or null when it is fine. */
export function patternProblem(pattern: string): MessageKey | null {
  const value = pattern.trim();
  if (!value) return 'search.error.patternEmpty';
  if (value.includes('\0')) return 'search.error.patternChars';
  const slashed = value.replaceAll('\\', '/');
  if (slashed.startsWith('//')) return 'search.error.patternAbsolute';
  if (/^[A-Za-z]:/.test(slashed)) return 'search.error.patternDrive';
  if (slashed.split('/').includes('..')) return 'search.error.patternParent';
  return null;
}

/** The query in the address, or null when it has no text. */
export function queryFrom(params: Readonly<Record<string, string>>): Query | null {
  const text = (params['q'] ?? '').trim();
  if (!text) return null;
  const mode: Mode = params['mode'] === 'filename' ? 'filename' : 'content';
  const pattern = (params['pattern'] ?? '').trim() || folderPattern(params['path'] ?? '');
  return { text: text.slice(0, TEXT_MAX), mode, pattern: pattern.slice(0, PATTERN_MAX) };
}

/** The address of a query (with the folder it was started from, if any). */
export function urlFor(query: Query, folder: string): string {
  const params = new URLSearchParams({ q: query.text });
  if (query.mode === 'filename') params.set('mode', 'filename');
  if (folder) params.set('path', folder);
  if (query.pattern !== folderPattern(folder)) params.set('pattern', query.pattern);
  return `/search?${params.toString()}`;
}

export function sameQuery(a: Query, b: Query): boolean {
  return a.text === b.text && a.mode === b.mode && a.pattern === b.pattern;
}

/** The folder part and the name of a path ("a/b/c.txt" → ["a/b", "c.txt"]). */
export function splitPath(path: string): readonly [string, string] {
  const at = path.lastIndexOf('/');
  return at < 0 ? ['', path] : [path.slice(0, at), path.slice(at + 1)];
}

/** /files/<path>, each part encoded (names with # ? % work). */
export function fileUrl(path: string, folder = false): string {
  const parts = path.split('/').filter(Boolean).map(encodeURIComponent);
  return `/files/${parts.join('/')}${folder && parts.length ? '/' : ''}`;
}

export interface Piece {
  readonly text: string;
  readonly hit: boolean;
}

const WINDOW = 160;

/** The part of a long line to show: around the first hit (or the start). */
function windowOf(length: number, first: number): readonly [number, number] {
  if (length <= WINDOW * 2) return [0, length];
  const start = Math.max(0, Math.max(first, 0) - WINDOW / 2);
  return [start, Math.min(length, start + WINDOW * 2)];
}

/**
 * A line cut to a readable length around the first hit, split into plain and
 * matching pieces. Content search matches case; file names don't. Patterns
 * with wildcards (file names) aren't highlighted.
 */
export function pieces(line: string, text: string, caseless: boolean): readonly Piece[] {
  const haystack = caseless ? line.toLocaleLowerCase() : line;
  const needle = caseless ? text.toLocaleLowerCase() : text;
  const wild = caseless && /[*?[\]]/.test(text);
  const first = !needle || wild ? -1 : haystack.indexOf(needle);
  const [start, end] = windowOf(line.length, first);
  const out: Piece[] = [];
  if (start > 0) out.push({ text: '…', hit: false });
  let at = start;
  while (first >= 0 && at < end) {
    const next = haystack.indexOf(needle, at);
    if (next < 0 || next >= end) break;
    if (next > at) out.push({ text: line.slice(at, next), hit: false });
    const stop = Math.min(end, next + needle.length);
    out.push({ text: line.slice(next, stop), hit: true });
    at = stop;
  }
  if (at < end) out.push({ text: line.slice(at, end), hit: false });
  if (end < line.length) out.push({ text: '…', hit: false });
  return out;
}
