// Cleaning a message's HTML before it reaches the reading frame. DOMPurify
// removes scripts, event handlers, forms, frames and anything else that could
// act; on top of that every remote image goes through Aird's image proxy (or
// is held back until the person allows it), 1×1 tracking pixels are dropped,
// CSS url()s follow the same rules, and links open in a new tab without
// telling the site where they came from. The frame's own CSP blocks whatever
// might slip past.
import DOMPurify from 'dompurify';

export type ImagePolicy =
  /** Hold remote images back (they show as a placeholder). */
  | { readonly kind: 'block' }
  /** Remote URL → same-origin proxy path (null: can't be proxied, drop it). */
  | { readonly kind: 'proxy'; readonly map: ReadonlyMap<string, string | null> };

export interface CleanOptions {
  readonly images: ImagePolicy;
  /** cid:… or aird-inline:N → a data: URL, or null while unknown. */
  readonly inline: (ref: string) => string | null;
  /** Prefix for proxied paths ("https://aird.example"); the frame needs absolute URLs. */
  readonly origin: string;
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
}

const FORBID_TAGS = ['form', 'input', 'button', 'select', 'option', 'textarea', 'script', 'noscript', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'meta', 'link', 'base', 'svg', 'math', 'template', 'portal', 'dialog'];
const FORBID_ATTR = ['srcset', 'ping', 'action', 'formaction', 'autofocus', 'contenteditable', 'tabindex', 'accesskey', 'popover', 'is'];
const URI_OK = /^(?:https?:|mailto:|tel:|sms:|cid:|aird-inline:|#)/i;
const TRACKER_HOSTS = /(?:^|\.)(?:list-manage\.com|mailchimp\.com|sendgrid\.net|mandrillapp\.com|mailgun\.org|hubspotemail\.net|hs-analytics\.net|exacttarget\.com|mktoresp\.com|sparkpostmail\.com|customer\.io|klclick\.com|pixel\.[a-z.]+|track\.[a-z.]+|open\.[a-z.]+)$/i;
const MAX_REMOTE = 200;

const purify = typeof window === 'undefined' ? null : DOMPurify(window);

function isRemote(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function tinyNumber(value: string | null): boolean {
  if (value === null) return false;
  const number = Number.parseFloat(value);
  return Number.isFinite(number) && number <= 2;
}

/** A 1×1 image, a hidden one, or one from a known open-tracking host. */
export function isTracker(el: Element, url: string): boolean {
  const style = (el.getAttribute('style') ?? '').toLowerCase().replace(/\s+/g, '');
  if (tinyNumber(el.getAttribute('width')) && tinyNumber(el.getAttribute('height'))) return true;
  if (/(?:^|;)(?:display:none|visibility:hidden)/.test(style)) return true;
  if (/(?:^|;)width:[0-2](?:px)?(?:;|$)/.test(style) && /(?:^|;)height:[0-2](?:px)?(?:;|$)/.test(style)) return true;
  const host = hostOf(url);
  return /\/(?:open|track|pixel|beacon|wf\/open)(?:[./?]|$)/i.test(url) && TRACKER_HOSTS.test(host);
}

interface Pass {
  readonly options: CleanOptions;
  readonly remote: Set<string>;
  blocked: number;
  trackers: number;
}

function imageUrl(pass: Pass, url: string): string | null {
  const trimmed = url.trim();
  if (/^(?:cid:|aird-inline:)/i.test(trimmed)) return pass.options.inline(trimmed);
  if (/^data:image\//i.test(trimmed)) return trimmed;
  if (!isRemote(trimmed)) return null;
  if (pass.remote.size < MAX_REMOTE) pass.remote.add(trimmed);
  if (pass.options.images.kind === 'block') {
    pass.blocked += 1;
    return null;
  }
  const proxied = pass.options.images.map.get(trimmed);
  return proxied ? `${pass.options.origin}${proxied}` : null;
}

/** Rewrite url(…) in CSS: remote ones through the proxy, everything else that loads anything dropped. */
export function cleanCss(css: string, pass: Pass): string {
  return css
    .replace(/@import[^;]*;?/gi, '')
    .replace(/expression\s*\(/gi, 'x(')
    .replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (_whole, _quote: string, raw: string) => {
      const url = imageUrl(pass, raw);
      return url ? `url("${url.replace(/["\\\n]/g, '')}")` : 'none';
    })
    .replace(/position\s*:\s*fixed/gi, 'position:absolute');
}

/** Clean a message's HTML for the reading frame. */
export function cleanHtml(html: string, options: CleanOptions): Cleaned {
  if (!purify) return { html: '', css: '', remote: [], blocked: 0, trackers: 0 };
  const pass: Pass = { options, remote: new Set(), blocked: 0, trackers: 0 };
  const styles: string[] = [];

  purify.addHook('uponSanitizeElement', (node, data) => {
    if (data.tagName === 'style' && node.textContent) {
      styles.push(cleanCss(node.textContent, pass));
      node.textContent = '';
    }
  });
  purify.addHook('afterSanitizeAttributes', (node) => {
    const el = node as Element;
    if (el.hasAttribute('style')) el.setAttribute('style', cleanCss(el.getAttribute('style') ?? '', pass));
    const background = el.getAttribute('background');
    if (background !== null) {
      const url = imageUrl(pass, background);
      if (url) el.setAttribute('background', url);
      else el.removeAttribute('background');
    }
    if (el.tagName === 'A') {
      const href = el.getAttribute('href') ?? '';
      if (href && !href.startsWith('#')) {
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer nofollow');
      }
    }
    if (el.tagName === 'IMG') {
      const src = el.getAttribute('src') ?? '';
      if (isRemote(src) && isTracker(el, src)) {
        pass.trackers += 1;
        el.remove();
        return;
      }
      const url = src ? imageUrl(pass, src) : null;
      if (url) {
        el.setAttribute('src', url);
        el.setAttribute('loading', 'lazy');
      } else {
        el.removeAttribute('src');
        if (isRemote(src)) {
          el.setAttribute('data-aird-held', '');
          if (!el.getAttribute('alt')) el.setAttribute('alt', '');
        }
      }
    }
    if (el.tagName === 'VIDEO' || el.tagName === 'AUDIO' || el.tagName === 'SOURCE') el.remove();
  });
  try {
    const body = purify.sanitize(html, {
      FORBID_TAGS,
      FORBID_ATTR,
      ALLOW_DATA_ATTR: false,
      ALLOWED_URI_REGEXP: URI_OK,
      ADD_ATTR: ['target', 'background', 'bgcolor', 'align', 'valign', 'cellpadding', 'cellspacing', 'border', 'width', 'height', 'color', 'face', 'size'],
      ADD_TAGS: ['style', 'center', 'font'],
      FORCE_BODY: true,
      WHOLE_DOCUMENT: false,
      RETURN_TRUSTED_TYPE: false,
    });
    return { html: String(body), css: styles.join('\n'), remote: [...pass.remote], blocked: pass.blocked, trackers: pass.trackers };
  } finally {
    purify.removeAllHooks();
  }
}

/** Remote image URLs in a message (to sign them before showing). */
export function remoteImages(html: string): string[] {
  return [...cleanHtml(html, { images: { kind: 'block' }, inline: () => null, origin: '' }).remote];
}
