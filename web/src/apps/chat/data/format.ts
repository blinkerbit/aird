// Message bodies on the wire, as the old chat page writes and reads them
// (pages/chat.js chatPlain, sanitizeMessageHtml, chatBodyHtml):
// * a body with formatting is a small HTML subset (strong, em, a, code, br);
// * a body without formatting is plain text, sent as typed (not escaped).
// The new composer is a plain textarea with Markdown-style marks (**bold**,
// *italic*, `code`, [label](https://…)); they become that HTML when sent, and
// an edit turns the HTML back into marks.

const FORMAT_TAG = /<(?:strong|em|b|i|a|code|br|p)\b/i;
const LEGACY_TAG = /<\/?[a-z]/i;
const ENTITY = /&(?:nbsp|amp|lt|gt|quot|apos|#39);/i;
const MAX_MARK = 500;

/** Drop <…> tags the way /<[^>]+>/g does, in one pass. */
function stripTags(text: string): string {
  let out = '';
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf('<', at);
    if (open < 0) break;
    const close = text.indexOf('>', open + 1);
    if (close < 0) break;
    if (close === open + 1) {
      out += text.slice(at, open + 1);
      at = open + 1;
      continue;
    }
    out += text.slice(at, open);
    at = close + 1;
  }
  return out + text.slice(at);
}

/** HTML to plain text, as the old page does it. */
export function chatPlain(body: string): string {
  const breaks = String(body || '')
    .replace(/<br\s?\/?>/gi, '\n')
    .replace(/<\/(?:div|p|li)>/gi, '\n');
  return stripTags(breaks)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, '&')
    .replace(/ /g, ' ');
}

/** At most one empty line in a row, none at the ends. */
export function tidyLines(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === '\n') start += 1;
  while (end > start && text[end - 1] === '\n') end -= 1;
  return text.slice(start, end).replace(/\n{3,}/g, '\n\n');
}

/** Whether a body is the HTML form (else plain text). */
export function isFormatted(body: string): boolean {
  return FORMAT_TAG.test(body);
}

/** A body's text for previews, copy, quotes and search. */
export function bodyText(body: string): string {
  const raw = String(body || '');
  const html = isFormatted(raw) || LEGACY_TAG.test(raw) || ENTITY.test(raw);
  return tidyLines(html ? chatPlain(raw) : raw.replace(/ /g, ' ')).trim();
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, '&quot;');
}

const SAFE_URL = /^(?:https?:\/\/|mailto:)\S+$/i;
const WORD = /\w/;

function isWord(ch: string | undefined): boolean {
  return ch !== undefined && WORD.test(ch);
}

interface Mark {
  readonly html: string;
  readonly end: number;
}

/** `code`: inside kept as typed, on one line. */
function codeAt(text: string, at: number): Mark | null {
  const close = text.indexOf('`', at + 1);
  if (close <= at + 1 || close - at > MAX_MARK) return null;
  const inner = text.slice(at + 1, close);
  if (inner.includes('\n')) return null;
  return { html: `<code>${escapeHtml(inner)}</code>`, end: close + 1 };
}

