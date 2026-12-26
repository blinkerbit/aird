// Puts the lens (lens.ts) on the app's glass while an Optic theme is chosen.
// It marks elements (data-optic, --optic-filter) and never adds to or moves
// anything inside what the screens draw: the filters and the press pattern
// live in nodes of its own. The look around the lens is in src/themes.css.
import { fit, paintStress, picture, reach, slices, stressField } from './lens';
import type { Cut, Radii, Slice } from './lens';

/** Blocks lie on a pane: behind them is the still wall. One that can't be used is flat. */
const BLOCKS = '.btn:not(.btn-ghost, .btn-link, :disabled, [aria-disabled="true"]), .chat-dock-fab, .pl-pill';
/** Where the pointer is the lamp: on blocks, and on the quiet buttons that turn to glass under it. */
const LIT = '.btn:not(.btn-link, :disabled, [aria-disabled="true"]), .chat-dock-fab, .pl-pill';
/** Floats pass over text and pictures: frosted in the middle, clear at the rim. A story or an open picture has a dark ground of its own. */
const FLOATS = '.kit-popover:not(.kit-tooltip), .kit-dialog-box:not(.blinks-viewer-dialog *, .chat-viewer *), .kit-toast';
const TARGETS = `${BLOCKS}, ${FLOATS}`;
/** What is frosted or solid itself (themes.css). A block in it has only a flat tint behind it: nothing to bend. */
const FROSTED = `.kit-popover, .kit-dialog-box, .kit-toast, .sticky, .cal-tg-head, .cal-tg-allday, .lists-keybar, .booking-savebar, .share-save-row, .mail-format-bar, .pl-import-end, .pl-today-tabs, .is-phone .keys-actions, .chat-msg-tools`;

const BLOCK: Cut = { bevel: 22, thick: 26, lift: 14 };
const FLOAT: Cut = { bevel: 16, thick: 24, lift: 18 };
/** A small block is all rim. A small float, such as a toast, keeps its words on the frost. */
const MOST_RIM = { block: 1 / 2, float: 1 / 6 };
/** Colour splitting in a float's rim: how much further green and blue bend than red. */
const SPLIT = 0.09;
/** A float's rim bends a copy that is this many pixels soft. */
const SOFTEN = 0.9;
/** However short a tap is, a press shows for this many milliseconds before it fades. */
const TAP = 80;

/** Each lens is a GPU pass of its own: only what is on screen, and not too many. */
const MOST_BLOCKS = 48;
const MOST_PIXELS = 600_000;
/** Past this size a float's rim is bent once, not once a colour. */
const SPLIT_PIXELS = 260_000;
const SVG = 'http://www.w3.org/2000/svg';

type Kind = 'block' | 'float';
interface Plan {
  readonly key: string;
  readonly kind: Kind;
  readonly w: number;
  readonly h: number;
  readonly radii: Radii;
}
interface Lens {
  readonly key: string;
  readonly kind: Kind;
  readonly node: Element;
  users: number;
}

function bends(): boolean {
  // Only Chromium bends a backdrop through an SVG filter; the others would show nothing at all.
  return /Chrome\/|Chromium\//.test(navigator.userAgent) && !globalThis.matchMedia?.('(prefers-reduced-transparency: reduce), (forced-colors: active)').matches;
}

function canvasOf(data: Uint8ClampedArray, w: number, h: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const context = canvas.getContext('2d');
  if (context) {
    const image = context.createImageData(w, h);
    image.data.set(data);
    context.putImageData(image, 0, 0);
  }
  return canvas;
}

/** Pieces already drawn. Few: one set per corner radius and cut, whatever the sizes. */
const drawn = new Map<string, string>();
function hrefOf(piece: Slice, cut: Cut): string {
  const key = `${piece.part} ${piece.radius} ${piece.arc} ${cut.bevel} ${cut.thick} ${cut.lift}`;
  let href = drawn.get(key);
  if (href === undefined) {
    const { data, w, h } = picture(piece, cut);
    href = canvasOf(data, w, h).toDataURL();
    drawn.set(key, href);
  }
  return href;
}

