// Mail's rules on top of the app's frame sanitizer (lib/sanitize), which
// removes scripts, handlers, forms, frames and every URL nobody vouched for.
// Here: remote images go through Aird's image proxy or are held back until
// the person allows them, tracking pixels are dropped and counted, cid:
// images come from the message itself, and no remote font loads.
import { createFrameSanitizer, type FrameSanitizer } from '@lib/sanitize';
import { deceptiveLink } from './links';

export type ImagePolicy =
  /** Hold remote images back (they show as a placeholder). */
  | { readonly kind: 'block' }
  /** Remote URL → same-origin proxy path (null: can't be proxied, drop it). */
  | { readonly kind: 'proxy'; readonly map: ReadonlyMap<string, string | null> };

export interface CleanOptions {
  readonly images: ImagePolicy;
  /** A cid: reference (lower case) → a data: URL, or null while unknown. */
  readonly inline: (ref: string) => string | null;
}

export interface Cleaned {
  /** The body's HTML, safe for the reading frame. */
  readonly html: string;
  /** CSS from the message's <style> elements, cleaned the same way. */
  readonly css: string;
  /** Remote image URLs (http and https) in the message, for asking the proxy. */
  readonly remote: readonly string[];
  /** Remote images held back. */
  readonly blocked: number;
  /** Tracking pixels dropped. */
  readonly trackers: number;
  /** cid: references the body makes (lower case, "cid:…"), loaded or not. */
  readonly cids: readonly string[];
  /** Links whose text names another site than the one they go to. */
  readonly deceptive: number;
}

/** The cid: an inline image without a Content-ID gets in the assembled body. */
export const inlineCid = (index: number): string => `cid:aird-inline-${index}`;

/** Mailing services' tracking hosts. */
const TRACKER_SERVICES = /(?:^|\.)(?:list-manage\.com|mailchimp\.com|sendgrid\.net|mandrillapp\.com|mailgun\.org|hubspotemail\.net|hs-analytics\.net|exacttarget\.com|mktoresp\.com|sparkpostmail\.com|customer\.io|klclick\.com)$/i;
/** Hosts named for tracking: pixel.…, track.…, open.… */
const TRACKER_LABELS = /(?:^|\.)(?:pixel|track|open)\.[a-z.]+$/i;
const isTrackerHost = (host: string) => TRACKER_SERVICES.test(host) || TRACKER_LABELS.test(host);
const TRACKER_PATH = /\/(?:open|track|pixel|beacon|wf\/open)(?:[./?]|$)/i;
const MAX_REMOTE = 200;
/**
 * What a known tracker's src becomes in the sanitizer, so the pass after can
 * find the picture and drop it (were it missed, it's a blank pixel).
 */
const TRACKER_MARK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
/** Attributes that would let a message take focus or keys, or be edited in place. */
const STRIP_ATTR = ['contenteditable', 'tabindex', 'accesskey', 'autofocus'];

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** An open-tracking URL from a known mailing service. */
export function isTrackerUrl(url: string): boolean {
  return TRACKER_PATH.test(url) && isTrackerHost(hostOf(url));
}

function tinyNumber(value: string | null): boolean {
  if (value === null) return false;
  const number = Number.parseFloat(value);
  return Number.isFinite(number) && number <= 2;
}

/** A 1×1 or hidden image: a tracking pixel whatever its host. */
export function isHiddenImage(el: Element): boolean {
  const style = (el.getAttribute('style') ?? '').toLowerCase().replace(/\s+/g, '');
  if (tinyNumber(el.getAttribute('width')) && tinyNumber(el.getAttribute('height'))) return true;
  if (/(?:^|;)(?:display:none|visibility:hidden)/.test(style)) return true;
  return /(?:^|;)width:[0-2](?:px)?(?:;|$)/.test(style) && /(?:^|;)height:[0-2](?:px)?(?:;|$)/.test(style);
}

interface Pass {
  options: CleanOptions;
  remote: Set<string>;
  cids: Set<string>;
  blocked: number;
  trackers: number;
}

let current: Pass | null = null;
let sanitizer: FrameSanitizer | null = null;

function image(pass: Pass, value: string): string | null {
  if (/^cid:/i.test(value)) {
    pass.cids.add(value.toLowerCase());
    return pass.options.inline(value.toLowerCase());
  }
  if (/^data:image\//i.test(value)) return value;
  if (!/^https?:\/\//i.test(value)) return null;
  if (isTrackerUrl(value)) {
    pass.trackers += 1;
    return TRACKER_MARK;
  }
  if (pass.remote.size < MAX_REMOTE) pass.remote.add(value);
  if (pass.options.images.kind === 'block') {
    pass.blocked += 1;
    return null;
  }
  // A path on this site: the frame (srcdoc) resolves it against Aird.
  return pass.options.images.map.get(value) ?? null;
}

/** One sanitizer for every message; its URL rule reads the pass in progress. */
function frameSanitizer(): FrameSanitizer {
  sanitizer ??= createFrameSanitizer({
    url: (value, use) => {
      if (use.kind === 'link') return value;
      if (use.kind === 'font' || !current) return null;
      return image(current, value);
    },
  });
  return sanitizer;
}

/** Clean a message's HTML for the reading frame. */
export function cleanHtml(html: string, options: CleanOptions): Cleaned {
  const pass: Pass = { options, remote: new Set(), cids: new Set(), blocked: 0, trackers: 0 };
  current = pass;
  let text: string;
  try {
    text = frameSanitizer().document(html);
  } finally {
    current = null;
  }
  const doc = new DOMParser().parseFromString(text, 'text/html');
  for (const img of doc.querySelectorAll('img')) {
    if (img.getAttribute('src') === TRACKER_MARK) {
      img.remove(); // counted when its URL was seen
    } else if (isHiddenImage(img)) {
      if (!img.hasAttribute('src') && pass.blocked > 0) pass.blocked -= 1;
      pass.trackers += 1;
      img.remove();
    } else if (!img.hasAttribute('src')) {
      // Held back (or not loadable): a placeholder keeps the layout.
      img.setAttribute('data-aird-held', '');
    }
  }
  for (const el of doc.querySelectorAll(STRIP_ATTR.map((name) => `[${name}]`).join(','))) {
    for (const name of STRIP_ATTR) el.removeAttribute(name);
  }
  let deceptive = 0;
  for (const link of doc.querySelectorAll('a[href]')) if (deceptiveLink(link.getAttribute('href') ?? '', link.textContent ?? '')) deceptive += 1;
  const css = [...doc.querySelectorAll('style')]
    .map((node) => {
      const sheet = node.textContent ?? '';
      node.remove();
      return sheet;
    })
    .join('\n');
  return { html: doc.body.innerHTML, css, remote: [...pass.remote], blocked: pass.blocked, trackers: pass.trackers, cids: [...pass.cids], deceptive };
}

/** Remote image URLs in a message (to sign them before showing). */
export function remoteImages(html: string): string[] {
  return [...cleanHtml(html, { images: { kind: 'block' }, inline: () => null }).remote];
}
