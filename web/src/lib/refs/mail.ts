// References in mail: most mail apps can't show chips, so every reference in a
// mail Aird sends is also an ordinary link (a small pill in HTML, "Title (kind)
// <link>" in plain text), and every /r/ link in a received mail, or a plain
// Aird link to a list, poll, meeting or mail, turns back into a chip, also
// when Outlook Safe Links or a Google redirect wrapped it.
//
//   toMailHtml(token, resolved, 'https://example.net')   → '<a href="https://example.net/r/list/…" style="…">$$ Groceries</a>'
//   toMailText(token, resolved, origin)                 → 'Groceries (list) <https://example.net/r/list/…>'
//   linkRefsInHtml(html, lookup, origin) / linkRefsInText(text, lookup, origin)   whole bodies
//   fromMailHtml(html, [origin])                        → the reference links in a received mail
//   refFromAnchor(a, [origin]) / refFromHref(href, [origin])   one link
import { SIGNS, type RefKind, type RefToken, type ResolvedRef } from '@contracts/refs';
import type { MessageKey } from '@contracts/ui';
import { t } from '@lib/i18n';
import { escapeAttr, escapeText, refPath } from './api';
import { findTokens, kindOfWord, MAX_REFS, splitRefs, tokenText, type RefPart } from './parse';

/** Answers for the tokens of a text: a map by refKey ('list:groceries-…') or a function. */
export type RefLookup = ReadonlyMap<string, ResolvedRef> | ((token: RefToken) => ResolvedRef | null | undefined);

function look(lookup: RefLookup | undefined, token: RefToken): ResolvedRef | null {
  if (!lookup) return null;
  if (typeof lookup === 'function') return lookup(token) ?? null;
  return lookup.get(`${token.kind}:${token.name}`) ?? null;
}

/**
 * Inline styles that Gmail, Outlook and phone mail apps keep. A light pill with
 * dark blue text reads on a light page, stays a readable island on a dark one,
 * and inverts cleanly where the app inverts colours. Without the styles it is
 * a plain underlined link with the same text.
 */
export const PILL_STYLE = [
  'display:inline-block',
  'padding:0 6px',
  'border:1px solid rgb(198,218,252)',
  'border-radius:9999px',
  'background-color:rgb(232,240,254)',
  'color:rgb(26,86,196)',
  'font-weight:600',
  'line-height:1.5',
  'text-decoration:none',
  'white-space:nowrap',
].join(';');

/** The origin without trailing slashes. */
function bare(origin: string): string {
  let end = origin.length;
  while (end > 0 && origin.charAt(end - 1) === '/') end -= 1;
  return origin.slice(0, end);
}

export function refUrl(token: RefToken, origin: string = globalThis.location.origin): string {
  return bare(origin) + refPath(token);
}

function isPerson(kind: RefKind): boolean {
  return kind === 'person' || kind === 'contact';
}

/** What a reference reads as outside Aird: '@Lakshmi', '$$ Groceries', or the token when its title is unknown. */
export function mailLabel(token: RefToken, resolved: ResolvedRef | null | undefined): string {
  const title = resolved?.title?.trim() ?? '';
  if (!title) return tokenText(token);
  return isPerson(token.kind) ? `@${title}` : `${SIGNS[token.kind]} ${title}`;
}

/** Whether a reference becomes a link at all: not when it is gone, or unknown even to the writer. */
function linkable(resolved: ResolvedRef | null | undefined): boolean {
  if (!resolved) return true;
  if (resolved.state === 'gone') return false;
  return resolved.state === 'ok' || resolved.title.trim() !== '';
}

/** One reference as the HTML part's pill link. */
export function toMailHtml(token: RefToken, resolved: ResolvedRef | null | undefined, origin: string = globalThis.location.origin): string {
  const label = escapeText(mailLabel(token, resolved));
  if (!linkable(resolved)) return label;
  return `<a href="${escapeAttr(refUrl(token, origin))}" style="${PILL_STYLE}">${label}</a>`;
}

