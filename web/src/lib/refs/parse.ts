// Reference tokens in plain text (docs/references-api.md §1): a sign at the
// start of a word, then a name. The server's aird.next.refs.tokens follows the
// same rules; both are tested with tests/fixtures/ref_tokens.json.
//
//   findTokens('Buy from $$groceries-nov7-ab12, @lakshmi!')
//     → [{ kind: 'list', name: 'groceries-nov7-ab12', start: 9, end: 30, raw: '$$groceries-nov7-ab12' },
//        { kind: 'person', name: 'lakshmi', … }]
//   triggerAt('see $$gro', 9) → { kind: 'list', sign: '$$', query: 'gro', start: 4, end: 9, … }
//   escapeSigns('pay $$groceries') → 'pay \$$groceries' (kept as text, the backslash hidden when shown)
import { SIGNS, WORDS, type RefKind, type RefToken } from '@contracts/refs';

/** At most this many tokens per text; any beyond stay plain text. */
export const MAX_REFS = 50;

/** Short names: `[a-z0-9][a-z0-9-]{0,60}`. */
const SHORT_MAX = 61;

export interface RefMatch extends RefToken {
  /** Index of the sign. */
  readonly start: number;
  /** Index just past the name. */
  readonly end: number;
  /** The token as written, for example '$$groceries-nov7-ab12'. */
  readonly raw: string;
}

/** A sign (or word prefix) being typed at the caret. */
export interface RefTrigger {
  readonly kind: RefKind;
  /** The sign typed ('$$'), or the word prefix ('list:'). */
  readonly sign: string;
  /** What follows it, as typed; '' for the sign alone (recent items; Enter doesn't pick). */
  readonly query: string;
  /** Where the sign starts. */
  readonly start: number;
  /** End of the word being typed (the caret, or further when the caret is inside the word). */
  readonly end: number;
  /** Typed as a word prefix ('list:gro') rather than a sign. */
  readonly prefixed: boolean;
  /** For a list line ('$$groceries/mi'): the list's slug. */
  readonly list?: string;
}

interface Sign {
  readonly sign: string;
  readonly kind: RefKind;
}

/** Longest first, so '@@' wins over '@'. '$$' reads as a list ('$$<list>/<line>' as a line). */
const SIGN_LIST: readonly Sign[] = [
  { sign: SIGNS.group, kind: 'group' },
  { sign: SIGNS.list, kind: 'list' },
  { sign: SIGNS.poll, kind: 'poll' },
  { sign: SIGNS.meet, kind: 'meet' },
  { sign: SIGNS.mail, kind: 'mail' },
  { sign: SIGNS.event, kind: 'event' },
  { sign: SIGNS.file, kind: 'file' },
  { sign: SIGNS.person, kind: 'person' },
  { sign: SIGNS.tag, kind: 'tag' },
];
const SIGN_CHARS = new Set(SIGN_LIST.map((entry) => entry.sign.charAt(0)));

const BY_WORD: ReadonlyMap<string, RefKind> = new Map((Object.entries(WORDS) as [RefKind, string][]).map(([kind, word]) => [word, kind]));

/** The kind a /r/<word>/… link or a 'word:' prefix names, or null. */
export function kindOfWord(word: string): RefKind | null {
  return BY_WORD.get(word.toLowerCase()) ?? null;
}

/** Characters a sign may follow: none (start of text), whitespace, or an opening bracket or quote. */
const OPENERS = new Set(['(', '[', '{', '"', "'"]);
/** Trailing punctuation: not part of a name; the word must end after it. */
const TRAILING = new Set(['.', ',', '!', '?', ';', ':']);
/** Right after a name, these mean the word goes on (a path, an address, another sign): no token. */
const CONTINUES = new Set(['/', '@', '\\', '$', '%', '#', '~']);
const PERSON_MAX = 64;
const TAG_MAX = 64;

