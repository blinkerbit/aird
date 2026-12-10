// The reading mask: everything in the reader but a band of a few lines around
// the pointer (or the focus) is dimmed, to help keep your place. It follows
// the pointer over messages too: their frames pass on where it is
// (reader/frame.tsx). It never takes clicks.
import { useEffect, useRef, useState } from 'preact/hooks';
import { getSetting } from '@shell';
import { POINTER_EVENT } from './frame';

/** The band's height, in pixels. */
export const BAND = 96;

/** Whether the reading mask is on (a setting on this device). */
export function maskOn(): boolean {
  return getSetting<boolean>('mail.reading_mask') === true;
}

/** Where the shades go for a pointer `at` pixels down a reader `height` tall; null when it's outside. */
export function shades(at: number, height: number): { readonly top: number; readonly bottom: number } | null {
  if (at < 0 || at > height) return null;
  const top = Math.max(0, Math.round(at - BAND / 2));
  return { top, bottom: Math.min(height, top + BAND) };
}

export function ReadingMask() {
  const box = useRef<HTMLDivElement>(null);
  const [y, setY] = useState<number | null>(null);
  useEffect(() => {
    const move = (event: PointerEvent) => setY(event.clientY);
    const fromFrame = (event: Event) => setY((event as CustomEvent<{ y: number }>).detail.y);
    const focus = (event: FocusEvent) => {
      const rect = (event.target as Element | null)?.getBoundingClientRect?.();
      if (rect) setY(rect.top + rect.height / 2);
    };
    globalThis.addEventListener('pointermove', move, { passive: true });
    globalThis.addEventListener(POINTER_EVENT, fromFrame);
    globalThis.addEventListener('focusin', focus);
    return () => {
      globalThis.removeEventListener('pointermove', move);
      globalThis.removeEventListener(POINTER_EVENT, fromFrame);
      globalThis.removeEventListener('focusin', focus);
    };
  }, []);
  const rect = box.current?.getBoundingClientRect();
  const band = y !== null && rect ? shades(y - rect.top, rect.height) : null;
  return (
    <div ref={box} class="mail-reading-mask" aria-hidden="true">
      {band ? (
        <>
          <div class="mail-reading-mask-shade" style={{ top: 0, height: `${band.top}px` }} />
          <div class="mail-reading-mask-shade" style={{ top: `${band.bottom}px`, bottom: 0 }} />
        </>
      ) : null}
    </div>
  );
}
