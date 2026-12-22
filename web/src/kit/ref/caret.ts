// Where a character of a <textarea> is on screen, so suggestions drop in
// under the caret. Measured with a hidden copy of the box (same font, padding
// and wrapping); the kit's Popover then places the list against that point.
import type { VirtualElement } from '@floating-ui/dom';

const COPIED = [
  'boxSizing',
  'width',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'fontStyle',
  'fontVariant',
  'fontWeight',
  'fontStretch',
  'fontSize',
  'fontSizeAdjust',
  'lineHeight',
  'fontFamily',
  'textAlign',
  'textTransform',
  'textIndent',
  'letterSpacing',
  'wordSpacing',
  'tabSize',
  'direction',
] as const;

export interface CaretPoint {
  /** Viewport coordinates of the caret's left edge. */
  readonly x: number;
  readonly top: number;
  readonly bottom: number;
}

/** The caret's place at `index` in the box, in viewport coordinates. */
export function caretPoint(box: HTMLTextAreaElement | HTMLInputElement, index: number): CaretPoint {
  const rect = box.getBoundingClientRect();
  const style = getComputedStyle(box);
  const mirror = document.createElement('div');
  const copy = mirror.style;
  for (const name of COPIED) copy[name] = style[name];
  copy.position = 'absolute';
  copy.visibility = 'hidden';
  copy.top = '0';
  copy.left = '-9999px';
  copy.overflow = 'hidden';
  copy.whiteSpace = box instanceof HTMLTextAreaElement ? 'pre-wrap' : 'pre';
  copy.overflowWrap = 'break-word';
  mirror.textContent = box.value.slice(0, index);
  const mark = document.createElement('span');
  mark.textContent = box.value.slice(index) || '.';
  mirror.append(mark);
  document.body.append(mirror);
  const lineHeight = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.3 || 18;
  const x = rect.left + mark.offsetLeft - box.scrollLeft;
  const top = rect.top + mark.offsetTop - box.scrollTop;
  mirror.remove();
  // Keep the point inside the box (a long line scrolled out of view).
  const clampedTop = Math.min(Math.max(top, rect.top), Math.max(rect.top, rect.bottom - lineHeight));
  return { x: Math.min(Math.max(x, rect.left), rect.right), top: clampedTop, bottom: clampedTop + lineHeight };
}

/** An anchor for Popover at the caret: the list opens below it, or above when there's no room. */
export function caretAnchor(box: HTMLTextAreaElement | HTMLInputElement, index: number): VirtualElement {
  return {
    getBoundingClientRect: () => {
      const point = caretPoint(box, Math.min(index, box.value.length));
      return { x: point.x, y: point.top, left: point.x, top: point.top, right: point.x, bottom: point.bottom, width: 0, height: point.bottom - point.top };
    },
    contextElement: box,
  };
}
