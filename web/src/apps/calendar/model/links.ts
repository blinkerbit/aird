// Links an event carries: Aird's own copies (list items, list events and Meet
// rooms that Aird writes into Stalwart, aird/mail/calendar.py), join links for
// online meetings, and map links for places.
import type { CalendarEvent } from './types';

export type CopyKind = 'list' | 'list-event' | 'meet';

/** An event Aird wrote for one of its own items: shown as a link to that item, never edited here. */
export interface AirdCopy {
  readonly kind: CopyKind;
  readonly id: string;
  /** Where the item lives in Aird (same-origin path). */
  readonly url: string;
}

/** Id lengths of Aird's ids (secrets.token_urlsafe(12) and (10)). */
const ID_LENGTH: Readonly<Record<CopyKind, number>> = { list: 16, 'list-event': 16, meet: 14 };
const UID_RE = /^aird-(list-event|list|meet)-(.+)@[^@]+$/;

function idFrom(kind: CopyKind, rest: string): string {
  const length = ID_LENGTH[kind];
  // Per-person copies are "<id>-<username>", series invitations just "<id>".
  if (rest.length > length && rest[length] === '-') return rest.slice(0, length);
  if (rest.length === length) return rest;
  const dash = rest.lastIndexOf('-');
  return dash > 0 ? rest.slice(0, dash) : rest;
}

/** Same-origin Aird paths in a text (absolute links to this site become paths). */
function airdPaths(text: string, origin: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s<>"')]+/g)) {
    try {
      const url = new URL(match[0]);
      if (url.origin === origin) out.push(url.pathname + url.search);
    } catch {
      // not a URL
    }
  }
  return out;
}

export function airdCopy(event: Pick<CalendarEvent, 'uid' | 'description'>, origin = currentOrigin()): AirdCopy | null {
  const match = UID_RE.exec(event.uid ?? '');
  if (!match) return null;
  const kind = match[1] as CopyKind;
  const id = idFrom(kind, match[2] ?? '');
  if (!id) return null;
  const inText = airdPaths(event.description ?? '', origin);
  switch (kind) {
    case 'meet':
      return { kind, id, url: `/meet?id=${encodeURIComponent(id)}` };
    case 'list-event': {
      const listLink = inText.find((path) => path.startsWith('/lists'));
      return { kind, id, url: listLink ?? '/lists' };
    }
    default:
      return { kind, id, url: `/lists?note=${encodeURIComponent(id)}` };
  }
}

function currentOrigin(): string {
  return typeof location === 'undefined' ? 'http://localhost' : location.origin;
}

const JOIN_HOSTS = [/(^|\.)meet\.google\.com$/, /(^|\.)zoom\.us$/, /(^|\.)teams\.microsoft\.com$/, /(^|\.)teams\.live\.com$/, /(^|\.)webex\.com$/, /(^|\.)whereby\.com$/, /(^|\.)meet\.jit\.si$/];

function isJoinUrl(url: URL, origin: string): boolean {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (url.origin === origin) return url.pathname.startsWith('/meet/');
  return JOIN_HOSTS.some((re) => re.test(url.hostname));
}

/** The link to join an online meeting: a virtual location, else a known meeting link in the place or notes. */
export function joinLink(event: CalendarEvent, origin = currentOrigin()): string | null {
  for (const place of Object.values(event.virtualLocations ?? {})) {
    if (place.uri && /^https?:/i.test(place.uri)) return place.uri;
  }
  const texts = [...Object.values(event.locations ?? {}).map((place) => `${place.name ?? ''} ${place.description ?? ''}`), event.description ?? ''];
  for (const text of texts) {
    for (const match of text.matchAll(/https?:\/\/[^\s<>"')]+/g)) {
      try {
        const url = new URL(match[0]);
        if (isJoinUrl(url, origin)) return url.toString();
      } catch {
        // not a URL
      }
    }
  }
  return null;
}

/** The event's place as text (first location), without a join link. */
export function placeName(event: CalendarEvent): string {
  const place = Object.values(event.locations ?? {})[0];
  return (place?.name ?? '').trim();
}

/** A map search for a place, unless it is a link. */
export function mapLink(place: string): string | null {
  if (!place || /^https?:\/\//i.test(place)) return null;
  return `https://www.openstreetmap.org/search?query=${encodeURIComponent(place)}`;
}

/** Split text into plain parts and links, for showing notes with clickable links (no HTML). */
export function linkify(text: string): { text: string; href?: string }[] {
  const out: { text: string; href?: string }[] = [];
  let last = 0;
  for (const match of text.matchAll(/https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)]/g)) {
    const at = match.index ?? 0;
    if (at > last) out.push({ text: text.slice(last, at) });
    out.push({ text: match[0], href: match[0] });
    last = at + match[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** Whether an event's description is HTML (Outlook and Google invites send it so). */
export function isHtmlDescription(event: Pick<CalendarEvent, 'descriptionContentType'>): boolean {
  return /^\s*text\/html\b/i.test(event.descriptionContentType ?? '');
}

/**
 * A description as plain text, for editing and for plain-text copies (.ics,
 * links): an HTML one keeps its lines and drops its markup. Only text is read
 * from it; it's shown with RichText from the kit.
 */
export function descriptionText(event: Pick<CalendarEvent, 'description' | 'descriptionContentType'>): string {
  const text = event.description ?? '';
  if (!text || !isHtmlDescription(event)) return text;
  // A parsed document runs no scripts and loads nothing.
  const doc = new DOMParser().parseFromString(text, 'text/html');
  for (const hidden of doc.querySelectorAll('script, style, template, noscript')) hidden.remove();
  for (const br of doc.querySelectorAll('br')) br.replaceWith('\n');
  for (const block of doc.querySelectorAll('p, div, li, tr, h1, h2, h3, h4, h5, h6, blockquote, pre')) block.append('\n');
  const lines = (doc.body.textContent ?? '').split('\n').map((line) => line.trimEnd());
  return lines.join('\n').replaceAll(/\n{3,}/g, '\n\n').trim();
}
