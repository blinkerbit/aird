// References in a received mail (docs/references-plan.md, "Mail: chips outside
// Aird are links"). The links Aird wrote (/r/ pill links), plain Aird links
// (/lists?id=…, /polls?id=…, /mail?email=…) and those wrapped by Outlook Safe
// Links or Google's redirect become chips: hover or press one for its peek.
// Mentions written Outlook-style (a mailto: link whose text starts with "@")
// read as mentions; one of me (my address, or a /r/person/<me> link) stands out.
//
// The frame's document is marked before it is shown (markRefs, in
// buildDocument); a hover or press inside the frame reaches the page through
// a stand-in element over the link (the peek needs one in the page to sit by).
import { useEffect, useRef } from 'preact/hooks';
import type { RefToken } from '@contracts/refs';
import { hoverChip, leaveChip, togglePeek } from '@kit/ref/state';
import { nameFor } from '@lib/refs/api';
import { refFromAnchor } from '@lib/refs/mail';
import { refKey } from '@lib/refs/parse';

/** Who is reading, so their own mentions stand out. */
export interface RefMarks {
  /** Origins Aird links count from (this site's). */
  readonly origins: readonly string[];
  readonly username: string;
  /** My addresses, lower case. */
  readonly addresses: ReadonlySet<string>;
}

export const REF_ATTR = 'data-aird-ref';
export const ENTITY_ATTR = 'data-aird-entity';
/** Most links marked in one message (a newsletter with thousands stays a newsletter). */
const MAX_MARKS = 200;

function mailtoAddress(href: string): string {
  if (!/^mailto:/i.test(href)) return '';
  try {
    return decodeURIComponent(href.slice(7).split('?')[0] ?? '')
      .trim()
      .toLowerCase();
  } catch {
    return '';
  }
}

/** A mailto: link written "@Name": a mention (of me, when it's my address). */
function markMention(anchor: Element, address: string, marks: RefMarks): boolean {
  if (!(anchor.textContent ?? '').trim().startsWith('@')) return false;
  anchor.classList.add('aird-mention');
  if (marks.addresses.has(address)) anchor.classList.add('aird-mention-me');
  return true;
}

/** An Aird link: a chip now (a token), or once it's named (an item by id). */
function markLink(anchor: Element, marks: RefMarks): boolean {
  const found = refFromAnchor(anchor, marks.origins);
  if (found?.token) {
    const { kind, name } = found.token;
    anchor.setAttribute(REF_ATTR, refKey(found.token));
    anchor.classList.add('aird-ref');
    if ((kind === 'person' || kind === 'contact') && name.toLowerCase() === marks.username.trim().toLowerCase()) anchor.classList.add('aird-mention-me');
  } else if (found?.entity) {
    anchor.setAttribute(ENTITY_ATTR, JSON.stringify(found.entity));
    anchor.classList.add('aird-ref', 'aird-ref-link');
  } else {
    return false;
  }
  // The mail's own colours (the sender's pill style) give way to the theme's.
  anchor.removeAttribute('style');
  anchor.setAttribute('aria-haspopup', 'dialog');
  return true;
}

/** Mark the reference links and mentions in a message's document. Returns how many it marked. */
export function markRefs(doc: Document, marks: RefMarks): number {
  let count = 0;
  for (const anchor of doc.body.querySelectorAll('a[href]')) {
    if (count >= MAX_MARKS) break;
    const address = mailtoAddress(anchor.getAttribute('href') ?? '');
    const done = address ? markMention(anchor, address, marks) : markLink(anchor, marks);
    if (done) count += 1;
  }
  return count;
}

/** The token a marked link stands for, if it has one already. */
export function tokenOf(anchor: Element): RefToken | null {
  const raw = anchor.getAttribute(REF_ATTR) ?? '';
  const at = raw.indexOf(':');
  if (at < 1) return null;
  return { kind: raw.slice(0, at) as RefToken['kind'], name: raw.slice(at + 1) };
}

type Entity = { readonly kind: RefToken['kind']; readonly id: string; readonly accountId?: string };

