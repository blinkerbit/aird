// The reading frame: a sandboxed iframe holding one message's cleaned HTML.
// The sandbox has no allow-scripts, so nothing in a message can run; it keeps
// allow-same-origin so Aird can size the frame to its content, fold quotes,
// recolour for dark mode, pause animated pictures and see which link was
// clicked. Its own CSP lets images come only from Aird's image proxy, the
// message's own inline images (blob: and data: URLs), and nothing else load
// at all.
import { useEffect, useRef } from 'preact/hooks';
import { cssToken } from '@kit/tokens';
import { motionMs, reducedMotion } from '@kit/motion';
import { isMarked, markRefs, type RefMarks } from './refs';

export interface FrameLook {
  /** Recolour for a dark theme. */
  readonly dark: boolean;
  /** Text size, percent (100 = as sent). */
  readonly textSize: number;
  /** Shrink wide messages to the frame's width. */
  readonly fit: boolean;
  /** Use Aird's font instead of the message's. */
  readonly myFont: boolean;
  /** Use the theme's colours instead of the message's. */
  readonly myColours?: boolean;
  /** Plain text in a fixed-width font. */
  readonly mono: boolean;
  /** Reader view: the message's layout and styles go, its words and pictures stay. */
  readonly readerView?: boolean;
  /** Show animated pictures still (a press plays one). */
  readonly still?: boolean;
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
  /** Spoken label of a paused picture ("Animated picture, paused. Press to play."). */
  readonly stillLabel?: string;
  /** A link was clicked (`keyboard`: with Enter): return true when handled (the default opens it in a new tab). */
  readonly onLink?: (url: string, text: string, anchor: HTMLAnchorElement, keyboard: boolean) => boolean;
  /** Mark reference links and mentions (reader/refs) for this reader. */
  readonly refs?: RefMarks | null;
  /** The pointer is over a reference link (null: over none), for its peek. */
  readonly onRefHover?: (anchor: HTMLAnchorElement | null) => void;
  /** The pointer is over a link (null: left it), for the status line. */
  readonly onHover?: (url: string | null, text: string) => void;
  /** The frame document is ready (for read aloud and print). */
  readonly onDocument?: (doc: Document | null) => void;
}

