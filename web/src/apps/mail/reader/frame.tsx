// The reading frame: a sandboxed iframe holding one message's cleaned HTML.
// The sandbox has no allow-scripts, so nothing in a message can run; it keeps
// allow-same-origin so Aird can size the frame to its content, fold quotes,
// recolour for dark mode and see which link was clicked. Its own CSP lets
// images come only from Aird's image proxy or data: URLs, and nothing else
// load at all.
import { useEffect, useRef } from 'preact/hooks';
import { cssToken } from '@kit/tokens';
import { motionMs } from '@kit/motion';

export interface FrameLook {
  /** Recolour for a dark theme. */
  readonly dark: boolean;
  /** Text size, percent (100 = as sent). */
  readonly textSize: number;
  /** Shrink wide messages to the frame's width. */
  readonly fit: boolean;
  /** Use Aird's font instead of the message's. */
  readonly myFont: boolean;
  /** Plain text in a fixed-width font. */
  readonly mono: boolean;
}

export interface FrameProps {
  /** Cleaned body HTML (reader/sanitize). */
  readonly html: string;
  readonly css: string;
  /** Spoken name of the frame ("Message from Ana"). */
  readonly title: string;
  readonly look: FrameLook;
  /** Label of the folded-quote toggle. */
  readonly quoteLabel: string;
  /** A link was clicked: return true when handled (the default opens it in a new tab). */
  readonly onLink?: (url: string, text: string) => boolean;
  /** The pointer is over a link (null: left it), for the status line. */
  readonly onHover?: (url: string | null) => void;
  /** The frame document is ready (for read aloud and print). */
  readonly onDocument?: (doc: Document | null) => void;
}

/** The CSP inside the frame: nothing runs, nothing loads but proxied and data: images. */
export function frameCsp(origin: string): string {
  return [
    "default-src 'none'",
    "script-src 'none'",
    "style-src 'unsafe-inline'",
    `img-src ${origin}/api/mail/img/ data:`,
    'font-src data:',
    "media-src 'none'",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
    "object-src 'none'",
  ].join('; ');
}

const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
const SYSTEM_FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

/** The font the reader forces on the message, if any: fixed width, or the app's own. */
function forcedFont(look: FrameLook): string | null {
  if (look.mono) return MONO_FONT;
  return look.myFont ? SYSTEM_FONT : null;
}

/** Whether the app around the message uses a dark theme. */
function pageIsDark(): boolean {
  return typeof document !== 'undefined' && getComputedStyle(document.documentElement).colorScheme.includes('dark');
}

function baseCss(look: FrameLook): string {
  // A light message in a dark app keeps the light page's own colours: the
  // theme's light text would be unreadable on it.
  const themed = look.dark || !pageIsDark();
  const text = (themed && cssToken('--color-base-content')) || 'CanvasText';
  const link = (themed && cssToken('--color-primary')) || 'LinkText';
  const font = forcedFont(look);
  return `
html { color-scheme: light; ${look.textSize !== 100 ? `font-size: ${look.textSize}%;` : ''} }
body { margin: 0; padding: 4px 2px 12px; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; font-size: 15px; line-height: 1.5; color: ${text}; overflow-wrap: anywhere; word-break: normal; }
${font ? `body, body * { font-family: ${font} !important; }` : ''}
a { color: ${link}; }
img { max-width: 100%; height: auto; }
img[data-aird-held] { display: inline-block; min-width: 24px; min-height: 24px; max-width: 100%; border: 1px dashed currentColor; opacity: 0.35; border-radius: 4px; }
table { max-width: 100%; }
pre, code { white-space: pre-wrap; }
.aird-plain { white-space: normal; font-family: ${look.mono ? 'ui-monospace, Menlo, Consolas, monospace' : 'inherit'}; }
blockquote[type=cite], .aird-quote blockquote { margin: 0.5em 0; padding-left: 0.75em; border-left: 2px solid ${link}; opacity: 0.85; }
details.aird-quote { margin-top: 0.5em; }
details.aird-quote > summary { display: inline-flex; align-items: center; padding: 0 0.6em; border-radius: 0.5em; cursor: pointer; list-style: none; font-size: 0.85em; line-height: 1.6; letter-spacing: 0.1em; background: color-mix(in oklab, ${text} 10%, transparent); }
details.aird-quote > summary::-webkit-details-marker { display: none; }
details.aird-quote > summary:hover { background: color-mix(in oklab, ${text} 18%, transparent); }
details.aird-quote > summary:focus-visible { outline: 2px solid ${link}; outline-offset: 2px; }
::highlight(aird-speaking) { background: color-mix(in oklab, ${link} 30%, transparent); }
@media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
`;
}

