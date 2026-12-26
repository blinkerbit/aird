import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startOptic } from './index';

const CHROME = 'Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36';
const SAFARI = 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Version/18 Safari/605.1.15';

/** Observers that report when the test says so. */
class Watcher {
  static readonly made: Watcher[] = [];
  readonly seen = new Set<Element>();
  constructor(readonly tell: (entries: unknown[]) => void) {
    Watcher.made.push(this);
  }
  observe(element: Element) {
    this.seen.add(element);
  }
  unobserve(element: Element) {
    this.seen.delete(element);
  }
  disconnect() {
    this.seen.clear();
  }
}
class Sizes extends Watcher {}
class Sight extends Watcher {}

/** Lays an element out: tells whoever watches it how big it is, and whether it is on screen. */
function lay(selector: string, w: number, h: number, isIntersecting = true): HTMLElement {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) throw new Error(`no ${selector}`);
  element.getBoundingClientRect = () => new DOMRect(0, 0, w, h);
  for (const one of Watcher.made) {
    if (!one.seen.has(element)) continue;
    one.tell([one instanceof Sizes ? { target: element, borderBoxSize: [{ inlineSize: w, blockSize: h }] } : { target: element, isIntersecting }]);
  }
  return element;
}

const filters = () => document.querySelectorAll('.optic-defs filter');
const lensOf = (element: HTMLElement) => element.style.getPropertyValue('--optic-filter');
const round = 'border-top-left-radius:14px;border-top-right-radius:14px;border-bottom-right-radius:14px;border-bottom-left-radius:14px';
/** Changes to the page are noticed a moment later. */
const noticed = () => new Promise((done) => setTimeout(done, 0));

const paint = vi.fn();
/** The colour of the pressed button's label, as the canvas reads it. */
let label = [20, 20, 40, 255];
let asked = '';
let stop: () => void = () => {};
function start(html: string): void {
  document.body.innerHTML = html;
  stop = startOptic();
}