function node(parent: Element, name: string, attributes: Record<string, string | number> = {}): Element {
  const made = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) made.setAttribute(key, String(value));
  parent.appendChild(made);
  return made;
}

function merge(filter: Element, inputs: readonly string[], result: string): void {
  const merged = node(filter, 'feMerge', { result });
  for (const input of inputs) node(merged, 'feMergeNode', { in: input });
}

const ONLY = ['1 0 0 0 0  0 0 0 0 0  0 0 0 0 0', '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0', '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0'];

function filterFor(defs: Element, id: string, { kind, w, h, radii }: Plan): Element {
  const cut = fit(w, h, kind === 'float' ? FLOAT : BLOCK, MOST_RIM[kind]);
  const filter = node(defs, 'filter', { id, x: 0, y: 0, width: w, height: h, filterUnits: 'userSpaceOnUse', 'color-interpolation-filters': 'sRGB' });
  const through = (from: string, more: number, result: string) =>
    node(filter, 'feDisplacementMap', { in: from, in2: 'map', scale: 2 * reach(cut) * (1 + more), xChannelSelector: 'R', yChannelSelector: 'G', result });

  // The very edge squeezes what is behind it four times and more: letters there would
  // break up into coloured specks, so a float bends a slightly softened copy.
  const behind = kind === 'float' ? 'behind' : 'SourceGraphic';
  if (kind === 'float') node(filter, 'feGaussianBlur', { in: 'SourceGraphic', stdDeviation: SOFTEN, edgeMode: 'duplicate', result: 'behind' });

  // The map: straight through (and, in blue, frosted) everywhere, then the rim's pieces over it.
  node(filter, 'feFlood', { 'flood-color': 'rgb(128 128 255)', result: 'flat' });
  const names = slices(w, h, radii, cut.bevel, kind === 'float').map((slice, i) => {
    node(filter, 'feImage', {
      href: hrefOf(slice, cut),
      x: slice.x,
      y: slice.y,
      width: slice.w,
      height: slice.h,
      preserveAspectRatio: 'none',
      result: `piece${i}`,
    });
    return `piece${i}`;
  });
  merge(filter, ['flat', ...names], 'map');

  if (kind === 'block') {
    through(behind, 0, 'bent');
    node(filter, 'feColorMatrix', { in: 'bent', type: 'saturate', values: 1.35 });
    return filter;
  }

  if (w * h > SPLIT_PIXELS) through(behind, 0, 'rim');
  else {
    ONLY.forEach((keep, c) => {
      through(behind, SPLIT * c, `bent${c}`);
      node(filter, 'feColorMatrix', { in: `bent${c}`, type: 'matrix', values: `${keep}  0 0 0 0 1`, result: `one${c}` });
    });
    node(filter, 'feBlend', { in: 'one0', in2: 'one1', mode: 'screen', result: 'two' });
    node(filter, 'feBlend', { in: 'two', in2: 'one2', mode: 'screen', result: 'all' });
    // The colours were added up opaque; what was see-through behind the glass is so again.
    node(filter, 'feComposite', { in: 'all', in2: 'bent1', operator: 'in', result: 'rim' });
  }
  node(filter, 'feGaussianBlur', { in: 'SourceGraphic', stdDeviation: 14, edgeMode: 'duplicate', result: 'soft' });
  node(filter, 'feColorMatrix', { in: 'soft', type: 'saturate', values: 1.6, result: 'rich' });
  node(filter, 'feFlood', { class: 'optic-coat', result: 'coat' });
  merge(filter, ['rich', 'coat'], 'body');
  node(filter, 'feColorMatrix', { in: 'map', type: 'matrix', values: '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0', result: 'middle' });
  node(filter, 'feComposite', { in: 'body', in2: 'middle', operator: 'in', result: 'frosted' });
  merge(filter, ['rim', 'frosted'], 'glass');
  return filter;
}

function radiiOf(element: Element): Radii {
  const style = getComputedStyle(element);
  const read = (value: string) => Number.parseFloat(value) || 0;
  return [read(style.borderTopLeftRadius), read(style.borderTopRightRadius), read(style.borderBottomRightRadius), read(style.borderBottomLeftRadius)];
}