/** Wrap the quoted history at the end of a reply in a <details> (works without scripts). */
export function foldQuotes(doc: Document, label: string): void {
  const candidates = [
    ...doc.querySelectorAll('.gmail_quote, .yahoo_quoted, #divRplyFwdMsg, div.moz-cite-prefix, #appendonsend, blockquote[type=cite]'),
  ];
  const first = candidates.find((el) => !candidates.some((other) => other !== el && other.contains(el)));
  if (!first?.parentNode) return;
  // Outlook puts the history after a marker: take the marker and everything after it.
  const nodes: Node[] = [];
  let at: Node | null = first;
  while (at) {
    nodes.push(at);
    at = at.nextSibling;
  }
  const text = nodes.map((node) => node.textContent ?? '').join('').trim();
  if (text.length < 20) return;
  const details = doc.createElement('details');
  details.className = 'aird-quote';
  const summary = doc.createElement('summary');
  summary.textContent = '•••';
  summary.setAttribute('aria-label', label);
  summary.setAttribute('title', label);
  details.append(summary);
  first.parentNode.insertBefore(details, first);
  for (const node of nodes) details.append(node);
}

export function buildDocument(props: Pick<FrameProps, 'html' | 'css' | 'look' | 'quoteLabel'>, origin: string): string {
  // Parsed into an inert document (nothing loads or runs) to fold the quoted history.
  const doc = new DOMParser().parseFromString(`<!doctype html><html><body>${props.html}</body></html>`, 'text/html');
  foldQuotes(doc, props.quoteLabel);
  const csp = frameCsp(origin).replace(/"/g, '');
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light"><style>${baseCss(props.look)}</style><style>${props.css.replace(/<\/style/gi, '<\\/style')}</style></head><body>${doc.body.innerHTML}</body></html>`;
}

// ── Dark mode: recolour, don't invert ────────────────────────────────────

function parseRgb(value: string): [number, number, number, number] | null {
  const match = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/.exec(value);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? 1 : Number(match[4])];
}

function toHsl(r: number, g: number, b: number): [number, number, number] {
  const [rn, gn, bn] = [r / 255, g / 255, b / 255];
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h * 60, s, l];
}

const hsl = (h: number, s: number, l: number, a: number) => `hsl(${h.toFixed(0)} ${(s * 100).toFixed(0)}% ${(l * 100).toFixed(0)}% / ${a})`;

/** Recolour light backgrounds dark and dark text light, keeping hues. */
export function recolour(doc: Document, win: Window): void {
  const base = cssToken('--color-base-100') || 'Canvas';
  const text = cssToken('--color-base-content') || 'CanvasText';
  doc.documentElement.style.setProperty('color-scheme', 'dark');
  doc.documentElement.style.setProperty('background', base, 'important');
  doc.body.style.setProperty('color', text);
  const all = doc.body.querySelectorAll<HTMLElement>('*');
  const limit = Math.min(all.length, 6000);
  for (let index = 0; index < limit; index += 1) {
    const el = all[index];
    if (!el || el.tagName === 'IMG') continue;
    const style = win.getComputedStyle(el);
    darkBackground(el, style.backgroundColor);
    el.removeAttribute('bgcolor');
    lightText(el, style.color);
    dimBorder(el, style);
  }
}

/** Light backgrounds go dark. */
function darkBackground(el: HTMLElement, value: string): void {
  const bg = parseRgb(value);
  if (!bg || bg[3] <= 0.05) return;
  const [h, s, l] = toHsl(bg[0], bg[1], bg[2]);
  if (l > 0.45) el.style.setProperty('background-color', hsl(h, s * 0.6, 0.1 + (1 - l) * 0.35, bg[3]), 'important');
}

