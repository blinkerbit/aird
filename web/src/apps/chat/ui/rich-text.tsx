// Chat bodies are a small HTML subset the server cleans with bleach
// (p, br, strong, em, u, s, a, code, lists and tables; old messages also b and
// i). They are parsed in an inert document and rebuilt as Preact nodes: only
// those tags survive, no attributes, only http(s) and mailto links, and
// nothing is ever written as HTML. A table scrolls sideways inside the bubble.
//
// With `refs`, references show as chips (the kit's RefChip, @kit/ref): a
// person as '@Name', a mention of you in bold colour, '@everyone' as a mark.
// Never inside code or a link, and web addresses stay links. The old explicit
// forms ('#list:groceries', '$$poll:lunch', '//meet:standup') still show as
// buttons (the `collab` hook).
import type { ComponentChildren, JSX } from 'preact';
import { Fragment, h } from 'preact';
import { RefChip, refRuns } from '@kit/ref';
import type { RefMatch } from '@lib/refs/parse';
import { bodyText, chatPlain, isFormatted } from '../data/format';
import { EVERYONE } from '../data/uses';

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

export interface RichTextRefs {
  /** Who is reading: a chip naming them stands out. */
  readonly me?: string;
  /** Chips that open nothing (a quote inside a button, a preview). */
  readonly inert?: boolean;
}

export interface RichTextOptions {
  /** Usernames that may be shown as @mentions (members of the conversation); without `refs` only. */
  readonly mentions?: ReadonlySet<string>;
  /** Turn plain-text URLs into links (bodies from the composer are plain text). */
  readonly linkify?: boolean;
  /** Called with a token like $$poll:slug or #list:slug, to render a live card link. */
  readonly collab?: (token: string) => ComponentChildren | null;
  /** Show references as chips. */
  readonly refs?: RichTextRefs;
}

const URL_RE = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]}]/g;
const MENTION_RE = /@([A-Za-z0-9_.\-@]+)/g;
const COLLAB_RE = /(?:\$\$|\/\/|#)[A-Za-z0-9:-]+/g;
/** With chips, only the old explicit forms are left for the collab hook (anything else that looks like a sign was escaped or isn't a token). */
const EXPLICIT_RE = /(?:\$\$|\/\/|#)(?:list|poll|meet):[a-z0-9-]+/gi;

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

/** A reference as a chip; '@everyone' as a mark of its own. */
function chipFor(token: RefMatch, refs: RichTextRefs): ComponentChildren {
  if (token.kind === 'person' && token.name === EVERYONE) return h('span', { class: 'chat-mention chat-mention-all' }, token.raw);
  const mine = token.kind === 'person' && !!refs.me && token.name.toLowerCase() === refs.me.toLowerCase();
  return h(RefChip, { token, size: 'sm', inert: refs.inert === true, ...(mine ? { class: 'chat-mention-me' } : {}) });
}

/** Plain text with mentions, list/poll/meeting tokens and (optionally) URLs picked out. */
export function textRuns(text: string, options: RichTextOptions, keyBase = ''): ComponentChildren[] {
  const refs = options.refs;
  if (refs) {
    // URLs are never read as references (the parser skips them); links and old forms in the plain runs as before.
    return refRuns(text, { keyBase, plain: (run, key) => legacyRuns(run, options, key, true), chip: (token) => chipFor(token, refs) });
  }
  return legacyRuns(text, options, keyBase, false);
}

function legacyRuns(text: string, options: RichTextOptions, keyBase: string, explicitOnly: boolean): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  const sources = explicitOnly ? [] : [MENTION_RE.source];
  if (options.linkify) sources.unshift(URL_RE.source);
  if (options.collab) sources.push(explicitOnly ? EXPLICIT_RE.source : COLLAB_RE.source);
  if (!sources.length) return [text];
  const pattern = new RegExp(sources.join('|'), explicitOnly ? 'gi' : 'g');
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

/** Inside code nothing is a reference or a link; inside a link, no chips (a chip in a link would be a control in a control). */
function insideOf(tag: string, options: RichTextOptions): RichTextOptions | null {
  if (tag === 'CODE') return null;
  if (tag === 'A') return { linkify: false };
  return options;
}

function walk(node: Node, options: RichTextOptions | null, key: string): JSX.Element {
  if (node.nodeType === 3) return h(Fragment, { key }, options ? textRuns(node.textContent ?? '', options, key) : (node.textContent ?? ''));
  if (node.nodeType !== 1) return h(Fragment, { key });
  const el = node as Element;
  const tag = el.tagName;
  const inside = STRUCTURE.has(tag) ? [...el.childNodes].filter((child) => child.nodeType === 1) : [...el.childNodes];
  const within = options ? insideOf(tag, options) : null;
  const kids = inside.map((child, at) => walk(child, within, `${key}.${at}`));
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

/**
 * Plain text (a reply's quote, a pinned message, the reply being written) with
 * its references as chips that open nothing: they sit inside buttons.
 */
export function quoteRuns(text: string, me?: string): ComponentChildren[] {
  return refRuns(text, { keyBase: 'q', chip: (token) => chipFor(token, { inert: true, ...(me ? { me } : {}) }) });
}

/** Whether a body has anything to show. */
export function hasText(body: string): boolean {
  return bodyText(body) !== '';
}

/** The body as plain text (previews, copy, replies, notifications). */
export function plainText(body: string): string {
  return bodyText(body);
}
