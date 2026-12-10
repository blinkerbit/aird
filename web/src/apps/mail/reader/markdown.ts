// Markdown attachments, shown formatted: a small renderer for the common
// parts (headings, paragraphs, lists, quotes, code, links, emphasis, rules).
// The text is escaped first and only these tags are made, and the result
// still goes through the mail cleaner and the sandboxed frame. Pictures show
// as their link: nothing is fetched.
import { escapeHtml } from '../data/bodies';

const SAFE_LINK = /^(?:https?:\/\/|mailto:)/i;
/** Marks where a code span was taken out (a private-use character, removed from the text first). */
const MARK = '\uE000';
const MARKS = /\uE000/g;
const CODE_PLACE = /\uE000(\d+)\uE000/g;

type Keep = (html: string) => string;

/** [label](url), and ![alt](url) for pictures: both become links. Titles aren't kept. */
function links(text: string, keep: Keep): string {
  // Bounded, so a line of unclosed brackets can't make this slow.
  return text.replace(/!?\[([^\]]{0,500})\]\(([^()\s]{1,2000})\)/g, (whole, label: string, href: string) => {
    const url = href.replace(/&#38;/g, '&');
    return SAFE_LINK.test(url) ? keep(`<a href="${href}">${label || href}</a>`) : whole;
  });
}

/** **strong**, __strong__, *em*, _em_ and ~~deleted~~. */
function emphasis(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/(^|\W)_([^_\s][^_]*)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>');
}

/**
 * Inline markup on escaped text: code, links, emphasis. Code and links are
 * set aside while emphasis is marked, so an underscore in a URL stays put.
 */
export function inline(text: string): string {
  const kept: string[] = [];
  const keep: Keep = (html) => {
    kept.push(html);
    return `${MARK}${kept.length - 1}${MARK}`;
  };
  const coded = text.replace(MARKS, '').replace(/`([^`]+)`/g, (_whole, code: string) => keep(`<code>${code}</code>`));
  const linked = links(coded, keep).replace(/&#60;((?:https?:\/\/|mailto:)[^\s&]+)&#62;/gi, (_whole, url: string) => keep(`<a href="${url}">${url}</a>`));
  let html = emphasis(linked);
  // A link's label can hold code, so put things back until none is left.
  for (let round = 0; round < 3 && html.includes(MARK); round += 1) html = html.replace(CODE_PLACE, (_whole, index: string) => kept[Number(index)] ?? '');
  return html;
}

interface List {
  readonly ordered: boolean;
  readonly items: string[];
}

interface State {
  readonly out: string[];
  paragraph: string[];
  list: List | null;
  quote: string[];
  fence: string[] | null;
}

const FENCE = /^\s*(?:```|~~~)/;
const RULE = /^\s*(?:[-*_]\s*){3,}$/;

function flushParagraph(state: State): void {
  if (state.paragraph.length) state.out.push(`<p>${state.paragraph.map(inline).join('<br>')}</p>`);
  state.paragraph = [];
}

function flushList(state: State): void {
  const list = state.list;
  if (list) {
    const tag = list.ordered ? 'ol' : 'ul';
    const items = list.items.map((item) => `<li>${inline(item)}</li>`).join('');
    state.out.push(`<${tag}>${items}</${tag}>`);
  }
  state.list = null;
}

function flushQuote(state: State): void {
  // The quote's lines are escaped already: render them as Markdown of their own.
  if (state.quote.length) state.out.push(`<blockquote>${render(state.quote)}</blockquote>`);
  state.quote = [];
}

function flushAll(state: State): void {
  flushParagraph(state);
  flushList(state);
  flushQuote(state);
}

const codeBlock = (lines: readonly string[]) => `<pre><code>${lines.join('\n')}</code></pre>`;

// Each kind of line: a rule returns true when it took the line.

function fenceLine(state: State, line: string): boolean {
  if (state.fence) {
    if (FENCE.test(line)) {
      state.out.push(codeBlock(state.fence));
      state.fence = null;
    } else state.fence.push(line);
    return true;
  }
  if (!FENCE.test(line)) return false;
  flushAll(state);
  state.fence = [];
  return true;
}

function quoteLine(state: State, line: string): boolean {
  const quoted = /^\s*&#62;(.*)$/.exec(line);
  if (!quoted) {
    flushQuote(state);
    return false;
  }
  flushParagraph(state);
  flushList(state);
  state.quote.push((quoted[1] ?? '').replace(/^ /, ''));
  return true;
}

function blankLine(state: State, line: string): boolean {
  if (line.trim()) return false;
  flushParagraph(state);
  flushList(state);
  return true;
}

function headingLine(state: State, line: string): boolean {
  const heading = /^(#{1,6})\s(.*)$/.exec(line);
  if (!heading) return false;
  flushAll(state);
  const level = heading[1]?.length ?? 1;
  const text = (heading[2] ?? '').trim().replace(/\s#+$/, '').trim();
  state.out.push(`<h${level}>${inline(text)}</h${level}>`);
  return true;
}

function ruleLine(state: State, line: string): boolean {
  if (!RULE.test(line)) return false;
  flushAll(state);
  state.out.push('<hr>');
  return true;
}

function itemLine(state: State, line: string): boolean {
  const item = /^\s*(?:([-*+])|(\d{1,9})[.)])\s(.*)$/.exec(line);
  if (!item) return false;
  flushParagraph(state);
  const ordered = item[2] !== undefined;
  if (state.list && state.list.ordered !== ordered) flushList(state);
  state.list ??= { ordered, items: [] };
  state.list.items.push((item[3] ?? '').trim());
  return true;
}

/** An indented line under a list item carries the item on. */
function continuationLine(state: State, line: string): boolean {
  const items = state.list?.items;
  if (!items?.length || !/^\s{2}/.test(line)) return false;
  items[items.length - 1] = `${items[items.length - 1] ?? ''} ${line.trim()}`;
  return true;
}

const LINE_RULES: readonly ((state: State, line: string) => boolean)[] = [fenceLine, quoteLine, blankLine, headingLine, ruleLine, itemLine, continuationLine];

/** Escaped lines to HTML. */
function render(lines: readonly string[]): string {
  const state: State = { out: [], paragraph: [], list: null, quote: [], fence: null };
  for (const line of lines) {
    if (LINE_RULES.some((rule) => rule(state, line))) continue;
    flushList(state);
    state.paragraph.push(line.trim());
  }
  if (state.fence) state.out.push(codeBlock(state.fence));
  flushAll(state);
  return state.out.join('\n');
}

/** Markdown to HTML (escaped, a fixed set of tags). */
export function markdownToHtml(source: string): string {
  return render(escapeHtml(source.replace(/\r\n?/g, '\n')).split('\n'));
}