const isSpace = (ch: string) => /\s/.test(ch);
const isWordChar = (ch: string) => /[\p{L}\p{M}\p{N}_]/u.test(ch);
const isShortChar = (ch: string) => /[a-z0-9-]/.test(ch);
const isPersonChar = (ch: string) => /[\w.-]/.test(ch);
const isTagChar = (ch: string) => ch === '-' || isWordChar(ch);
/** What may be typed after a sign while suggestions are open. */
const isQueryChar = (ch: string) => /[\p{L}\p{N}\p{M}_.\-/]/u.test(ch);

/** The whole character (code point) at `at`, '' past the end. */
function charAt(text: string, at: number): string {
  const code = text.codePointAt(at);
  return code === undefined ? '' : String.fromCodePoint(code);
}

function atWordStart(text: string, at: number): boolean {
  if (at === 0) return true;
  const before = text.charAt(at - 1);
  return isSpace(before) || OPENERS.has(before);
}

/** The sign at `at`, longest first, or null. */
function signAt(text: string, at: number): Sign | null {
  if (!SIGN_CHARS.has(text.charAt(at))) return null;
  return SIGN_LIST.find((entry) => text.startsWith(entry.sign, at)) ?? null;
}

type Range = readonly [number, number];

const FENCE = /```[\s\S]*?(?:```|$)/g;
const INLINE_CODE = /`[^`\n]+`/g;
const URL = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*|(?<![A-Za-z0-9.-])[Ww]{3}\.\S*/g;

/** Where a pattern matches, and the text with those places blanked (so later patterns skip them). */
function spans(text: string, pattern: RegExp, into: Range[]): string {
  let blanked = text;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const end = match.index + match[0].length;
    into.push([match.index, end]);
    blanked = blanked.slice(0, match.index) + '\0'.repeat(end - match.index) + blanked.slice(end);
    if (match[0].length === 0) pattern.lastIndex += 1;
  }
  return blanked;
}

/** Code blocks, inline code (one line) and web addresses (to the next space): no token starts in or overlaps them. */
function excluded(text: string): Range[] {
  const ranges: Range[] = [];
  const noFences = spans(text, FENCE, ranges);
  const noCode = spans(noFences, INLINE_CODE, ranges);
  spans(noCode, URL, ranges);
  return ranges;
}

function inside(ranges: readonly Range[], at: number): boolean {
  return ranges.some(([from, to]) => at >= from && at < to);
}

function overlaps(ranges: readonly Range[], start: number, end: number): boolean {
  return ranges.some(([from, to]) => from < end && start < to);
}

/** A letter, digit, '_', or one of / @ \ $ % # ~: the word goes on. */
function goesOn(ch: string): boolean {
  return ch !== '' && (isWordChar(ch) || CONTINUES.has(ch));
}

/** Whether the word ends at `at`, or after the trailing punctuation there ('@ben,' yes; '~/report.pdf' no). */
function wordEnds(text: string, at: number): boolean {
  if (goesOn(charAt(text, at))) return false;
  let end = at;
  while (end < text.length && TRAILING.has(text.charAt(end))) end += 1;
  return !(end > at && goesOn(charAt(text, end)));
}

function readWhile(text: string, from: number, ok: (ch: string) => boolean): number {
  let at = from;
  while (at < text.length && ok(text.charAt(at))) at += 1;
  return at;
}

interface Name {
  readonly kind: RefKind;
  readonly name: string;
  readonly end: number;
}

/** A username: letters, digits, '_', '.', '-'; not starting with '.' or '-'; trailing dots off; at most 64. */
function personName(text: string, from: number): Name | null {
  let end = readWhile(text, from, isPersonChar);
  while (end > from && text.charAt(end - 1) === '.') end -= 1;
  const name = text.slice(from, end);
  if (!name || name.startsWith('.') || name.startsWith('-') || name.length > PERSON_MAX) return null;
  return wordEnds(text, end) ? { kind: 'person', name, end } : null;
}

/**
 * A tag's token name for its display name: lower-cased, spaces as '-', other
 * signs dropped, at most 64 characters; '' when nothing of it can be written.
 * The same as the server's kinds.tag_name.
 */
export function tagTokenName(display: string): string {
  const words = String(display ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .join('-');
  let kept = [...words].filter(isTagChar);
  while (kept.length && (kept[0] === '-' || /\p{M}/u.test(kept[0] ?? ''))) kept = kept.slice(1);
  return kept.slice(0, TAG_MAX).join('');
}

/** A tag: letters of any script, digits, '_' and '-'; starts with a letter, digit or '_'; at most 64; lower-cased. */
function tagName(text: string, from: number): Name | null {
  const end = readWhile(text, from, isTagChar);
  const name = text.slice(from, end);
  const first = charAt(name, 0);
  if (!name || !isWordChar(first) || /\p{M}/u.test(first) || [...name].length > TAG_MAX) return null;
  return wordEnds(text, end) ? { kind: 'tag', name: name.toLowerCase(), end } : null;
}

/** End of a short name (`[a-z0-9][a-z0-9-]{0,60}`) starting at `from`, or -1. */
function shortEnd(text: string, from: number): number {
  const end = readWhile(text, from, isShortChar);
  if (end === from || text.charAt(from) === '-' || end - from > SHORT_MAX) return -1;
  return end;
}

/** A short name; after '$$', '<list>/<line>' is a line. */
function shortName(text: string, kind: RefKind, from: number): Name | null {
  const end = shortEnd(text, from);
  if (end < 0) return null;
  if (kind === 'list' && text.charAt(end) === '/') {
    const tail = shortEnd(text, end + 1);
    return tail > 0 && wordEnds(text, tail) ? { kind: 'line', name: text.slice(from, tail), end: tail } : null;
  }
  return wordEnds(text, end) ? { kind, name: text.slice(from, end), end } : null;
}

/** The name after a sign, by its kind's rules, or null when what follows isn't one. */
function readName(text: string, kind: RefKind, from: number): Name | null {
  if (kind === 'person') return personName(text, from);
  if (kind === 'tag') return tagName(text, from);
  return shortName(text, kind, from);
}

/** The token starting at `at` (a sign at a word start), or null. */
function tokenAt(text: string, at: number, skip: readonly Range[]): RefMatch | null {
  if (!atWordStart(text, at)) return null;
  const sign = signAt(text, at);
  if (!sign) return null;
  const from = at + sign.sign.length;
  // A run of the same sign ('$$$', '@@@', '##') is text.
  if (text.charAt(from) === sign.sign.charAt(sign.sign.length - 1)) return null;
  const found = readName(text, sign.kind, from);
  if (!found || overlaps(skip, at, found.end)) return null;
  return { kind: found.kind, name: found.name, start: at, end: found.end, raw: text.slice(at, found.end) };
}

/** Every token in the text, in order (repeats included), at most `max`. */
export function findTokens(text: string, max: number = MAX_REFS): RefMatch[] {
  const source = String(text ?? '');
  const found: RefMatch[] = [];
  if (!source) return found;
  const skip = excluded(source);
  let at = 0;
  while (at < source.length && found.length < max) {
    const token = SIGN_CHARS.has(source.charAt(at)) ? tokenAt(source, at, skip) : null;
    if (token) found.push(token);
    at = token ? token.end : at + 1;
  }
  return found;
}

/** The token text for a kind and name: '$$groceries-nov7-ab12', '@lakshmi'. */
export function tokenText(token: RefToken): string {
  return SIGNS[token.kind] + token.name;
}

/** A stable key for caches and lists: 'list:groceries-nov7-ab12'. */
export function refKey(token: RefToken): string {
  return `${token.kind}:${token.name}`;
}

/** The same tokens once each, in first-seen order ("the same item twice gives one entry"). */
export function uniqueTokens(tokens: readonly RefToken[]): RefToken[] {
  const seen = new Set<string>();
  const out: RefToken[] = [];
  for (const token of tokens) {
    const key = refKey(token);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: token.kind, name: token.name });
  }
  return out;
}

/** Positions of backslashes that keep a sign as text ('\$$x'); dropped when shown. */
function escapeMarks(text: string, skip: readonly Range[]): number[] {
  const marks: number[] = [];
  for (let at = text.indexOf('\\'); at >= 0; at = text.indexOf('\\', at + 1)) {
    if (inside(skip, at) || !atWordStart(text, at)) continue;
    if (signAt(text, at + 1)) marks.push(at);
  }
  return marks;
}

/** Text as shown: a backslash that keeps a sign as text is dropped. */
export function unescapeSigns(text: string): string {
  const source = String(text ?? '');
  const marks = escapeMarks(source, excluded(source));
  if (!marks.length) return source;
  let out = '';
  let last = 0;
  for (const at of marks) {
    out += source.slice(last, at);
    last = at + 1;
  }
  return out + source.slice(last);
}

/** Keep every token in the text as plain text, by putting a backslash before its sign. */
export function escapeSigns(text: string): string {
  const source = String(text ?? '');
  const tokens = findTokens(source, Number.MAX_SAFE_INTEGER);
  if (!tokens.length) return source;
  let out = '';
  let last = 0;
  for (const token of tokens) {
    out += `${source.slice(last, token.start)}\\`;
    last = token.start;
  }
  return out + source.slice(last);
}

/** Text in order: plain runs (escapes already dropped) and tokens. */
export type RefPart = string | RefMatch;

export function splitRefs(text: string, max: number = MAX_REFS): RefPart[] {
  const source = String(text ?? '');
  const tokens = findTokens(source, max);
  const marks = escapeMarks(source, excluded(source));
  const plain = (from: number, to: number) => {
    let out = '';
    let last = from;
    for (const at of marks) {
      if (at < from || at >= to) continue;
      out += source.slice(last, at);
      last = at + 1;
    }
    return out + source.slice(last, to);
  };
  const parts: RefPart[] = [];
  let last = 0;
  for (const token of tokens) {
    if (token.start > last) parts.push(plain(last, token.start));
    parts.push(token);
    last = token.end;
  }
  if (last < source.length) parts.push(plain(last, source.length));
  return parts.filter((part) => part !== '');
}

const PREFIX = /^([a-z]+):/i;

/** Where the word under the caret starts (after any opening brackets or quotes). */
function wordStart(text: string, caret: number): number {
  let at = caret;
  while (at > 0 && !isSpace(text.charAt(at - 1))) at -= 1;
  while (at < caret && OPENERS.has(text.charAt(at))) at += 1;
  return at;
}

/**
 * The sign or word prefix being typed at the caret, or null. A sign alone
 * gives query '' (show recent items; Enter must not pick).
 */
interface Lead {
  readonly kind: RefKind;
  /** What was typed before the query: '$$', 'list:'. */
  readonly sign: string;
  readonly from: number;
  readonly prefixed: boolean;
}

/** The sign (or 'word:') a word being typed starts with, or null. */
function leadAt(source: string, start: number, at: number): Lead | null {
  const found = signAt(source, start);
  if (found) return { kind: found.kind, sign: found.sign, from: start + found.sign.length, prefixed: false };
  const word = PREFIX.exec(source.slice(start, at));
  const named = word ? kindOfWord(word[1] ?? '') : null;
  if (!word || !named) return null;
  return { kind: named, sign: word[0], from: start + word[0].length, prefixed: true };
}

export function triggerAt(text: string, caret: number): RefTrigger | null {
  const source = String(text ?? '');
  const at = Math.max(0, Math.min(caret, source.length));
  const start = wordStart(source, at);
  if (start >= at || inside(excluded(source), start)) return null;
  const lead = leadAt(source, start, at);
  if (!lead || lead.from > at) return null;
  const { kind, sign, prefixed } = lead;
  const end = readWhile(source, at, isQueryChar);
  const query = source.slice(lead.from, at);
  if (![...query].every(isQueryChar)) return null;
  // A sign run ('$$$') or a sign right after the sign ('@@' then '@') is no trigger.
  if (query && signAt(query, 0)) return null;
  if (!query.includes('/')) return { kind, sign, query, start, end, prefixed };
  // '$$groceries/' looks for a line of that list.
  if (kind !== 'list' && kind !== 'line') return null;
  const slash = query.indexOf('/');
  const list = query.slice(0, slash).toLowerCase();
  const rest = query.slice(slash + 1);
  if (!list || rest.includes('/')) return null;
  return { kind: 'line', sign, query: rest, start, end, prefixed, list };
}
