// Screen sizes (see index.tsx). Apart from Panes, so the shell's first load
// carries only this.
import { signal } from '@preact/signals';
import type { ReadonlySignal, Signal } from '@preact/signals';
import { createContext } from 'preact';
import { useContext } from 'preact/hooks';

export type Breakpoint = 'phone' | 'tablet' | 'desktop';

const TABLET = '(min-width: 640px)';
const DESKTOP = '(min-width: 1024px)';

let current: Signal<Breakpoint> | null = null;

function matches(query: string): boolean {
  return typeof globalThis.matchMedia === 'function' && globalThis.matchMedia(query).matches;
}

function compute(): Breakpoint {
  if (typeof globalThis.matchMedia !== 'function') return 'desktop';
  if (matches(DESKTOP)) return 'desktop';
  return matches(TABLET) ? 'tablet' : 'phone';
}

/** The screen size, kept current as the window changes. */
export function breakpoint(): ReadonlySignal<Breakpoint> {
  if (!current) {
    const size = signal<Breakpoint>(compute());
    current = size;
    if (typeof globalThis.matchMedia === 'function') {
      for (const query of [TABLET, DESKTOP]) {
        globalThis.matchMedia(query).addEventListener('change', () => {
          size.value = compute();
        });
      }
    }
  }
  return current;
}

/** A tile's own size: inside it, screens lay out as on a screen that wide. */
export const BreakpointScope = createContext<Breakpoint | null>(null);

/** The breakpoint for a box this many pixels wide. */
export function breakpointForWidth(px: number): Breakpoint {
  if (px >= 1024) return 'desktop';
  return px >= 640 ? 'tablet' : 'phone';
}

/** The screen size (or the tile's, inside a tile), kept current as it changes. */
export function useBreakpoint(): Breakpoint {
  const scoped = useContext(BreakpointScope);
  const screen = breakpoint().value;
  return scoped ?? screen;
}
