// Text helpers for the viewer and the live tail: decoding bytes in a chosen
// encoding, splitting lines, finding matches, and joining a live tail's
// backlog after a reconnect without repeating lines.

/** Encodings offered for text files (what the old viewer offered). */
export const ENCODINGS = ['utf-8', 'windows-1252', 'iso-8859-1', 'utf-16le', 'utf-16be', 'shift_jis', 'euc-jp', 'gb18030', 'big5'] as const;
export type Encoding = (typeof ENCODINGS)[number];

/** The encoding a byte order mark names, if the bytes start with one. */
function bomEncoding(view: Uint8Array): Encoding | null {
  if (view[0] === 0xef && view[1] === 0xbb && view[2] === 0xbf) return 'utf-8';
  if (view[0] === 0xff && view[1] === 0xfe) return 'utf-16le';
  if (view[0] === 0xfe && view[1] === 0xff) return 'utf-16be';
  return null;
}

/** Bytes as text; a byte order mark picks UTF-8 or UTF-16 over the choice. */
export function decode(bytes: ArrayBuffer, encoding: Encoding = 'utf-8'): string {
  const view = new Uint8Array(bytes);
  return new TextDecoder(bomEncoding(view) ?? encoding).decode(view);
}

/** Lines of a text: \n, \r\n and lone \r end a line; a final line ending adds no empty line. */
export function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Whether bytes look like text: no NUL in the first 8 KiB (UTF-16 has NULs, so only for 8-bit encodings). */
export function looksBinary(bytes: ArrayBuffer): boolean {
  const view = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 8192));
  if ((view[0] === 0xff && view[1] === 0xfe) || (view[0] === 0xfe && view[1] === 0xff)) return false;
  return view.includes(0);
}

export interface Match {
  /** Line index (0-based). */
  readonly line: number;
  readonly start: number;
  readonly end: number;
}

/** Every case-insensitive match of `needle`, at most `limit`. */
export function findMatches(lines: readonly string[], needle: string, limit = 10_000): Match[] {
  const out: Match[] = [];
  const wanted = needle.toLowerCase();
  if (!wanted) return out;
  for (let line = 0; line < lines.length && out.length < limit; line += 1) {
    const text = (lines[line] ?? '').toLowerCase();
    let from = text.indexOf(wanted);
    while (from >= 0 && out.length < limit) {
      out.push({ line, start: from, end: from + wanted.length });
      from = text.indexOf(wanted, from + Math.max(1, wanted.length));
    }
  }
  return out;
}

/** A line cut into plain and matching parts, for highlighting. */
export function highlight(text: string, needle: string): { readonly text: string; readonly hit: boolean }[] {
  if (!needle) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  const wanted = needle.toLowerCase();
  const parts: { text: string; hit: boolean }[] = [];
  let at = 0;
  let found = lower.indexOf(wanted);
  while (found >= 0) {
    if (found > at) parts.push({ text: text.slice(at, found), hit: false });
    parts.push({ text: text.slice(found, found + wanted.length), hit: true });
    at = found + wanted.length;
    found = lower.indexOf(wanted, at);
  }
  if (at < text.length || !parts.length) parts.push({ text: text.slice(at), hit: false });
  return parts;
}

/** A line range from the old viewer's URL (?start_line=&end_line=), 1-based and clamped; null when absent. */
export function lineRange(start: string | undefined, end: string | undefined, total: number): { first: number; last: number } | null {
  const first = Number.parseInt(start ?? '', 10);
  if (!Number.isFinite(first) || first < 1 || total < 1) return null;
  const from = Math.min(first, total);
  const parsedEnd = Number.parseInt(end ?? '', 10);
  const to = Number.isFinite(parsedEnd) && parsedEnd >= from ? Math.min(parsedEnd, total) : from;
  return { first: from, last: to };
}

/**
 * After a reconnect the tail sends its backlog again: the last lines of the
 * file, of which the start is usually what we already have. The new lines
 * are the backlog after the longest overlap between the end of `have` and the
 * start of `backlog`. `gap` is true when no overlap was found (more lines
 * came while disconnected than the backlog holds, or the file was replaced).
 */
export function mergeBacklog(have: readonly string[], backlog: readonly string[]): { added: string[]; gap: boolean } {
  if (!have.length) return { added: [...backlog], gap: false };
  const most = Math.min(have.length, backlog.length);
  for (let size = most; size > 0; size -= 1) {
    let same = true;
    for (let index = 0; index < size; index += 1) {
      if (have[have.length - size + index] !== backlog[index]) {
        same = false;
        break;
      }
    }
    if (same) return { added: backlog.slice(size), gap: false };
  }
  return { added: [...backlog], gap: backlog.length > 0 };
}

/**
 * The /stream route decodes the path twice (Tornado, then unquote()), so each
 * segment is encoded twice: '100%.log' must reach it as '100%25.log'.
 */
export function streamPath(path: string): string {
  return path
    .split('/')
    .map((part) => encodeURIComponent(encodeURIComponent(part)))
    .join('/');
}
