// Untrusted HTML (mail, invites, notes from other people), made safe to show.
//
//   // Mail: a whole document for a sandboxed iframe's srcdoc, never for innerHTML.
//   const clean = createFrameSanitizer({
//     url: (value, use) => (use.kind === 'image' ? proxied(value) : use.kind === 'link' ? value : null),
//   });
//   frame.srcdoc = clean.document(html);
//
//   // Calendar descriptions, booking notes: inline rich text, see RichText in @kit/rich-text.
//   element.replaceChildren(richText(html));
//
// Each sanitizer has its own DOMPurify instance, so one section's hooks never
// touch another's. Runs on the page (DOMPurify needs a DOM), not in workers.
//
// Always, whatever the profile:
// - no scripts, frames, objects, forms and their controls, <meta>, <base>,
//   <link>, <noscript>, audio or video, SVG or MathML; no on* attributes,
//   srcset, ping or download;
// - links only to http(s), mailto: and tel: (and #fragments inside a frame),
//   opening in a new tab without a referrer or a handle on this page;
// - images and fonts load only from what the profile's url() returns, and only
//   from this site, blob: or data: of a raster image (or a font): without url()
//   nothing loads; CSS escapes can't hide a URL, @import and image-set() go.
import DOMPurify from 'dompurify';
import type { Config, DOMPurify as Purifier } from 'dompurify';
import { cleanDeclarations, cleanStyleSheet } from './css';

export interface UrlUse {
  /** link: where <a>/<area> go. image: <img src>, background=, CSS url(). font: url() in @font-face. */
  readonly kind: 'link' | 'image' | 'font';
  /** Lower-case element name; 'style' for a <style> element's text. */
  readonly element: string;
  /** 'href', 'src', 'background' or 'style'; '' for a <style> element's text. */
  readonly attribute: string;
}

export interface FrameProfile {
  /**
   * Decide each URL: return the URL to use, or null to drop it. Links offered
   * are http(s), mailto: and tel:; images and fonts http(s), cid: and
   * data:image/. Without url(), links stay and no image or font loads.
   *
   * What it returns is checked again: a link must be http(s), mailto:, tel: or
   * a path on this site; an image or font a path on this site, blob:, or data:
   * of a raster image (or a font). Anything else is dropped.
   */
  readonly url?: (value: string, use: UrlUse) => string | null;
}

export interface FrameSanitizer {
  /**
   * A whole document (<html> with its <head> styles and <body>) for the srcdoc
   * of an iframe sandboxed without allow-scripts. Never for innerHTML.
   */
  document(dirty: string): string;
}

/** What a browser does to a URL attribute before parsing it: trim C0 controls and spaces, drop tabs and newlines. */
export function canonicalUrl(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) start += 1;
  while (end > start && value.charCodeAt(end - 1) <= 0x20) end -= 1;
  return value.slice(start, end).replace(/[\t\n\r]/g, '');
}

const LINK_IN = /^(?:https?|mailto|tel):/i;
const RESOURCE_IN = /^(?:https?:|cid:|data:image\/)/i;
/** A path on this site: one slash, not // or /\ (both mean another host). */
const SITE_PATH = /^\/(?![/\\])/;
const RASTER_DATA = /^data:image\/(?:png|gif|jpe?g|webp|avif|bmp)[;,]/i;
const FONT_DATA = /^data:font\/[\w.+-]+[;,]/i;
const linkOut = (url: string): boolean => LINK_IN.test(url) || SITE_PATH.test(url);
const resourceOut = (url: string): boolean =>
  SITE_PATH.test(url) || url.startsWith('blob:') || RASTER_DATA.test(url) || FONT_DATA.test(url);