/** One reference as the plain-text part reads it: 'Groceries (list) <https://…/r/list/…>'. */
export function toMailText(token: RefToken, resolved: ResolvedRef | null | undefined, origin: string = globalThis.location.origin): string {
  const label = mailLabel(token, resolved);
  if (!linkable(resolved)) return label;
  const url = refUrl(token, origin);
  if (isPerson(token.kind) || !resolved?.title?.trim()) return `${label} <${url}>`;
  const word = t(`core.refs.word.${token.kind}` as MessageKey);
  return `${resolved.title.trim()} (${word}) <${url}>`;
}

/** A plain-text body with each reference written out as text and a link. */
export function linkRefsInText(text: string, lookup?: RefLookup, origin: string = globalThis.location.origin): string {
  return splitRefs(text)
    .map((part) => (typeof part === 'string' ? part : toMailText(part, look(lookup, part), origin)))
    .join('');
}

const SKIP_TAGS = new Set(['A', 'CODE', 'PRE', 'STYLE', 'SCRIPT', 'TEXTAREA', 'KBD', 'SAMP']);

function skipped(node: Node): boolean {
  for (let at: Node | null = node.parentNode; at; at = at.parentNode) {
    if (at.nodeType === 1 && SKIP_TAGS.has((at as Element).tagName)) return true;
  }
  return false;
}

/** One part of a text node in a mail: the text, a pill link, or a reference's plain label. */
function mailNode(doc: Document, part: RefPart, lookup: RefLookup | undefined, origin: string): Node {
  if (typeof part === 'string') return doc.createTextNode(part);
  const resolved = look(lookup, part);
  const label = mailLabel(part, resolved);
  if (!linkable(resolved)) return doc.createTextNode(label);
  const link = doc.createElement('a');
  link.setAttribute('href', refUrl(part, origin));
  link.setAttribute('style', PILL_STYLE);
  link.textContent = label;
  return link;
}

/**
 * An HTML body with each reference in its text made a pill link. Text in
 * links, code and preformatted blocks stays as it is; at most MAX_REFS links.
 */
export function linkRefsInHtml(html: string, lookup?: RefLookup, origin: string = globalThis.location.origin): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */);
  const texts: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) texts.push(node as Text);
  let left = MAX_REFS;
  for (const node of texts) {
    if (left <= 0) break;
    const value = node.data;
    if (skipped(node)) continue;
    const parts = splitRefs(value, left);
    if (parts.length === 1 && parts[0] === value) continue;
    const fragment = doc.createDocumentFragment();
    for (const part of parts) {
      if (typeof part !== 'string') left -= 1;
      fragment.append(mailNode(doc, part, lookup, origin));
    }
    node.replaceWith(fragment);
  }
  return doc.body.innerHTML;
}

const SAFE_LINKS = /(^|\.)safelinks\.protection\.outlook\.com$/i;
const TEAMS_SAFE_LINKS = /^statics\.teams\.cdn\.office\.net$/i;
const GOOGLE = /^(?:www\.)?google\.[a-z]{2,3}(?:\.[a-z]{2})?$/i;

