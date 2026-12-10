// Path rules for attaching files from the person's Aird, ported from the old
// page (chat-attach.js) so typed and picked paths behave the same. Pure: no
// DOM, no network.

/** One entry of a folder listing (GET /api/files/<folder>). */
export interface FolderEntry {
  readonly name: string;
  readonly is_dir: boolean;
}

function trimSlashes(value: string): string {
  let text = value;
  while (text.startsWith('/')) text = text.slice(1);
  while (text.endsWith('/')) text = text.slice(0, -1);
  return text;
}

/** Backslashes as slashes; spaces and slashes trimmed from both ends. */
export function trimBrowsePath(path: string): string {
  return trimSlashes(path.trim().replaceAll('\\', '/'));
}

/** A relative path with "." and ".." resolved and no slash at either end ("" is the root). */
export function normalizeRel(path: string): string {
  const parts: string[] = [];
  for (const seg of trimBrowsePath(path).split('/')) {
    if (seg === '..') parts.pop();
    else if (seg && seg !== '.') parts.push(seg);
  }
  return parts.join('/');
}

export function joinRel(dir: string, name: string): string {
  const d = normalizeRel(dir);
  const n = trimSlashes(name);
  if (!d) return n;
  if (!n) return d;
  return `${d}/${n}`;
}

/** Typed text split into its folder and the partial name after the last slash ("~/" and leading slashes dropped). */
export function parsePathInput(raw: string): { dir: string; prefix: string } {
  let s = raw.replaceAll('\\', '/').trim();
  if (s.startsWith('~/')) s = s.slice(2);
  while (s.startsWith('/')) s = s.slice(1);
  const parts = s.split('/').filter(Boolean);
  if (!s || s.endsWith('/')) return { dir: parts.join('/'), prefix: '' };
  return { dir: parts.slice(0, -1).join('/'), prefix: parts.at(-1) ?? '' };
}

/** "/dir/name", ending in "/" for a folder ("/" for the root). */
export function formatRelPath(dir: string, name: string, isDir: boolean): string {
  const body = joinRel(dir, name);
  if (!body) return '/';
  return `/${body}${isDir ? '/' : ''}`;
}

function browseKey(value: string): string {
  const s = value.replaceAll('\\', '/').trim();
  const slash = s.endsWith('/') && s !== '/';
  return `${normalizeRel(s)}${slash ? '/' : ''}`;
}

/** The same path, whatever the leading slashes, "." or ".." (a trailing slash still counts). */
export function sameBrowseValue(a: string, b: string): boolean {
  return browseKey(a) === browseKey(b);
}

/** A completed "/path" in the style the person typed: "./path", "/path" or "path". */
export function restyleCompleted(token: string, value: string): string {
  let body = value;
  while (body.startsWith('/')) body = body.slice(1);
  if (token.startsWith('./')) return `./${body}`;
  if (token.startsWith('/')) return `/${body}`;
  return body;
}

/** The longest start all names share, ignoring case (letters come from the first name). */
export function commonPrefix(names: readonly string[]): string {
  const [first, ...rest] = names;
  if (first === undefined) return '';
  let prefix = first;
  for (const name of rest) {
    let i = 0;
    const max = Math.min(prefix.length, name.length);
    while (i < max && prefix.charAt(i).toLowerCase() === name.charAt(i).toLowerCase()) i += 1;
    prefix = prefix.slice(0, i);
  }
  return prefix;
}

/** Entries whose names start with `prefix` (ignoring case), A to Z. */
export function matchFiles<T extends FolderEntry>(files: readonly T[], prefix: string): T[] {
  const q = prefix.toLowerCase();
  return files
    .filter((f) => !q || f.name.toLowerCase().startsWith(q))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}