/** [label](https://…) */
function linkAt(text: string, at: number): Mark | null {
  const mid = text.indexOf('](', at + 1);
  if (mid <= at + 1 || mid - at > 200) return null;
  const close = text.indexOf(')', mid + 2);
  if (close < 0 || close - mid > 2000) return null;
  const label = text.slice(at + 1, mid);
  const url = text.slice(mid + 2, close);
  if (label.includes('\n') || label.includes(']') || !SAFE_URL.test(url) || /["<>]/.test(url)) return null;
  return { html: `<a href="${escapeAttr(url)}">${escapeHtml(label)}</a>`, end: close + 1 };
}

/** **bold**, *italic* or _italic_: the marks hug their text, on one line. */
function emphasisAt(text: string, at: number, mark: string, tag: 'strong' | 'em'): Mark | null {
  const width = mark.length;
  const single = mark.charAt(0);
  if (width === 1 && (text[at - 1] === single || isWord(text[at - 1]))) return null;
  const from = at + width;
  if (/\s/.test(text[from] ?? ' ')) return null;
  for (let close = text.indexOf(mark, from + 1); close > 0 && close - at <= MAX_MARK; close = text.indexOf(mark, close + 1)) {
    const inner = text.slice(from, close);
    if (inner.includes('\n')) return null;
    if (/\s/.test(inner.charAt(inner.length - 1))) continue;
    if (width === 1 && (text[close + 1] === single || isWord(text[close + 1]) || inner.includes(single))) continue;
    if (width === 2 && inner.includes('*')) return null;
    return { html: `<${tag}>${escapeHtml(inner)}</${tag}>`, end: close + width };
  }
  return null;
}

function markAt(text: string, at: number): Mark | null {
  const ch = text[at];
  if (ch === '`') return codeAt(text, at);
  if (ch === '[') return linkAt(text, at);
  if (ch === '*') return text[at + 1] === '*' ? emphasisAt(text, at, '**', 'strong') : emphasisAt(text, at, '*', 'em');
  if (ch === '_') return emphasisAt(text, at, '_', 'em');
  return null;
}

/** Turn composer text into the wire body. */
export function toWireBody(input: string): string {
  const text = tidyLines(String(input || '').replace(/\r\n?/g, '\n').replace(/ /g, ' '));
  if (!text.trim()) return '';
  let html = '';
  let plainFrom = 0;
  let marked = false;
  let at = 0;
  while (at < text.length) {
    const mark = markAt(text, at);
    if (mark) {
      html += escapeHtml(text.slice(plainFrom, at)) + mark.html;
      plainFrom = mark.end;
      marked = true;
      at = mark.end;
    } else {
      at += 1;
    }
  }
  if (!marked) return text;
  html += escapeHtml(text.slice(plainFrom));
  return html.replace(/\n/g, '<br>');
}

function linkToMarks(html: string): string {
  let out = '';
  let at = 0;
  const lower = html.toLowerCase();
  while (at < html.length) {
    const open = lower.indexOf('<a ', at);
    if (open < 0) break;
    const tagEnd = html.indexOf('>', open);
    const close = lower.indexOf('</a>', tagEnd);
    if (tagEnd < 0 || close < 0) break;
    const href = /href="([^"]*)"/i.exec(html.slice(open, tagEnd))?.[1] ?? '';
    const url = chatPlain(href);
    const label = chatPlain(html.slice(tagEnd + 1, close));
    out += html.slice(at, open) + (label === url || !url ? label : `[${label}](${url})`);
    at = close + 4;
  }
  return out + html.slice(at);
}

/** Turn a wire body back into composer text (for editing). */
export function toEditable(body: string): string {
  const raw = String(body || '');
  if (!isFormatted(raw)) return bodyText(raw);
  const marked = linkToMarks(raw)
    .replace(/<\/?(?:strong|b)>/gi, '**')
    .replace(/<\/?(?:em|i)>/gi, '*')
    .replace(/<\/?code>/gi, '`');
  return tidyLines(chatPlain(marked));
}

const MENTION_END = /[^A-Za-z0-9_.-]/;

/** Mentioned usernames typed as @name, limited to the conversation's members. */
export function mentionedNames(text: string, members: readonly string[]): string[] {
  const known = new Set(members);
  const found = new Set<string>();
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    const before = text[at - 1];
    if (before !== undefined && (isWord(before) || before === '@')) continue;
    let end = at + 1;
    while (end < text.length && !MENTION_END.test(text.charAt(end))) end += 1;
    let name = text.slice(at + 1, end);
    while (name.endsWith('.')) name = name.slice(0, -1);
    if (known.has(name)) found.add(name);
  }
  return [...found];
}