beforeEach(() => {
  asked = '';
  Watcher.made.length = 0;
  vi.stubGlobal('navigator', { userAgent: CHROME });
  vi.stubGlobal('ResizeObserver', Sizes);
  vi.stubGlobal('IntersectionObserver', Sight);
  // No canvas in the test page: enough of one to press on.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: paint,
    fillRect: vi.fn(),
    clearRect: vi.fn(),
    getImageData: () => ({ data: new Uint8ClampedArray(label) }),
  } as unknown as null);
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: asked !== '' && query.includes(asked) }));
});
afterEach(() => {
  stop();
  stop = () => {};
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('where there is no lens', () => {
  const page = `<button class="btn" style="${round}">Send</button>`;

  it('leaves the page alone in a browser that cannot bend a backdrop', () => {
    vi.stubGlobal('navigator', { userAgent: SAFARI });
    start(page);
    expect(document.body.innerHTML).toBe(page);
  });

  it.each(['prefers-reduced-transparency', 'forced-colors'])('leaves it alone for someone who asked for solid ground (%s)', (wish) => {
    asked = wish;
    start(page);
    expect(document.body.innerHTML).toBe(page);
  });

  it('skips quiet buttons, square ones, and blocks on something frosted', () => {
    start(`<button id="quiet" class="btn btn-ghost" style="${round}">a</button>
      <button id="square" class="btn">b</button>
      <div class="kit-dialog-box"><button id="inside" class="btn" style="${round}">c</button></div>`);
    for (const id of ['#quiet', '#square', '#inside']) expect(lay(id, 110, 40).dataset.optic).toBeUndefined();
    expect(filters()).toHaveLength(0);
  });
});

describe('a lens', () => {
  it('comes when a block is seen, and equal blocks share one', () => {
    start(`<button id="a" class="btn" style="${round}">a</button><button id="b" class="btn btn-primary" style="${round}">b</button>`);
    const a = lay('#a', 110, 40);
    const b = lay('#b', 110, 40);
    expect(a.dataset.optic).toBe('block');
    expect(lensOf(a)).toMatch(/^url\(#aird-optic-\d+\)$/);
    expect(lensOf(b)).toBe(lensOf(a));
    expect(filters()).toHaveLength(1);
  });

  it('goes when the block leaves the screen, and its filter with the last of them', () => {
    start(`<button id="a" class="btn" style="${round}">a</button>`);
    const a = lay('#a', 110, 40);
    expect(filters()).toHaveLength(1);
    lay('#a', 110, 40, false);
    expect(a.dataset.optic).toBeUndefined();
    expect(lensOf(a)).toBe('');
    expect(filters()).toHaveLength(0);
  });

  it('is on a menu as soon as it has a size, with nothing to scroll into view', async () => {
    start('');
    document.body.insertAdjacentHTML('beforeend', `<div class="kit-layer"><div id="menu" class="kit-popover" style="${round}"></div></div>`);
    await noticed();
    expect(lay('#menu', 220, 320, false).dataset.optic).toBe('float');
  });

  it('frosts a float and bends a softened copy in its rim; a block bends the wall as it is', () => {
    start(`<div id="menu" class="kit-popover" style="${round}"></div><button id="a" class="pl-pill" style="${round}">a</button>`);
    const bent = (element: HTMLElement) => document.querySelector(lensOf(element).slice(4, -1))?.querySelector('feDisplacementMap')?.getAttribute('in');
    const menu = lay('#menu', 220, 320);
    expect(document.querySelectorAll('.optic-defs feGaussianBlur')).toHaveLength(2);
    expect(bent(menu)).toBe('behind');
    expect(bent(lay('#a', 110, 40))).toBe('SourceGraphic');
    expect(document.querySelectorAll('.optic-defs feGaussianBlur')).toHaveLength(2);
  });

  it('is cut anew for a new size', () => {
    start(`<div id="box" class="kit-dialog-box" style="${round}"></div>`);
    const before = lensOf(lay('#box', 500, 300));
    expect(lensOf(lay('#box', 500, 340))).not.toBe(before);
    expect(filters()).toHaveLength(1);
    expect(filters()[0]?.getAttribute('height')).toBe('340');
  });

  it('follows a block that turns quiet, and one that is taken away', async () => {
    start(`<button id="a" class="btn" style="${round}">a</button><button id="b" class="btn" style="${round}">b</button>`);
    const a = lay('#a', 110, 40);
    const b = lay('#b', 90, 40);
    expect(filters()).toHaveLength(2);
    a.className = 'btn btn-ghost';
    b.remove();
    await noticed();
    expect(a.dataset.optic).toBeUndefined();
    expect(filters()).toHaveLength(0);
  });

  it('stays through a change that leaves the block a block', async () => {
    start(`<button id="a" class="btn" style="${round}">a</button>`);
    const a = lay('#a', 110, 40);
    const before = lensOf(a);
    a.className = 'btn btn-active';
    await noticed();
    expect(lensOf(a)).toBe(before);
  });

  it('goes to the blocks that come when others leave, however many there are', () => {
    const ids = Array.from({ length: 60 }, (_, i) => `b${i}`);
    start(ids.map((id) => `<button id="${id}" class="btn" style="${round}">a</button>`).join(''));
    for (const id of ids) lay(`#${id}`, 110, 40);
    const worn = () => document.querySelectorAll('[data-optic="block"]').length;
    expect(worn()).toBe(48);
    expect(document.querySelector('#b55')?.hasAttribute('data-optic')).toBe(false);
    for (const id of ids.slice(0, 20)) lay(`#${id}`, 110, 40, false);
    expect(worn()).toBe(40);
    expect(document.querySelector('#b55')?.hasAttribute('data-optic')).toBe(true);
  });

  it('is looked at again when a block is put somewhere else', async () => {
    start(`<button id="a" class="btn" style="${round}">a</button><div class="sticky"></div>`);
    const a = lay('#a', 110, 40);
    document.querySelector('.sticky')?.append(a);
    await noticed();
    expect(a.dataset.optic).toBeUndefined();
    document.body.append(a);
    await noticed();
    expect(a.dataset.optic).toBe('block');
  });

  it('leaves no trace when the theme changes', () => {
    start(`<button id="a" class="btn" style="${round}">a</button><div id="menu" class="kit-popover" style="${round}"></div>`);
    const a = lay('#a', 110, 40);
    const menu = lay('#menu', 220, 320);
    stop();
    for (const element of [a, menu]) {
      expect(element.dataset.optic).toBeUndefined();
      expect(lensOf(element)).toBe('');
    }
    expect(document.querySelector('.optic-defs')).toBeNull();
  });
});

describe('the pointer', () => {
  const press = (element: Element) => element.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 30, clientY: 20 }));
  const move = (element: Element, x: number, y: number) => element.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x, clientY: y, pointerType: 'mouse' }));

  it('presses a block: it gives, and shows the pattern while it is held', async () => {
    start(`<button id="a" class="btn" style="${round}">a</button>`);
    const a = lay('#a', 110, 40);
    press(a);
    expect(a.hasAttribute('data-give')).toBe(true);
    await vi.waitFor(() => expect(paint).toHaveBeenCalled());
    press(a);
    expect(document.querySelectorAll('.optic-stress')).toHaveLength(1);
    globalThis.dispatchEvent(new PointerEvent('pointerup'));
    await vi.waitFor(() => expect(document.querySelector('.optic-stress')).toBeNull(), 3000);
    // Or the give would play again each time the button is hidden and shown.
    expect(a.hasAttribute('data-give')).toBe(false);
  });

  it('shows even the shortest tap', async () => {
    start(`<button id="a" class="btn" style="${round}">a</button>`);
    paint.mockClear();
    press(lay('#a', 110, 40));
    globalThis.dispatchEvent(new PointerEvent('pointerup'));
    await vi.waitFor(() => expect(paint.mock.calls.length).toBeGreaterThan(2));
  });

  it('keeps the pattern when the press moves the focus', async () => {
    start(`<button id="a" class="btn" style="${round}">a</button><input id="b">`);
    const a = lay('#a', 110, 40);
    press(a);
    document.querySelector('#b')?.dispatchEvent(new FocusEvent('blur'));
    await vi.waitFor(() => expect(paint.mock.calls.length).toBeGreaterThan(3));
    expect(document.querySelector('.optic-stress')).not.toBeNull();
    globalThis.dispatchEvent(new FocusEvent('blur'));
    await vi.waitFor(() => expect(document.querySelector('.optic-stress')).toBeNull(), 3000);
  });

  it('darkens the glass under a dark label and lightens it under a light one', () => {
    start(`<button id="a" class="btn" style="${round}">a</button>`);
    const a = lay('#a', 110, 40);
    press(a);
    expect(document.querySelector<HTMLElement>('.optic-stress')?.style.mixBlendMode).toBe('multiply');
    label = [250, 250, 255, 255];
    press(a);
    expect(document.querySelector<HTMLElement>('.optic-stress')?.style.mixBlendMode).toBe('screen');
    label = [20, 20, 40, 255];
  });

  it('drops the pattern when the block moves away under it', async () => {
    start(`<button id="a" class="btn" style="${round}">a</button>`);
    const a = lay('#a', 110, 40);
    press(a);
    a.getBoundingClientRect = () => new DOMRect(0, -60, 110, 40);
    await vi.waitFor(() => expect(document.querySelector('.optic-stress')).toBeNull());
  });

  it('answers the main button only', () => {
    start(`<button id="a" class="btn" style="${round}">a</button>`);
    lay('#a', 110, 40).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 2, clientX: 30, clientY: 20 }));
    expect(document.querySelector('.optic-stress')).toBeNull();
  });

  it('cuts the pattern off where the block has scrolled out of sight', () => {
    start(`<div id="list" style="overflow:auto"><button id="a" class="btn" style="${round}">a</button></div>`);
    const list = document.querySelector<HTMLElement>('#list');
    if (list) list.getBoundingClientRect = () => new DOMRect(0, 25, 80, 300);
    press(lay('#a', 110, 40));
    expect(document.querySelector<HTMLElement>('.optic-stress')?.style.clipPath).toBe('inset(25px 30px 0px 0px)');
  });

  it('shows the pattern above an open dialog, not behind it', () => {
    start(`<dialog open><div class="kit-dialog-box"><button id="a" class="btn" style="${round}">a</button></div></dialog>`);
    press(lay('#a', 110, 40));
    expect(document.querySelector('dialog > .optic-stress')).not.toBeNull();
  });

  it('moves nothing for reduced motion, or on a disabled block', () => {
    start(`<button id="a" class="btn" style="${round}">a</button><button id="off" class="btn" disabled style="${round}">b</button>`);
    press(lay('#off', 110, 40));
    expect(document.querySelector('.optic-stress')).toBeNull();
    asked = 'prefers-reduced-motion';
    press(lay('#a', 110, 40));
    expect(document.querySelector('.optic-stress')).toBeNull();
  });

  it.each(['btn', 'btn btn-ghost', 'pl-pill'])('is the lamp on a block, and on a quiet button (%s)', (name) => {
    start(`<button id="a" class="${name}" style="${round}">a</button><p>text</p>`);
    const a = lay('#a', 100, 40);
    move(a, 75, 10);
    expect(a.style.getPropertyValue('--optic-dx')).toBe('0.50');
    expect(a.style.getPropertyValue('--optic-dy')).toBe('-0.50');
    const text = document.querySelector('p');
    if (text) move(text, 300, 10);
    expect(a.style.getPropertyValue('--optic-dx')).toBe('');
  });
});
