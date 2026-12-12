// Chat bodies are a small HTML subset the server cleans with bleach
// (p, br, strong, em, u, s, a, code, lists and tables; old messages also b and
// i). They are parsed in an inert document and rebuilt as Preact nodes: only
// those tags survive, no attributes, only http(s) and mailto links, and
// nothing is ever written as HTML. A table scrolls sideways inside the bubble.
import type { ComponentChildren, JSX } from 'preact';
import { Fragment, h } from 'preact';
import { bodyText, chatPlain, isFormatted } from '../data/format';

const INLINE: Readonly<Record<string, string>> = {
  STRONG: 'strong',
  B: 'strong',
  EM: 'em',
  I: 'em',
  U: 'u',
  S: 's',
  DEL: 's',
  STRIKE: 's',
  CODE: 'code',
  UL: 'ul',
  OL: 'ol',
  LI: 'li',
  THEAD: 'thead',
  TBODY: 'tbody',
  TR: 'tr',
  TH: 'th',
  TD: 'td',
};
/** Elements whose own text is only the whitespace between their children. */
const STRUCTURE = new Set(['UL', 'OL', 'TABLE', 'THEAD', 'TBODY', 'TR']);
const SAFE_HREF = /^(?:https?:|mailto:)/i;

export interface RichTextOptions {
  /** Usernames that may be shown as @mentions (members of the conversation). */
  readonly mentions?: ReadonlySet<string>;
  /** Turn plain-text URLs into links (bodies from the composer are plain text). */
  readonly linkify?: boolean;
  /** Called with a token like $$poll:slug or #list:slug, to render a live card link. */
  readonly collab?: (token: string) => ComponentChildren | null;
}

const URL_RE = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]}]/g;
const MENTION_RE = /@([A-Za-z0-9_.\-@]+)/g;
const COLLAB_RE = /(?:\$\$|\/\/|#)[A-Za-z0-9:-]+/g;

function link(href: string, children: ComponentChildren, key?: string | number): JSX.Element {
  return h('a', { key, href, target: '_blank', rel: 'noopener noreferrer', class: 'chat-link' }, children);
}

function runNode(whole: string, before: string, options: RichTextOptions, key: string): JSX.Element | null {
  if (/^https?:/i.test(whole)) return link(whole, whole, key);
  if (whole.startsWith('@')) return options.mentions?.has(whole.slice(1)) ? h('span', { key, class: 'chat-mention' }, whole) : null;
  // A list/poll/meeting token starts a word.
  if (before && !/\s/.test(before)) return null;
  const node = options.collab?.(whole) ?? null;
  return node === null ? null : h(Fragment, { key }, node);
}

/** Plain text with mentions, list/poll/meeting tokens and (optionally) URLs picked out. */
export function textRuns(text: string, options: RichTextOptions, keyBase = ''): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  const sources = [MENTION_RE.source];
  if (options.linkify) sources.unshift(URL_RE.source);
  if (options.collab) sources.push(COLLAB_RE.source);
  const pattern = new RegExp(sources.join('|'), 'g');
  let last = 0;
  let index = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const whole = match[0];
    const key = `${keyBase}r${index}`;
    const node = runNode(whole, text.charAt(match.index - 1), options, key);
    if (node === null) continue;
    index += 1;
    if (match.index > last) out.push(text.slice(last, match.index));
    out.push(node);
    last = match.index + whole.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function walk(node: Node, options: RichTextOptions, key: string): JSX.Element {
  if (node.nodeType === 3) return h(Fragment, { key }, textRuns(node.textContent ?? '', options, key));
  if (node.nodeType !== 1) return h(Fragment, { key });
  const el = node as Element;
  const tag = el.tagName;
  const inside = STRUCTURE.has(tag) ? [...el.childNodes].filter((child) => child.nodeType === 1) : [...el.childNodes];
  const kids = inside.map((child, at) => walk(child, options, `${key}.${at}`));
  if (tag === 'BR') return h('br', { key });
  if (tag === 'P') return h(Fragment, { key }, kids, h('br', null));
  if (tag === 'TABLE') return h('div', { key, class: 'chat-table-wrap' }, h('table', { class: 'chat-table' }, tableBody(el, kids)));
  const href = tag === 'A' ? (el.getAttribute('href') ?? '') : '';
  if (href && SAFE_HREF.test(href)) return h('a', { key, href, target: '_blank', rel: 'noopener noreferrer', class: 'chat-link' }, kids);
  const inline = INLINE[tag];
  return inline ? h(inline, { key }, kids) : h(Fragment, { key }, kids);
}

/** Rows straight under a table go into a tbody, as the browser would put them. */
function tableBody(el: Element, kids: ComponentChildren[]): ComponentChildren {
  const loose = [...el.children].some((child) => child.tagName === 'TR');
  return loose ? h('tbody', null, kids) : kids;
}

let parser: DOMParser | null = null;

function lines(text: string, options: RichTextOptions): JSX.Element {
  return h(
    Fragment,
    null,
    text.split('\n').map((line, at) => (
      <Fragment key={`l${at}`}>
        {at ? <br /> : null}
        {textRuns(line, { ...options, linkify: options.linkify ?? true }, `l${at}`)}
      </Fragment>
    )),
  );
}

/**
 * A message body as Preact nodes, read the way the old page reads it: the
 * formatted HTML subset, else plain text (old HTML-ish bodies are flattened).
 * An empty body gives an empty fragment (check hasText() first).
 */
export function richText(body: string, options: RichTextOptions = {}): JSX.Element {
  const raw = String(body ?? '');
  if (isFormatted(raw) && chatPlain(raw).trim()) {
    parser ??= new DOMParser();
    const doc = parser.parseFromString(`<body>${raw}</body>`, 'text/html');
    const linked = { ...options, linkify: options.linkify ?? true };
    return h(Fragment, null, [...doc.body.childNodes].map((child, at) => walk(child, linked, `n${at}`)));
  }
  return lines(bodyText(raw), options);
}

/** Whether a body has anything to show. */
export function hasText(body: string): boolean {
  return bodyText(body) !== '';
}

/** The body as plain text (previews, copy, replies, notifications). */
export function plainText(body: string): string {
  return bodyText(body);
}
