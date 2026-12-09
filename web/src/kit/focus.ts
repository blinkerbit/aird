import { useLayoutEffect, useRef } from 'preact/hooks';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(',');

export function focusables(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) => !el.closest('[inert]') && el.getAttribute('aria-hidden') !== 'true',
  );
}

/** Focus `selector` inside root, else the first focusable, else root itself. */
export function focusInside(root: HTMLElement, selector?: string): void {
  const target =
    (selector ? root.querySelector<HTMLElement>(selector) : null) ?? focusables(root)[0] ?? root;
  target.focus({ preventScroll: true });
}

/**
 * While `active`, remember what had focus before; when it turns off, give focus
 * back, if focus is now nowhere useful (on <body> or inside the closed thing).
 * `fallback` is used when nothing had focus (Safari doesn't focus a clicked
 * button), usually the element that opened the thing.
 */
export function useRestoreFocus(active: boolean, container: { current: HTMLElement | null }, fallback?: HTMLElement | null): void {
  const previous = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!active) return;
    const focused = document.activeElement;
    previous.current = focused instanceof HTMLElement && focused !== document.body ? focused : (fallback ?? null);
    const box = container.current;
    return () => {
      const now = document.activeElement;
      const lost = !now || now === document.body || (box?.contains(now) ?? false) || !now.isConnected;
      if (lost && previous.current?.isConnected) previous.current.focus({ preventScroll: true });
    };
  }, [active]);
}

/** Move through `count` items with arrow keys, Home and End. Returns the new index, or null. */
export function arrowIndex(key: string, current: number, count: number, orientation: 'vertical' | 'horizontal' = 'vertical'): number | null {
  if (count <= 0) return null;
  const next = orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight';
  const prev = orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
  switch (key) {
    case next:
      return (current + 1 + count) % count;
    case prev:
      return (current - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

/** Index of the next label starting with `char` after `from` (type-ahead), or null. */
export function typeahead(labels: readonly string[], char: string, from: number): number | null {
  if (char.length !== 1 || !/\S/.test(char)) return null;
  const lower = char.toLocaleLowerCase();
  for (let step = 1; step <= labels.length; step++) {
    const index = (from + step) % labels.length;
    if (labels[index]?.toLocaleLowerCase().startsWith(lower)) return index;
  }
  return null;
}