/** The CSP inside the frame: nothing runs, nothing loads but proxied images and the message's own. */
export function frameCsp(origin: string): string {
  return [
    "default-src 'none'",
    "script-src 'none'",
    "style-src 'unsafe-inline'",
    `img-src ${origin}/api/mail/img/ blob: data:`,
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
  return look.myFont || look.readerView ? SYSTEM_FONT : null;
}

/** Whether the app around the message uses a dark theme. */
export function pageIsDark(): boolean {
  return typeof document !== 'undefined' && getComputedStyle(document.documentElement).colorScheme.includes('dark');
}

/** What a message lies on: the theme's own colour, or nothing where the glass card behind it should show (--mail-paper). */
function paper(): string {
  return cssToken('--mail-paper') || cssToken('--color-base-100') || 'Canvas';
}

/** The theme's own colours on everything: "use my colours". */
function myColoursCss(text: string, link: string, base: string): string {
  return `
html { background: ${base} !important; }
body, body *:not(img):not(canvas) { color: ${text} !important; background-color: transparent !important; background-image: none !important; border-color: color-mix(in oklab, ${text} 25%, transparent) !important; }
body a, body a * { color: ${link} !important; }`;
}

/** Reader view: one readable column, the sender's layout gone. */
const READER_VIEW_CSS = `
body { max-width: 40em; line-height: 1.65; font-size: 1.05em; }
table, thead, tbody, tfoot, tr, td, th, center { display: block !important; width: auto !important; min-width: 0 !important; height: auto !important; padding: 0 !important; border: 0 !important; }
td, th { margin: 0 0 0.25em !important; }
img { height: auto !important; }
h1, h2, h3 { line-height: 1.3; }
p, li { margin: 0 0 0.75em; }
`;

function baseCss(look: FrameLook): string {
  // A light message in a dark app keeps the light page's own colours: the
  // theme's light text would be unreadable on it. "My colours" uses the
  // theme's text on the theme's background, so it always reads.
  const themed = look.dark || look.myColours === true || !pageIsDark();
  const text = (themed && cssToken('--color-base-content')) || 'CanvasText';
  const link = (themed && cssToken('--color-primary')) || 'LinkText';
  const base = paper();
  const mark = cssToken('--color-warning') || 'Mark';
  const font = forcedFont(look);
  return `
html { color-scheme: light; ${look.textSize !== 100 ? `font-size: ${look.textSize}%;` : ''} }
body { margin: 0; padding: 4px 2px 12px; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; font-size: 15px; line-height: 1.5; color: ${text}; overflow-wrap: anywhere; word-break: normal; }
${font ? `body, body * { font-family: ${font} !important; }` : ''}
a { color: ${link}; }
img { max-width: 100%; height: auto; }
img[data-aird-held] { display: inline-block; min-width: 24px; min-height: 24px; max-width: 100%; border: 1px dashed currentColor; opacity: 0.35; border-radius: 4px; }
canvas[data-aird-still] { max-width: 100%; height: auto; cursor: pointer; outline-offset: 2px; }
canvas[data-aird-still]:hover { outline: 2px dashed ${link}; }
canvas[data-aird-still]:focus-visible { outline: 2px solid ${link}; }
table { max-width: 100%; }
pre, code { white-space: pre-wrap; }
.aird-plain { white-space: normal; font-family: ${look.mono ? MONO_FONT : 'inherit'}; }
blockquote[type=cite], .aird-quote blockquote { margin: 0.5em 0; padding-left: 0.75em; border-left: 2px solid ${link}; opacity: 0.85; }
details.aird-quote { margin-top: 0.5em; }
details.aird-quote > summary { display: inline-flex; align-items: center; padding: 0 0.6em; border-radius: 0.5em; cursor: pointer; list-style: none; font-size: 0.85em; line-height: 1.6; letter-spacing: 0.1em; background: color-mix(in oklab, ${text} 10%, transparent); }
details.aird-quote > summary::-webkit-details-marker { display: none; }
details.aird-quote > summary:hover { background: color-mix(in oklab, ${text} 18%, transparent); }
details.aird-quote > summary:focus-visible { outline: 2px solid ${link}; outline-offset: 2px; }
a.aird-ref, a.aird-mention { display: inline-block; padding: 0 0.5em; border-radius: 999px; border: 1px solid color-mix(in oklab, ${link} 30%, transparent) !important; background: color-mix(in oklab, ${link} 12%, transparent) !important; color: ${link} !important; text-decoration: none !important; font-weight: 500; line-height: 1.45; cursor: pointer; transition: background-color 120ms ease, border-color 120ms ease; }
a.aird-ref:hover, a.aird-mention:hover { background: color-mix(in oklab, ${link} 24%, transparent) !important; border-color: color-mix(in oklab, ${link} 55%, transparent) !important; }
a.aird-ref:active, a.aird-mention:active { background: color-mix(in oklab, ${link} 34%, transparent) !important; }
a.aird-ref:focus-visible, a.aird-mention:focus-visible { outline: 2px solid ${link}; outline-offset: 1px; }
a.aird-ref-link { border-style: dashed !important; }
a.aird-mention-me { background: color-mix(in oklab, ${mark} 32%, transparent) !important; border-color: color-mix(in oklab, ${mark} 70%, transparent) !important; color: ${text} !important; font-weight: 600; }
a.aird-mention-me:hover { background: color-mix(in oklab, ${mark} 46%, transparent) !important; }
::highlight(aird-speaking) { background: color-mix(in oklab, ${link} 30%, transparent); }
@media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
${look.myColours ? myColoursCss(text, link, base) : ''}
${look.readerView ? READER_VIEW_CSS : ''}
`;
}

// ── Quoted history ───────────────────────────────────────────────────────

/** Where mail programs put the quoted history. */
const QUOTE_SELECTORS = [
  '.gmail_quote',
  '.yahoo_quoted',
  '#divRplyFwdMsg',
  'div.moz-cite-prefix',
  '#appendonsend',
  'blockquote[type=cite]',
  '.protonmail_quote',
  'div.zmail_extra',
  '#mail-editor-reference-message-container',
  'div[name="messageReplySection"]',
  '.OutlookMessageHeader',
].join(', ');

const FROM_LABEL = /^\s*(?:From|Von|De|Da|Van|Från|Fra|Od|От|Lähettäjä|Feladó|Kimden)\s*:/i;
// No \b: a <br> leaves no space in textContent ("From: AnaSent: Monday").
const DATE_LABEL = /(?:Sent|Date|Gesendet|Datum|Envoyé|Inviato|Enviado|Verzonden|Skickat|Sendt|Data|Отправлено|Lähetetty|Elküldve|Gönderildi)\s*:/i;
// Forwarded messages stay open: what was forwarded is the point of them.
const ORIGINAL_MARKER = /---\s{0,3}(?:Original Message|Ursprüngliche Nachricht|Message d'origine|Messaggio originale|Mensaje original|Mensagem original|Oorspronkelijk bericht|Ursprungligt meddelande)\s{0,3}---/i;

/** Outlook desktop's reply header: a block with a top border that starts "From:" and has "Sent:". */
function outlookHeader(doc: Document): Element | null {
  for (const el of doc.querySelectorAll('div[style*="border-top"], div[style*="border:none"], div[style*="border: none"]')) {
    const style = (el.getAttribute('style') ?? '').toLowerCase();
    if (!style.includes('border-top')) continue;
    const text = el.textContent ?? '';
    if (FROM_LABEL.test(text) && DATE_LABEL.test(text)) return el;
  }
  return null;
}

/** "-----Original Message-----" written as text (Outlook, Lotus, plain-text replies). */
function originalMarker(doc: Document): Node | null {
  if (!doc.body) return null;
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!ORIGINAL_MARKER.test(node.textContent ?? '')) continue;
    // In a block of its own, fold from that block; in running text (plain mail), from the line.
    const parent = node.parentElement;
    const own = parent && parent !== doc.body && !parent.classList.contains('aird-plain') && (parent.textContent ?? '').trim() === (node.textContent ?? '').trim();
    return own ? parent : node;
  }
  return null;
}