/** The address a wrapped link really goes to (Outlook Safe Links, Google redirects; nested ones too). */
export function unwrapLink(href: string): string {
  let current = href.trim();
  for (let round = 0; round < 4; round += 1) {
    let url: URL;
    try {
      url = new URL(current);
    } catch {
      return current;
    }
    let inner: string | null = null;
    if (SAFE_LINKS.test(url.hostname) || (TEAMS_SAFE_LINKS.test(url.hostname) && url.pathname.includes('/safelinks/'))) {
      inner = url.searchParams.get('url');
    } else if (GOOGLE.test(url.hostname) && url.pathname === '/url') {
      inner = url.searchParams.get('q') ?? url.searchParams.get('url');
    }
    if (!inner || !/^https?:\/\//i.test(inner)) return current;
    current = inner;
  }
  return current;
}

export interface MailRefLink {
  /** The link as it was in the mail. */
  readonly href: string;
  /** Where it really goes, unwrapped. */
  readonly url: string;
  /** The link's text. */
  readonly text: string;
  /** A /r/ link or a meeting link: the token to show as a chip. */
  readonly token?: RefToken;
  /**
   * A plain Aird link by id (/lists?id=…, /polls?id=…, /mail?email=…): the
   * item, to name with nameFor() from '@lib/refs/api' before showing a chip.
   */
  readonly entity?: { readonly kind: RefKind; readonly id: string; readonly accountId?: string };
}

/** A name that reads back as exactly this token (so a crafted link can't smuggle anything else in). */
function validToken(kind: RefKind, name: string): RefToken | null {
  const text = tokenText({ kind, name });
  const [found] = findTokens(text, 1);
  if (!found || found.start !== 0 || found.end !== text.length) return null;
  if (found.kind !== kind && !(kind === 'contact' && found.kind === 'person')) return null;
  return { kind, name: found.name };
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;

function byId(kind: RefKind, id: string | null | undefined, accountId?: string | null): MailRefLink['entity'] | undefined {
  if (!id || !ID.test(id)) return undefined;
  return accountId ? { kind, id, accountId } : { kind, id };
}

function decode(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

type Found = Pick<MailRefLink, 'token' | 'entity'>;

/** '/r/<word>/<name>' (a line: '/r/line/<slug>/<name>'). */
function readRefPath(parts: readonly string[]): Found | null {
  const kind = kindOfWord(parts[1] ?? '');
  const names = parts.slice(2).map(decode);
  if (!kind || names.some((name) => name === null) || names.length > (kind === 'line' ? 2 : 1)) return null;
  const token = validToken(kind, names.join('/'));
  return token ? { token } : null;
}

function entityFound(entity: MailRefLink['entity'] | undefined): Found | null {
  return entity ? { entity } : null;
}

/** The sections' own addresses: '/lists?id=…' or '/lists#…', '/polls?id=…', '/mail?email=…&emailAccount=…'. */
function readSectionUrl(first: string, url: URL): Found | null {
  const hashId = url.hash.startsWith('#') ? url.hash.slice(1) : '';
  const query = url.searchParams;
  if (first === 'lists') return entityFound(byId('list', query.get('id') ?? hashId));
  if (first === 'polls') return entityFound(byId('poll', query.get('id') ?? hashId));
  if (first === 'mail') return entityFound(byId('mail', query.get('email'), query.get('emailAccount') ?? query.get('account')));
  return null;
}

function readAirdUrl(url: URL): Found | null {
  const parts = url.pathname.split('/').filter(Boolean);
  const first = parts[0] ?? '';
  if (first === 'r' && parts.length >= 3) return readRefPath(parts);
  if (first === 'meet' && parts.length === 2) {
    const token = validToken('meet', decode(parts[1] ?? '') ?? '');
    return token ? { token } : null;
  }
  return parts.length === 1 ? readSectionUrl(first, url) : null;
}

function originsOf(origins?: readonly string[]): readonly string[] {
  if (origins?.length) return origins.map(bare);
  return [globalThis.location.origin];
}

/** The reference a link stands for, or null. Relative links count as this site's. */
export function refFromHref(href: string, origins?: readonly string[], text = ''): MailRefLink | null {
  const raw = String(href ?? '').trim();
  if (!raw) return null;
  const allowed = originsOf(origins);
  const unwrapped = unwrapLink(raw);
  let url: URL;
  try {
    url = new URL(unwrapped, allowed[0]);
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !allowed.includes(url.origin)) return null;
  const found = readAirdUrl(url);
  return found ? { href: raw, url: url.href, text, ...found } : null;
}

/** The reference an <a> in a mail stands for, or null. */
export function refFromAnchor(anchor: Element, origins?: readonly string[]): MailRefLink | null {
  const href = anchor.getAttribute('href');
  return href ? refFromHref(href, origins, (anchor.textContent ?? '').trim()) : null;
}

/** Every reference link in a received mail's HTML, in order. */
export function fromMailHtml(html: string, origins?: readonly string[]): readonly MailRefLink[] {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const found: MailRefLink[] = [];
  for (const anchor of doc.body.querySelectorAll('a[href]')) {
    const link = refFromAnchor(anchor, origins);
    if (link) found.push(link);
    if (found.length >= MAX_REFS) break;
  }
  return found;
}