/** Reduced motion, or Simple mode, which zeroes the --motion-* tokens. Read here
    rather than through kit/motion, which would add its chunk to the first load. */
function still(): boolean {
  const slow = getComputedStyle(document.documentElement).getPropertyValue('--motion-slow');
  return !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches || Number.parseFloat(slow) === 0;
}

/** Is this block's label dark? Drawn on a canvas, which understands every way to write a colour. */
function darkLabel(block: Element, context: CanvasRenderingContext2D): boolean {
  context.fillStyle = getComputedStyle(block).color;
  context.fillRect(0, 0, 1, 1);
  const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data;
  return red * 0.3 + green * 0.6 + blue * 0.1 < 128;
}

/** The part of a block that shows, as a clip: what has scrolled under a bar is cut off there, and so is its pattern. */
function seen(block: Element, box: DOMRect): string {
  let { left, top, right, bottom } = box;
  for (let around: Element | null = block; around; around = around.parentElement) {
    const { overflow, position } = getComputedStyle(around);
    if (/auto|scroll|hidden|clip/.test(overflow)) {
      const edge = around.getBoundingClientRect();
      left = Math.max(left, edge.left);
      top = Math.max(top, edge.top);
      right = Math.min(right, edge.right);
      bottom = Math.min(bottom, edge.bottom);
    }
    // What is fixed to the window (a dialog, a menu) is not cut off by what it lies in.
    if (position === 'fixed') break;
  }
  return `inset(${top - box.top}px ${box.right - right}px ${box.bottom - bottom}px ${left - box.left}px)`;
}