const blank = (node: Node | null): boolean => !!node && ((node.nodeType === 3 && !(node.textContent ?? '').trim()) || (node.nodeType === 1 && (node as Element).tagName === 'BR'));

/** A wrapper that holds nothing but this node stands for it (Outlook nests its header in empty divs). */
function outermost(node: Node, body: HTMLElement): Node {
  let at = node;
  for (;;) {
    const parent = at.parentNode;
    if (!parent || parent === body || (parent as Element).classList?.contains('aird-plain')) return at;
    const siblings = [...parent.childNodes].filter((child) => child !== at && !blank(child));
    if (siblings.length) return at;
    at = parent;
  }
}

const WROTE = /\b(?:wrote|schrieb|a écrit|escribió|ha scritto|escreveu|schreef|skrev|napisał|написал|kirjoitti|írta|yazdı)\b|@/i;

/** The line just before the quote when it introduces it ("On Monday, Ana <ana@…> wrote:"). */
function attribution(first: Node): Node | null {
  let at = first.previousSibling;
  while (at && blank(at)) at = at.previousSibling;
  if (!at) return null;
  const text = (at.textContent ?? '').trim();
  const intro = text.endsWith(':') && text.length < 300 && WROTE.test(text);
  return intro && !(at.nodeType === 1 && (at as Element).querySelector('img, table')) ? at : null;
}