/** Dark text goes light. */
function lightText(el: HTMLElement, value: string): void {
  const fg = parseRgb(value);
  if (!fg) return;
  const [h, s, l] = toHsl(fg[0], fg[1], fg[2]);
  if (l < 0.6) el.style.setProperty('color', hsl(h, Math.min(s, 0.8), 0.92 - l * 0.35, fg[3]), 'important');
}

/** Light borders go dim. */
function dimBorder(el: HTMLElement, style: CSSStyleDeclaration): void {
  const border = parseRgb(style.borderTopColor);
  if (!border || style.borderTopStyle === 'none') return;
  const [h, s, l] = toHsl(border[0], border[1], border[2]);
  if (l > 0.6) el.style.setProperty('border-color', hsl(h, s * 0.5, 0.3, border[3]), 'important');
}

function anchorOf(target: EventTarget | null): HTMLAnchorElement | null {
  const node = target as Node | null;
  const el = node && node.nodeType === 1 ? (node as Element) : (node?.parentElement ?? null);
  return el?.closest('a[href]') ?? null;
}

export function MessageFrame(props: Readonly<FrameProps>) {
  const frame = useRef<HTMLIFrameElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const origin = location.origin;
  const srcdoc = buildDocument(props, origin);

  useEffect(() => {
    const el = frame.current;
    if (!el) return undefined;
    let observer: ResizeObserver | null = null;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const size = () => {
      const doc = el.contentDocument;
      if (!doc?.documentElement) return;
      const { look } = latest.current;
      if (look.fit) {
        doc.documentElement.style.zoom = '';
        const wide = doc.documentElement.scrollWidth;
        const room = el.clientWidth;
        if (wide > room + 4 && room > 0) doc.documentElement.style.zoom = String(Math.max(0.45, room / wide));
      }
      // The html element's own box: the content's height (margins and zoom
      // included), not the frame's viewport, so the frame can also shrink.
      el.style.height = `${Math.ceil(doc.documentElement.getBoundingClientRect().height)}px`;
    };
    const onLoad = () => {
      const doc = el.contentDocument;
      const win = el.contentWindow;
      if (!doc || !win) return;
      if (latest.current.look.dark) recolour(doc, win);
      el.style.visibility = 'visible';
      size();
      // Watch the content, never the frame itself: sizing the frame would call this again.
      observer = new ResizeObserver(() => size());
      observer.observe(doc.documentElement);
      if (doc.body) observer.observe(doc.body);
      doc.addEventListener('toggle', size, true);
      doc.querySelectorAll('img').forEach((img) => img.addEventListener('load', size, { once: true }));
      for (const delay of [motionMs('medium'), 600, 1500]) timers.push(setTimeout(size, delay));
      doc.addEventListener('click', (event) => {
        const anchor = anchorOf(event.target);
        if (!anchor) return;
        const href = anchor.getAttribute('href') ?? '';
        if (href.startsWith('#')) return;
        if (latest.current.onLink?.(anchor.href, anchor.textContent ?? '')) event.preventDefault();
      });
      doc.addEventListener('mouseover', (event) => latest.current.onHover?.(anchorOf(event.target)?.href ?? null));
      doc.addEventListener('mouseleave', () => latest.current.onHover?.(null));
      // Keys pressed in the message still reach Aird's shortcuts (j, k, e, r…).
      doc.addEventListener('keydown', (event) => {
        const copy = new KeyboardEvent('keydown', { key: event.key, code: event.code, shiftKey: event.shiftKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, bubbles: true, cancelable: true });
        if (!el.dispatchEvent(copy)) event.preventDefault();
      });
      latest.current.onDocument?.(doc);
    };
    el.style.visibility = 'hidden';
    el.addEventListener('load', onLoad);
    return () => {
      el.removeEventListener('load', onLoad);
      observer?.disconnect();
      timers.forEach(clearTimeout);
      latest.current.onDocument?.(null);
    };
  }, [srcdoc]);

  return (
    <iframe
      ref={frame}
      class="mail-frame"
      title={props.title}
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      referrerpolicy="no-referrer"
      srcdoc={srcdoc}
      tabIndex={0}
    />
  );
}