// What DOMPurify itself then lets through in attributes. Our hooks have already
// decided every URL; this adds blob: (attachments) to DOMPurify's own default.
// data: images pass in <img src> by DOMPurify's own rule; elsewhere data: goes.
const ALLOWED_URI = /^(?:(?:https?|mailto|tel|blob):|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i;

const FORBID_TAGS = [
  'script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'portal', 'fencedframe',
  'form', 'input', 'button', 'select', 'textarea', 'option', 'optgroup', 'datalist', 'output', 'keygen',
  'meta', 'base', 'link', 'noscript', 'noembed', 'noframes',
  'audio', 'video', 'source', 'track', 'svg', 'math', 'template', 'slot',
];
const FORBID_ATTR = [
  'srcset', 'sizes', 'ping', 'download', 'action', 'formaction', 'poster', 'lowsrc', 'dynsrc', 'longdesc',
  'cite', 'xlink:href', 'autofocus', 'popover', 'popovertarget', 'popovertargetaction', 'is', 'slot', 'nonce',
];

type UrlRule = (value: string, use: UrlUse) => string | null;

/** A link to keep: an offered link the rule accepts, re-checked. */
function link(rule: UrlRule, raw: string, element: string, fragments: boolean): string | null {
  const value = canonicalUrl(raw);
  if (value.startsWith('#')) return fragments ? value : null;
  if (!LINK_IN.test(value)) return null;
  const out = rule(value, { kind: 'link', element, attribute: 'href' });
  return out !== null && linkOut(canonicalUrl(out)) ? canonicalUrl(out) : null;
}

/** An image or font to load: an offered URL the rule swaps for one of ours. */
function resource(rule: UrlRule, raw: string, use: UrlUse): string | null {
  const value = canonicalUrl(raw);
  if (!RESOURCE_IN.test(value)) return null;
  const out = rule(value, use);
  return out !== null && resourceOut(canonicalUrl(out)) ? canonicalUrl(out) : null;
}

/** New tab, no referrer, no window.opener. */
function openApart(node: Element): void {
  if ((node.localName === 'a' || node.localName === 'area') && node.hasAttribute('href')) {
    if (node.getAttribute('href')?.startsWith('#')) {
      node.removeAttribute('target');
      node.removeAttribute('rel');
      return;
    }
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
}

function newPurifier(): Purifier {
  const purifier = DOMPurify(window);
  if (!purifier.isSupported) throw new Error('lib/sanitize: this browser cannot sanitize HTML');
  return purifier;
}

/** A sanitizer for HTML shown in a sandboxed frame (mail). */
export function createFrameSanitizer(profile: FrameProfile = {}): FrameSanitizer {
  const rule: UrlRule = profile.url ?? ((value, use) => (use.kind === 'link' ? value : null));
  const purifier = newPurifier();
  const config: Config = {
    WHOLE_DOCUMENT: true,
    USE_PROFILES: { html: true },
    FORBID_TAGS,
    FORBID_ATTR,
    ALLOWED_URI_REGEXP: ALLOWED_URI,
    ALLOW_UNKNOWN_PROTOCOLS: false,
  };
  purifier.addHook('uponSanitizeElement', (node, event) => {
    if (event.tagName === 'style' && node.textContent) {
      node.textContent = cleanStyleSheet(node.textContent, (url, kind) =>
        resource(rule, url, { kind, element: 'style', attribute: '' }),
      );
    }
  });
  purifier.addHook('uponSanitizeAttribute', (node, event) => {
    const element = node.localName;
    let value: string | null;
    switch (event.attrName) {
      case 'style':
        value = cleanDeclarations(event.attrValue, (url) => resource(rule, url, { kind: 'image', element, attribute: 'style' }));
        break;
      case 'href':
        value = element === 'a' || element === 'area' ? link(rule, event.attrValue, element, true) : null;
        break;
      case 'src':
        value = element === 'img' ? resource(rule, event.attrValue, { kind: 'image', element, attribute: 'src' }) : null;
        break;
      case 'background':
        value = resource(rule, event.attrValue, { kind: 'image', element, attribute: 'background' });
        break;
      case 'target':
      case 'rel':
        value = null; // set by openApart
        break;
      default:
        return;
    }
    if (value) event.attrValue = value;
    else event.keepAttr = false;
  });
  purifier.addHook('afterSanitizeAttributes', openApart);
  return {
    document(dirty) {
      return purifier.sanitize(dirty, config);
    },
  };
}

const RICH_TAGS = [
  'a', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'ins', 'mark', 'small', 'sub', 'sup', 'code', 'kbd',
  'pre', 'blockquote', 'p', 'br', 'hr', 'div', 'span', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption',
];
const RICH_ATTR = ['href', 'title', 'colspan', 'rowspan', 'dir', 'lang'];

let rich: Purifier | null = null;

function richPurifier(): Purifier {
  if (rich) return rich;
  const purifier = newPurifier();
  purifier.addHook('uponSanitizeAttribute', (node, event) => {
    if (event.attrName !== 'href') return;
    const value = node.localName === 'a' ? link((url) => url, event.attrValue, 'a', false) : null;
    if (value) event.attrValue = value;
    else event.keepAttr = false;
  });
  purifier.addHook('afterSanitizeAttributes', openApart);
  rich = purifier;
  return purifier;
}

/**
 * Inline rich text: basic formatting, lists, tables and links, laid out by the
 * page's own styles. No images, styles, classes or ids, so it can't load
 * anything, cover the page or pass itself off as part of it.
 */
export function richText(dirty: string): DocumentFragment {
  return richPurifier().sanitize(dirty, {
    ALLOWED_TAGS: RICH_TAGS,
    ALLOWED_ATTR: RICH_ATTR,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
    RETURN_DOM_FRAGMENT: true,
  });
}
