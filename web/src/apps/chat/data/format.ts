// Message bodies on the wire, as the old chat page wrote and read them (its
// chatPlain, sanitizeMessageHtml, chatBodyHtml):
// * a body with formatting is a small HTML subset: strong, em, u, s, a, code,
//   br, p, lists (ul, ol, li) and tables (table, thead, tbody, tr, th, td);
//   old and pasted b, i, del and strike are read as strong, em and s;
// * a body without formatting is plain text, sent as typed (not escaped).
// The composer is a rich-text editor (ui/composer/wire.ts writes its bodies).

const FORMAT_TAG = /<(?:strong|em|b|i|u|s|del|strike|a|code|br|p|ul|ol|li|table|thead|tbody|tr|th|td)\b/i;
const LEGACY_TAG = /<\/?[a-z]/i;
const ENTITY = /&(?:nbsp|amp|lt|gt|quot|apos|#39);/i;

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

/**
 * HTML to plain text, as the old page does it, plus lists and tables: an item
 * is a line starting "• ", a table row a line with its cells between " | ".
 */
export function chatPlain(body: string): string {
  const breaks = String(body || '')
    .replace(/<br\s?\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '• ')
    .replace(/<\/t[dh]>\s*(?=<t[dh][\s>])/gi, ' | ')
    // A list or table starts on a line of its own (a mark here, a line break below unless one is there).
    .replace(/<(?:ul|ol|table)\b[^>]*>/gi, '\uE000')
    .replace(/<\/(?:ul|ol|table|thead|tbody)>/gi, '')
    .replace(/<\/(?:div|p|li|tr)>/gi, '\n')
    .replace(/(^|\n)\uE000+/g, '$1')
    .replace(/\uE000+/g, '\n');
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

const CODE = /<code>([\s\S]*?)<\/code>/gi;

/**
 * A body's text for reading references and mentions: like bodyText, but inline
 * code stays marked as `code` so nothing in it counts (the server reads plain
 * bodies the same way, aird/plugins/chat/mentions.py token_text).
 */
export function refText(body: string): string {
  const raw = String(body || '');
  if (!isFormatted(raw)) return bodyText(raw);
  return bodyText(raw.replace(CODE, (_whole, inner: string) => `\`${inner.replace(/`/g, "'")}\``));
}

const WORD = /\w/;

function isWord(ch: string | undefined): boolean {
  return ch !== undefined && WORD.test(ch);
}

/**
 * A wire body as the composer loads it to edit: formatted bodies as their
 * HTML (the editor reads it), plain ones as their text.
 */
export function toEditable(body: string): string {
  const raw = String(body || '');
  return isFormatted(raw) ? raw : bodyText(raw);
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