/** The earliest quote start in document order, ignoring ones inside another. */
function quoteStart(doc: Document): Node | null {
  const found: Node[] = [...doc.querySelectorAll(QUOTE_SELECTORS)];
  const outlook = outlookHeader(doc);
  if (outlook) found.push(outlook);
  const marker = originalMarker(doc);
  if (marker) found.push(marker);
  const tops = found.filter((node) => !found.some((other) => other !== node && other.contains(node)));
  tops.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  return tops[0] ?? null;
}

/** Whether the body has words or a picture before this node: the reply's own part. */
function contentBefore(doc: Document, node: Node): boolean {
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  // In document order everything met before the node precedes it or holds it.
  for (let at = walker.nextNode(); at && at !== node; at = walker.nextNode()) {
    if (at.contains(node)) continue;
    if (at.nodeType === 3 ? !!(at.textContent ?? '').trim() : (at as Element).tagName === 'IMG') return true;
  }
  return false;
}

/** Wrap the quoted history at the end of a reply in a <details> (works without scripts). */
export function foldQuotes(doc: Document, label: string): void {
  const start = quoteStart(doc);
  if (!start || !doc.body) return;
  const anchor = outermost(start, doc.body);
  const intro = attribution(anchor);
  const first = intro ?? anchor;
  if (!first.parentNode) return;
  // The marker and everything after it.
  const nodes: Node[] = [];
  for (let at: Node | null = first; at; at = at.nextSibling) nodes.push(at);
  const text = nodes.map((node) => node.textContent ?? '').join('').trim();
  // Nothing of the reply's own above it (a bare forward): folding would hide the whole message.
  if (text.length < 20 || !contentBefore(doc, first)) return;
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

// ── Reader view ──────────────────────────────────────────────────────────

const PRESENTATION = ['style', 'bgcolor', 'background', 'width', 'height', 'align', 'valign', 'color', 'face', 'size', 'border', 'cellpadding', 'cellspacing'];

/** Drop the sender's layout: inline styles and presentational attributes (pictures keep their size). */
function plainLayout(doc: Document): void {
  for (const el of doc.body.querySelectorAll('*')) {
    for (const name of PRESENTATION) {
      if (el.tagName === 'IMG' && (name === 'width' || name === 'height')) continue;
      el.removeAttribute(name);
    }
  }
}

export function buildDocument(props: Pick<FrameProps, 'html' | 'css' | 'look' | 'quoteLabel' | 'refs'>, origin: string): string {
  // Parsed into an inert document (nothing loads or runs) to fold the quoted history.
  const doc = new DOMParser().parseFromString(`<!doctype html><html><body>${props.html}</body></html>`, 'text/html');
  if (props.refs) markRefs(doc, props.refs);
  foldQuotes(doc, props.quoteLabel);
  if (props.look.readerView) plainLayout(doc);
  const csp = frameCsp(origin).replace(/"/g, '');
  const css = props.look.readerView ? '' : props.css.replace(/<\/style/gi, '<\\/style');
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light"><style>${baseCss(props.look)}</style><style>${css}</style></head><body>${doc.body.innerHTML}</body></html>`;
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
  const base = paper();
  const text = cssToken('--color-base-content') || 'CanvasText';
  doc.documentElement.style.setProperty('color-scheme', 'dark');
  doc.documentElement.style.setProperty('background', base, 'important');
  doc.body.style.setProperty('color', text);
  const all = doc.body.querySelectorAll<HTMLElement>('*');
  const limit = Math.min(all.length, 6000);
  for (let index = 0; index < limit; index += 1) {
    const el = all[index];
    // Reference pills keep the theme's colours (their own CSS reads in both).
    if (!el || el.tagName === 'IMG' || el.tagName === 'CANVAS' || el.classList.contains('aird-ref') || el.classList.contains('aird-mention')) continue;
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

// ── Still pictures ───────────────────────────────────────────────────────

/** Pictures smaller than this are icons and spacers: left alone. */
const STILL_MIN = 40;
const STILL_MAX = 200;

/** Swap a loaded picture for a still copy of its first frame; a press (or Enter) plays it. */
function stillOf(img: HTMLImageElement, label: string): void {
  const doc = img.ownerDocument;
  const width = img.clientWidth || img.naturalWidth;
  const height = img.clientHeight || img.naturalHeight;
  if (width < STILL_MIN || height < STILL_MIN || img.dataset.airdPlaying !== undefined) return;
  const canvas = doc.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  try {
    canvas.getContext('2d')?.drawImage(img, 0, 0);
  } catch {
    return;
  }
  canvas.style.width = `${width}px`;
  canvas.dataset.airdStill = '';
  canvas.setAttribute('role', 'button');
  canvas.setAttribute('tabindex', '0');
  canvas.setAttribute('aria-label', img.alt ? `${img.alt}. ${label}` : label);
  canvas.setAttribute('title', label);
  img.style.display = 'none';
  img.before(canvas);
}

/** Put a paused picture back, moving. */
function play(canvas: HTMLCanvasElement): void {
  const img = canvas.nextElementSibling as HTMLImageElement | null;
  if (img?.tagName === 'IMG') {
    img.dataset.airdPlaying = '';
    img.style.display = '';
  }
  canvas.remove();
}

function pauseAll(doc: Document, label: string): void {
  const images = [...doc.querySelectorAll('img')].slice(0, STILL_MAX);
  for (const img of images) {
    if (img.complete && img.naturalWidth) stillOf(img, label);
    else img.addEventListener('load', () => stillOf(img, label), { once: true });
  }
}

function anchorOf(target: EventTarget | null): HTMLAnchorElement | null {
  const node = target as Node | null;
  const el = node && node.nodeType === 1 ? (node as Element) : (node?.parentElement ?? null);
  return el?.closest('a[href]') ?? null;
}

/** The reading mask follows the pointer over messages too: tell it where the pointer is, in page terms. */
export const POINTER_EVENT = 'aird-mail-pointer';

function forwardPointer(frame: HTMLIFrameElement, event: PointerEvent): void {
  const box = frame.getBoundingClientRect();
  const zoom = Number.parseFloat(frame.contentDocument?.documentElement.style.zoom || '1') || 1;
  globalThis.dispatchEvent(new CustomEvent(POINTER_EVENT, { detail: { y: box.top + event.clientY * zoom } }));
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
      const { look, stillLabel } = latest.current;
      if (look.dark) recolour(doc, win);
      if (look.still || reducedMotion()) pauseAll(doc, stillLabel ?? '');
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
        const target = event.target as Element | null;
        if (target?.tagName === 'CANVAS' && target.hasAttribute('data-aird-still')) {
          event.preventDefault();
          play(target as HTMLCanvasElement);
          return;
        }
        const anchor = anchorOf(event.target);
        if (!anchor) return;
        const href = anchor.getAttribute('href') ?? '';
        if (href.startsWith('#')) return;
        // A click from the keyboard (Enter on a focused link) has no click count.
        if (latest.current.onLink?.(anchor.href, anchor.textContent ?? '', anchor, event.detail === 0)) event.preventDefault();
      });
      doc.addEventListener('mouseover', (event) => {
        const anchor = anchorOf(event.target);
        latest.current.onHover?.(anchor?.href ?? null, anchor?.textContent ?? '');
        latest.current.onRefHover?.(isMarked(anchor) ? anchor : null);
      });
      doc.addEventListener('mouseleave', () => {
        latest.current.onHover?.(null, '');
        latest.current.onRefHover?.(null);
      });
      doc.addEventListener('pointermove', (event) => forwardPointer(el, event));
      // Keys pressed in the message still reach Aird's shortcuts (j, k, e, r…).
      doc.addEventListener('keydown', (event) => {
        const target = event.target as Element | null;
        if (target?.tagName === 'CANVAS' && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          play(target as HTMLCanvasElement);
          return;
        }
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