/** Starts the optics; the returned function takes every trace of them away. */
export function startOptic(): () => void {
  if (!bends() || typeof ResizeObserver === 'undefined' || typeof IntersectionObserver === 'undefined') return () => {};

  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'optic-defs');
  const defs = node(svg, 'defs');
  document.body.appendChild(svg);

  const lenses = new Map<string, Lens>();
  const worn = new Map<HTMLElement, Lens>();
  const watched = new Set<HTMLElement>();
  const sizes = new Map<HTMLElement, readonly [number, number]>();
  const onScreen = new Set<HTMLElement>();
  /** Blocks for which there was no lens left. */
  const waiting = new Set<HTMLElement>();
  let serial = 0;
  let blocks = 0;

  const undress = (element: HTMLElement) => {
    const lens = worn.get(element);
    if (!lens) return;
    worn.delete(element);
    if (lens.kind === 'block') blocks--;
    element.removeAttribute('data-optic');
    element.style.removeProperty('--optic-filter');
    if (--lens.users === 0) {
      lens.node.remove();
      lenses.delete(lens.key);
    }
  };

  /** The lens this element should wear now, if any. Only reads. */
  const plan = (element: HTMLElement): Plan | null => {
    const [w, h] = sizes.get(element) ?? [0, 0];
    if (w < 16 || h < 16 || w * h > MOST_PIXELS) return null;
    const kind: Kind = element.matches(FLOATS) ? 'float' : 'block';
    if (kind === 'block' && (!onScreen.has(element) || element.parentElement?.closest(FROSTED))) return null;
    const radii = radiiOf(element);
    if (radii.every((r) => r === 0)) return null;
    return { key: `${kind} ${w} ${h} ${radii.join(' ')}`, kind, w, h, radii };
  };

  const dress = (element: HTMLElement, wanted: Plan | null) => {
    waiting.delete(element);
    const now = worn.get(element);
    if (now?.key === wanted?.key) return;
    undress(element);
    if (!wanted) return;
    if (wanted.kind === 'block' && blocks >= MOST_BLOCKS) {
      waiting.add(element);
      return;
    }
    let lens = lenses.get(wanted.key);
    if (!lens) {
      lens = { key: wanted.key, kind: wanted.kind, node: filterFor(defs, `aird-optic-${++serial}`, wanted), users: 0 };
      lenses.set(wanted.key, lens);
    }
    lens.users++;
    if (lens.kind === 'block') blocks++;
    worn.set(element, lens);
    element.style.setProperty('--optic-filter', `url(#${lens.node.id})`);
    element.setAttribute('data-optic', lens.kind);
  };

  /** Reads all, then writes all, so a screenful of new buttons costs one layout.
      The ones that go make room for the ones that come. */
  const refit = (elements: readonly HTMLElement[]) => {
    const plans = elements.map((element) => ({ element, wanted: plan(element) }));
    for (const { element, wanted } of plans) if (!wanted) dress(element, null);
    for (const { element, wanted } of plans) if (wanted) dress(element, wanted);
    for (const element of waiting) {
      if (blocks >= MOST_BLOCKS) break;
      dress(element, plan(element));
    }
  };

  const size = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const box = entry.borderBoxSize[0];
      // Half pixels are close enough, and let more elements share a lens.
      if (box) sizes.set(entry.target as HTMLElement, [Math.ceil(box.inlineSize * 2) / 2, Math.ceil(box.blockSize * 2) / 2]);
    }
    refit(entries.map((entry) => entry.target as HTMLElement));
  });
  const sight = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) onScreen.add(entry.target as HTMLElement);
        else onScreen.delete(entry.target as HTMLElement);
      }
      refit(entries.map((entry) => entry.target as HTMLElement));
    },
    { rootMargin: '48px' },
  );

  const watch = (element: HTMLElement) => {
    if (watched.has(element)) return;
    watched.add(element);
    size.observe(element, { box: 'border-box' });
    if (!element.matches(FLOATS)) sight.observe(element);
  };
  const forget = (element: HTMLElement) => {
    undress(element);
    waiting.delete(element);
    watched.delete(element);
    sizes.delete(element);
    onScreen.delete(element);
    size.unobserve(element);
    sight.unobserve(element);
  };

  const sweep = () => {
    for (const element of watched) if (!element.isConnected) forget(element);
  };
  /** Watches what is new. What only moved may lie on something else now: it is looked at again. */
  const welcome = (nodes: Iterable<Node>, changed: Set<Node>) => {
    for (const added of nodes) {
      if (!(added instanceof HTMLElement)) continue;
      for (const element of [added, ...added.querySelectorAll<HTMLElement>(TARGETS)]) {
        if (watched.has(element)) changed.add(element);
        else if (element.matches(TARGETS)) watch(element);
      }
    }
  };
  /** Its classes or its use changed: it may have become glass, or stopped being it. Is it now? */
  const reclass = (element: HTMLElement): boolean => {
    const glass = element.matches(TARGETS);
    if (!glass && watched.has(element)) forget(element);
    else if (glass && element.isConnected) watch(element);
    return glass;
  };

  // Only what changed is looked at again: a long list that redraws itself costs nothing here.
  const changes = new MutationObserver((records) => {
    const changed = new Set<Node>();
    for (const record of records) {
      if (record.type === 'attributes') changed.add(record.target);
      else welcome(record.addedNodes, changed);
    }
    if (records.some((record) => record.removedNodes.length > 0)) sweep();
    refit([...changed].filter((target): target is HTMLElement => target instanceof HTMLElement && reclass(target)));
  });
  changes.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'disabled', 'aria-disabled'] });
  welcome([document.body], new Set());

  const listeners = new AbortController();
  let pattern: HTMLCanvasElement | null = null;
  let drawing = 0;
  let held = false;
  let giving: HTMLElement | null = null;
  let lit: HTMLElement | null = null;

  const clear = () => {
    cancelAnimationFrame(drawing);
    pattern?.remove();
    pattern = null;
    giving?.removeAttribute('data-give');
    giving = null;
  };

  // A press: the block gives a little on a damped spring, and shows the stress
  // in it for as long as it is held.
  const press = (block: HTMLElement, x: number, y: number) => {
    clear();
    if (still()) return;
    const box = block.getBoundingClientRect();
    const scale = Math.min(2, Math.max(1, Math.round(globalThis.devicePixelRatio || 1)));
    const w = Math.round(box.width * scale);
    const h = Math.round(box.height * scale);
    if (Math.min(w, h) < 16 || w * h > 100_000) return;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    // Read once and then written pixel by pixel: nothing the graphics card could help with.
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return;
    const radius = radiiOf(block)[0] * scale;
    // The fringes darken the glass under a dark label and lighten it under a light one.
    const bright = darkLabel(block, context);
    context.clearRect(0, 0, 1, 1);
    canvas.className = 'optic-stress';
    canvas.setAttribute('aria-hidden', 'true');
    Object.assign(canvas.style, {
      left: `${box.left}px`,
      top: `${box.top}px`,
      width: `${box.width}px`,
      height: `${box.height}px`,
      clipPath: seen(block, box),
      mixBlendMode: bright ? 'multiply' : 'screen',
    });
    // An open modal dialog is drawn above everything on <body>.
    (block.closest('dialog') ?? document.body).appendChild(canvas);
    pattern = canvas;
    // The give itself is a CSS animation (themes.css). It starts over on a second press:
    // clear() took the mark off, and the layout was read since.
    giving = block;
    block.setAttribute('data-give', '');
    const image = context.createImageData(w, h);
    let field: Float32Array | null = null;
    let load = 0;
    const began = performance.now();
    let last = began;
    held = true;
    const step = (now: number) => {
      const seconds = Math.max(0, now - last) / 1000;
      last = now;
      const down = held || now - began < TAP;
      const at = block.getBoundingClientRect();
      // The pattern is pinned to the window: it goes when the block moves away under it.
      const moved = Math.abs(at.left + at.width / 2 - box.left - box.width / 2) + Math.abs(at.top + at.height / 2 - box.top - box.height / 2) > 2;
      if (moved || (!down && load < 0.02)) {
        clear();
        return;
      }
      if (!down || load < 0.99) {
        field ??= stressField(w, h, radius, x * scale, y * scale, scale);
        load = down ? 1 - (1 - load) * Math.exp(-seconds * 14) : load * Math.exp(-seconds * 6);
        paintStress(field, load, bright, image.data);
        context.putImageData(image, 0, 0);
      }
      drawing = requestAnimationFrame(step);
    };
    // The pattern is worked out a frame later: the button answers first.
    drawing = requestAnimationFrame(() => {
      drawing = requestAnimationFrame(step);
    });
  };

  const under = (event: Event, what: string) => (event.target instanceof Element ? event.target.closest<HTMLElement>(what) : null);
  const unlight = () => {
    lit?.style.removeProperty('--optic-dx');
    lit?.style.removeProperty('--optic-dy');
    lit = null;
  };
  document.addEventListener(
    'pointerdown',
    (event) => {
      const block = event.button === 0 ? under(event, BLOCKS) : null;
      if (!block) return;
      const box = block.getBoundingClientRect();
      press(block, event.clientX - box.left, event.clientY - box.top);
    },
    { signal: listeners.signal, capture: true, passive: true },
  );
  // The lamp follows the pointer: -1 to 1 from the middle of what it is on.
  document.addEventListener(
    'pointermove',
    (event) => {
      const block = event.pointerType === 'touch' ? null : under(event, LIT);
      if (block !== lit) unlight();
      if (!block) return;
      lit = block;
      const box = block.getBoundingClientRect();
      block.style.setProperty('--optic-dx', (((event.clientX - box.left) / box.width) * 2 - 1).toFixed(2));
      block.style.setProperty('--optic-dy', (((event.clientY - box.top) / box.height) * 2 - 1).toFixed(2));
    },
    { signal: listeners.signal, passive: true },
  );
  const letGo = () => {
    held = false;
  };
  for (const end of ['pointerup', 'pointercancel']) globalThis.addEventListener(end, letGo, { signal: listeners.signal, capture: true, passive: true });
  // The window's own blur only: focus moving to the pressed button is not letting go.
  globalThis.addEventListener('blur', letGo, { signal: listeners.signal });

  return () => {
    listeners.abort();
    changes.disconnect();
    size.disconnect();
    sight.disconnect();
    clear();
    unlight();
    for (const element of [...worn.keys()]) undress(element);
    watched.clear();
    svg.remove();
  };
}
