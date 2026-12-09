// The only place that animates. Durations come from the --motion-* tokens
// (web/src/styles/tokens.css), which drop to 0 under reduced motion and in
// Simple mode; a 0 duration skips the animation entirely.
import { useLayoutEffect } from 'preact/hooks';
import type { RefObject } from 'preact';

export type MotionSpeed = 'instant' | 'fast' | 'medium' | 'slow';
export type Entrance = 'fade' | 'scale' | 'rise' | 'drop' | 'slide-left' | 'slide-right';

const FALLBACK_MS: Record<MotionSpeed, number> = { instant: 60, fast: 120, medium: 200, slow: 320 };
const EASE_ENTER = 'cubic-bezier(0, 0, 0, 1)';
const EASE_EXIT = 'cubic-bezier(0.3, 0, 1, 1)';

const FRAMES: Record<Entrance, Keyframe[]> = {
  fade: [{ opacity: 0 }, { opacity: 1 }],
  scale: [{ opacity: 0, transform: 'scale(0.96)' }, { opacity: 1, transform: 'none' }],
  rise: [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }],
  drop: [{ opacity: 0, transform: 'translateY(-8px)' }, { opacity: 1, transform: 'none' }],
  'slide-left': [{ opacity: 0, transform: 'translateX(16px)' }, { opacity: 1, transform: 'none' }],
  'slide-right': [{ opacity: 0, transform: 'translateX(-16px)' }, { opacity: 1, transform: 'none' }],
};

export function reducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Milliseconds for a speed token, read from CSS so themes and Simple mode can change it. */
export function motionMs(speed: MotionSpeed): number {
  if (reducedMotion()) return 0;
  const root = typeof document === 'undefined' ? null : document.documentElement;
  const raw = root ? getComputedStyle(root).getPropertyValue(`--motion-${speed}`).trim() : '';
  let ms = Number.NaN;
  if (raw.endsWith('ms')) ms = Number.parseFloat(raw);
  else if (raw.endsWith('s')) ms = Number.parseFloat(raw) * 1000;
  return Number.isFinite(ms) ? ms : FALLBACK_MS[speed];
}

function canAnimate(el: Element | null): el is Element {
  return !!el && typeof (el as HTMLElement).animate === 'function';
}

/** Play an entrance. Returns the animation, or null when motion is off. */
export function enter(el: Element | null, kind: Entrance = 'fade', speed: MotionSpeed = 'fast'): Animation | null {
  if (!canAnimate(el)) return null;
  const duration = motionMs(speed);
  if (duration <= 0) return null;
  return el.animate(FRAMES[kind], { duration, easing: EASE_ENTER });
}

/** Play an exit and wait for it (resolves at once when motion is off). */
export async function exit(el: Element | null, kind: Entrance = 'fade', speed: MotionSpeed = 'fast'): Promise<void> {
  if (!canAnimate(el)) return;
  const duration = motionMs(speed);
  if (duration <= 0) return;
  const animation = el.animate([...FRAMES[kind]].reverse(), { duration, easing: EASE_EXIT, fill: 'forwards' });
  try {
    await animation.finished;
  } catch {
    // Cancelled: the element went away first.
  }
}

/** A short pulse confirming an outcome: a gentle pop for success, a small shake for an error. */
export function pulse(el: Element | null, tone: 'success' | 'error' = 'success'): void {
  if (!canAnimate(el)) return;
  const duration = motionMs('medium');
  if (duration <= 0) return;
  const frames: Keyframe[] =
    tone === 'success'
      ? [{ transform: 'scale(1)' }, { transform: 'scale(1.06)' }, { transform: 'scale(1)' }]
      : [
          { transform: 'translateX(0)' },
          { transform: 'translateX(-4px)' },
          { transform: 'translateX(4px)' },
          { transform: 'translateX(-2px)' },
          { transform: 'translateX(0)' },
        ];
  el.animate(frames, { duration: duration * 1.5, easing: EASE_ENTER });
}

/** Play an entrance when the element mounts. */
export function useEnter(ref: RefObject<Element>, kind: Entrance = 'fade', speed: MotionSpeed = 'fast'): void {
  useLayoutEffect(() => {
    enter(ref.current, kind, speed);
  }, []);
}
