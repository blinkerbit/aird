// Zoom for the image viewer: the sums (fit, zoom about a point, staying over
// the room) and the pointer gestures (drag a zoomed picture, pinch with two
// fingers, double tap or click), apart from the swipe between pictures, which
// only runs while a picture is fitted.

export interface Size {
  readonly w: number;
  readonly h: number;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** A zoomed picture: its scale (1 is the picture's own size) and how far it moved from the middle. */
export interface View {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

/** What one button press or key does to the scale. */
export const ZOOM_STEP = 1.5;
const MAX_ZOOM = 8;
/** Zoomed pictures stay under this many pixels on their long side. */
const MAX_PIXELS = 12_000;
const DOUBLE_TAP_MS = 320;
const TAP_SLOP_PX = 10;
/** Within this much of the fit, a picture counts as fitted. */
const FIT_SLACK = 1.01;

/** The scale that shows the whole picture in the room, never enlarging it. */
export function fitScale(natural: Size, room: Size): number {
  return Math.min(1, room.w / Math.max(natural.w, 1), room.h / Math.max(natural.h, 1));
}

/** The largest zoom for this picture (at least twice the fitted size). */
export function maxScale(natural: Size, fit: number): number {
  return Math.max(fit * 2, Math.min(MAX_ZOOM, MAX_PIXELS / Math.max(natural.w, natural.h, 1)));
}

/** Moved no further than the picture's edges reaching the room's edges. */
export function keepInside(view: View, natural: Size, room: Size): View {
  const spareX = Math.max(0, (natural.w * view.scale - room.w) / 2);
  const spareY = Math.max(0, (natural.h * view.scale - room.h) / 2);
  return {
    scale: view.scale,
    x: Math.min(spareX, Math.max(-spareX, view.x)),
    y: Math.min(spareY, Math.max(-spareY, view.y)),
  };
}

/**
 * Zoom to `scale`, keeping the picture's point under `at` (measured from the
 * room's middle) where it is, and the picture over the room. Null: fitted.
 */
export function zoomTo(view: View | null, scale: number, at: Point, natural: Size, room: Size): View | null {
  const fit = fitScale(natural, room);
  const next = Math.min(Math.max(scale, fit), maxScale(natural, fit));
  if (next <= fit * FIT_SLACK) return null;
  const now = view?.scale ?? fit;
  const x = view?.x ?? 0;
  const y = view?.y ?? 0;
  return keepInside({ scale: next, x: at.x - ((at.x - x) * next) / now, y: at.y - ((at.y - y) * next) / now }, natural, room);
}

const WHEEL_UNIT: Readonly<Record<number, number>> = { 0: 1, 1: 16, 2: 400 };

/** How much one wheel event zooms (a trackpad pinch arrives as a wheel with Ctrl). */
export function wheelFactor(event: Pick<WheelEvent, 'deltaY' | 'deltaMode' | 'ctrlKey'>): number {
  const speed = event.ctrlKey ? 0.01 : 0.002;
  return Math.exp(-event.deltaY * (WHEEL_UNIT[event.deltaMode] ?? 1) * speed);
}

/** The picture's size and place on screen; before its size is known, the stage bounds it. */
export function pictureStyle(natural: Size | null, room: Size, view: View | null, offset: number): Record<string, string> {
  const style: Record<string, string> = {
    transform: `translate(calc(-50% + ${(view?.x ?? 0) + offset}px), calc(-50% + ${view?.y ?? 0}px))`,
  };
  if (!natural || !room.w) return style;
  const scale = view?.scale ?? fitScale(natural, room);
  style['width'] = `${Math.round(natural.w * scale)}px`;
  style['height'] = `${Math.round(natural.h * scale)}px`;
  return style;
}

/** What the gestures read and change in the viewer. */
export interface ZoomHost {
  stage(): HTMLElement | null;
  now(): { readonly natural: Size | null; readonly room: Size; readonly view: View | null };
  setView(view: View | null): void;
  setMoving(moving: boolean): void;
}

interface Swipe {
  down(event: PointerEvent): void;
  move(event: PointerEvent): void;
  up(): void;
  cancel(): void;
}

/** A point on screen, measured from the stage's middle. */
export function fromMiddle(host: ZoomHost, clientX: number, clientY: number): Point {
  const box = host.stage()?.getBoundingClientRect();
  if (!box) return { x: 0, y: 0 };
  return { x: clientX - box.left - box.width / 2, y: clientY - box.top - box.height / 2 };
}

/** Zoom by `factor` about `at` (the middle by default). */
export function zoomBy(host: ZoomHost, factor: number, at: Point = { x: 0, y: 0 }): void {
  const { natural, room, view } = host.now();
  if (!natural || !room.w) return;
  host.setView(zoomTo(view, (view?.scale ?? fitScale(natural, room)) * factor, at, natural, room));
}

/** A double click or tap: a fitted picture goes to its own size (or twice the fit), a zoomed one back to fit. */
export function toggleZoom(host: ZoomHost, at: Point): void {
  const { natural, room, view } = host.now();
  if (!natural || !room.w) return;
  if (view) {
    host.setView(null);
    return;
  }
  const fit = fitScale(natural, room);
  host.setView(zoomTo(null, fit < 0.8 ? 1 : fit * 2, at, natural, room));
}

type Gesture =
  | { readonly kind: 'pan'; readonly from: Point; readonly start: View }
  | { readonly kind: 'pinch'; readonly distance: number; readonly start: View; readonly anchor: Point };

/** Pointer handling for the stage: drag, pinch and double tap, or else the swipe. */
export class ZoomGestures {
  readonly #host: ZoomHost;
  readonly #swipe: Swipe;
  readonly #pointers = new Map<number, Point>();
  #gesture: Gesture | null = null;
  #downAt: Point | null = null;
  #lastTap: { at: number; x: number; y: number } | null = null;

  constructor(host: ZoomHost, swipe: Swipe) {
    this.#host = host;
    this.#swipe = swipe;
  }

  down(event: PointerEvent): void {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    this.#pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (this.#pointers.size === 1) this.#downAt = { x: event.clientX, y: event.clientY };
    if (this.#pointers.size === 2) {
      this.#startPinch();
      return;
    }
    const view = this.#host.now().view;
    if (!view || this.#pointers.size !== 1) {
      this.#swipe.down(event);
      return;
    }
    try {
      (event.currentTarget as HTMLElement | null)?.setPointerCapture(event.pointerId);
    } catch {
      /* the pointer is already gone */
    }
    this.#gesture = { kind: 'pan', from: { x: event.clientX, y: event.clientY }, start: view };
    this.#host.setMoving(true);
  }

  move(event: PointerEvent): void {
    if (!this.#pointers.has(event.pointerId)) return;
    this.#pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const gesture = this.#gesture;
    if (!gesture) {
      this.#swipe.move(event);
      return;
    }
    const { natural, room } = this.#host.now();
    if (!natural || !room.w) return;
    if (gesture.kind === 'pan') {
      const { start, from } = gesture;
      this.#host.setView(keepInside({ scale: start.scale, x: start.x + event.clientX - from.x, y: start.y + event.clientY - from.y }, natural, room));
      return;
    }
    this.#pinchTo(gesture, natural, room);
  }

  end(event: PointerEvent, cancelled: boolean): void {
    if (!this.#pointers.delete(event.pointerId)) return;
    const gesture = this.#gesture;
    if (gesture?.kind === 'pinch') {
      if (this.#pointers.size === 0) this.#endPinch();
      return;
    }
    if (gesture) {
      this.#gesture = null;
      this.#host.setMoving(false);
    } else if (cancelled) {
      this.#swipe.cancel();
    } else {
      this.#swipe.up();
    }
    if (!cancelled && this.#pointers.size === 0) this.#tap(event);
  }

  #startPinch(): void {
    const [a, b] = [...this.#pointers.values()];
    const { natural, room, view } = this.#host.now();
    if (!a || !b || !natural || !room.w) return;
    this.#swipe.cancel();
    const middle = fromMiddle(this.#host, (a.x + b.x) / 2, (a.y + b.y) / 2);
    const start = view ?? { scale: fitScale(natural, room), x: 0, y: 0 };
    // The picture's point under the fingers, which stays under them.
    const anchor = { x: (middle.x - start.x) / start.scale, y: (middle.y - start.y) / start.scale };
    this.#gesture = { kind: 'pinch', distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, start, anchor };
    this.#host.setMoving(true);
  }

  #pinchTo(gesture: Extract<Gesture, { kind: 'pinch' }>, natural: Size, room: Size): void {
    const [a, b] = [...this.#pointers.values()];
    if (!a || !b) return;
    const fit = fitScale(natural, room);
    const stretched = (gesture.start.scale * Math.hypot(a.x - b.x, a.y - b.y)) / gesture.distance;
    const scale = Math.min(Math.max(stretched, fit), maxScale(natural, fit));
    const middle = fromMiddle(this.#host, (a.x + b.x) / 2, (a.y + b.y) / 2);
    this.#host.setView(keepInside({ scale, x: middle.x - gesture.anchor.x * scale, y: middle.y - gesture.anchor.y * scale }, natural, room));
  }

  #endPinch(): void {
    this.#gesture = null;
    this.#downAt = null;
    this.#host.setMoving(false);
    const { natural, room, view } = this.#host.now();
    if (natural && room.w && view && view.scale <= fitScale(natural, room) * FIT_SLACK) this.#host.setView(null);
  }

  /** A tap that didn't move; two in a row zoom in, or back out. */
  #tap(event: PointerEvent): void {
    const from = this.#downAt;
    if (!from || Math.hypot(event.clientX - from.x, event.clientY - from.y) > TAP_SLOP_PX) return;
    const now = Date.now();
    const last = this.#lastTap;
    const again = last !== null && now - last.at < DOUBLE_TAP_MS && Math.hypot(event.clientX - last.x, event.clientY - last.y) < TAP_SLOP_PX * 3;
    if (!again) {
      this.#lastTap = { at: now, x: event.clientX, y: event.clientY };
      return;
    }
    this.#lastTap = null;
    toggleZoom(this.#host, fromMiddle(this.#host, event.clientX, event.clientY));
  }
}