function entityOf(anchor: Element): Entity | null {
  try {
    const parsed = JSON.parse(anchor.getAttribute(ENTITY_ATTR) ?? 'null') as Entity | null;
    return parsed && typeof parsed.id === 'string' && typeof parsed.kind === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/** A plain Aird link's short name (asked once per link, and only when it's hovered or pressed). */
const named = new WeakMap<Element, Promise<RefToken | null>>();

export function tokenFor(anchor: Element): Promise<RefToken | null> {
  const known = tokenOf(anchor);
  if (known) return Promise.resolve(known);
  const cached = named.get(anchor);
  if (cached) return cached;
  const entity = entityOf(anchor);
  if (!entity) return Promise.resolve(null);
  const asked = nameFor({ ...entity, title: (anchor.textContent ?? '').trim().slice(0, 200) }).then(
    (answer) => {
      const token = { kind: answer.kind, name: answer.name };
      anchor.setAttribute(REF_ATTR, refKey(token));
      return token;
    },
    () => null,
  );
  named.set(anchor, asked);
  return asked;
}

export const isMarked = (anchor: Element | null): anchor is HTMLAnchorElement => !!anchor && (anchor.hasAttribute(REF_ATTR) || anchor.hasAttribute(ENTITY_ATTR));

/**
 * The stand-in over a link in the frame, in the page (the peek sits by it):
 * one per link, so the peek knows which one it's open on.
 */
export function standIn(wrapper: HTMLElement, frame: HTMLIFrameElement, anchor: HTMLAnchorElement, made: WeakMap<Element, HTMLElement>): HTMLElement {
  let proxy = made.get(anchor);
  if (!proxy || !proxy.isConnected) {
    proxy = wrapper.ownerDocument.createElement('span');
    proxy.className = 'mail-ref-standin';
    proxy.setAttribute('aria-hidden', 'true');
    wrapper.append(proxy);
    made.set(anchor, proxy);
  }
  const zoom = Number.parseFloat(frame.contentDocument?.documentElement.style.zoom || '1') || 1;
  const link = anchor.getBoundingClientRect();
  const box = frame.getBoundingClientRect();
  const outer = wrapper.getBoundingClientRect();
  proxy.style.left = `${box.left - outer.left + link.left * zoom}px`;
  proxy.style.top = `${box.top - outer.top + link.top * zoom}px`;
  proxy.style.width = `${Math.max(1, link.width * zoom)}px`;
  proxy.style.height = `${Math.max(1, link.height * zoom)}px`;
  return proxy;
}

export interface FrameRefs {
  /** The element around the frame (position: relative) the stand-ins go in. */
  readonly wrapper: { current: HTMLDivElement | null };
  /** A press on a link: true when it was a reference (its peek opens instead). */
  readonly onLink: (anchor: HTMLAnchorElement, keyboard: boolean, fallback: () => void) => boolean;
  /** The pointer is over this marked link (null: over none). */
  readonly onRefHover: (anchor: HTMLAnchorElement | null) => void;
}

/** Hover and press peeks for the reference links of one message frame. */
export function useFrameRefs(): FrameRefs {
  const wrapper = useRef<HTMLDivElement | null>(null);
  const made = useRef(new WeakMap<Element, HTMLElement>());
  const hovered = useRef<HTMLAnchorElement | null>(null);

  useEffect(
    () => () => {
      const now = hovered.current;
      const proxy = now ? made.current.get(now) : null;
      if (proxy) leaveChip(proxy);
    },
    [],
  );

  const proxyFor = (anchor: HTMLAnchorElement): HTMLElement | null => {
    const host = wrapper.current;
    const frame = host?.querySelector('iframe');
    if (!host || !frame || !anchor.isConnected) return null;
    return standIn(host, frame, anchor, made.current);
  };

  const onRefHover = (anchor: HTMLAnchorElement | null) => {
    const before = hovered.current;
    if (before === anchor) return;
    hovered.current = anchor;
    const old = before ? made.current.get(before) : null;
    if (old) leaveChip(old);
    if (!anchor) return;
    void tokenFor(anchor).then((token) => {
      if (!token || hovered.current !== anchor) return;
      const proxy = proxyFor(anchor);
      if (proxy) hoverChip(proxy, token);
    });
  };

  const onLink = (anchor: HTMLAnchorElement, keyboard: boolean, fallback: () => void): boolean => {
    if (!isMarked(anchor)) return false;
    void tokenFor(anchor).then((token) => {
      const proxy = token ? proxyFor(anchor) : null;
      if (token && proxy) togglePeek(proxy, token, keyboard);
      else fallback();
    });
    return true;
  };

  return { wrapper, onLink, onRefHover };
}
