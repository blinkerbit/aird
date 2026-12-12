// Touch gestures shared by lists and cards. Each has a keyboard or menu
// alternative in the component that uses it.
import type { TargetedPointerEvent } from 'preact';
import { useEffect, useRef } from 'preact/hooks';

const LONG_PRESS_MS = 500;
const MOVE_TOLERANCE_PX = 8;

export interface LongPressHandlers<T extends Element> {
  onPointerDown: (event: TargetedPointerEvent<T>) => void;
  onPointerMove: (event: TargetedPointerEvent<T>) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onContextMenu: (event: MouseEvent) => void;
}

/**
 * Calls `onLongPress` after a held touch or pen press (mouse uses the context
 * menu event instead, which this also handles), with the press position.
 */
export function useLongPress<T extends Element>(
  onLongPress: (point: { x: number; y: number }) => void,
  ms = LONG_PRESS_MS,
): LongPressHandlers<T> {
  const timer = useRef<number | undefined>(undefined);
  const start = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const callback = useRef(onLongPress);
  callback.current = onLongPress;
  useEffect(() => () => clearTimeout(timer.current), []);

  const cancel = () => {
    clearTimeout(timer.current);
    start.current = null;
  };
  return {
    onPointerDown(event) {
      fired.current = false;
      if (event.pointerType === 'mouse') return;
      const point = { x: event.clientX, y: event.clientY };
      start.current = point;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        fired.current = true;
        navigator.vibrate?.(10);
        callback.current(point);
      }, ms);
    },
    onPointerMove(event) {
      const origin = start.current;
      if (!origin) return;
      if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > MOVE_TOLERANCE_PX) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onContextMenu(event) {
      event.preventDefault();
      if (fired.current) return; // the touch already opened it
      callback.current({ x: event.clientX, y: event.clientY });
    },
  };
}

export type SwipeSide = 'start' | 'end';

/** The pointer fields a swipe reads. Preact's pointer events satisfy this. */
export interface SwipePoint {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly button: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly currentTarget: EventTarget | null;
}

export interface SwipeState {
  /** Horizontal offset in pixels while dragging (0 when idle). */
  offset: number;
  /** Which side's action is armed (the row passed the threshold). */
  armed: SwipeSide | null;
}

/**
 * Horizontal swipe on a row. Moves the row with the finger; past `threshold`
 * of its width the action on that side arms, and releasing runs it.
 * Vertical movement first means scrolling, and the swipe never starts.
 */
export function swipeTracker(options: {
  width: () => number;
  threshold?: number;
  enabled: (side: SwipeSide) => boolean;
  onChange: (state: SwipeState) => void;
  onCommit: (side: SwipeSide) => void;
}) {
  const threshold = options.threshold ?? 0.35;
  let origin: { x: number; y: number; id: number } | null = null;
  let horizontal: boolean | null = null;
  let state: SwipeState = { offset: 0, armed: null };
  const emit = (next: SwipeState) => {
    state = next;
    options.onChange(next);
  };
  const reset = () => {
    origin = null;
    horizontal = null;
    emit({ offset: 0, armed: null });
  };
  return {
    down(event: SwipePoint) {
      if (event.pointerType === 'mouse' || event.button !== 0) return;
      origin = { x: event.clientX, y: event.clientY, id: event.pointerId };
      horizontal = null;
    },
    move(event: SwipePoint) {
      if (event.pointerId !== origin?.id) return;
      const dx = event.clientX - origin.x;
      const dy = event.clientY - origin.y;
      if (horizontal === null) {
        if (Math.abs(dx) < MOVE_TOLERANCE_PX && Math.abs(dy) < MOVE_TOLERANCE_PX) return;
        horizontal = Math.abs(dx) > Math.abs(dy);
        if (horizontal) capturePointer(event);
      }
      if (!horizontal) return;
      const side: SwipeSide = dx > 0 ? 'start' : 'end';
      if (!options.enabled(side)) {
        emit({ offset: 0, armed: null });
        return;
      }
      const width = Math.max(options.width(), 1);
      emit({ offset: dx, armed: Math.abs(dx) / width >= threshold ? side : null });
    },
    up() {
      const armed = state.armed;
      reset();
      if (armed) options.onCommit(armed);
    },
    cancel: reset,
  };
}

/** Hold the pointer so the swipe keeps receiving moves that leave the row. */
function capturePointer(event: SwipePoint): void {
  const node = event.currentTarget;
  if (!(node instanceof Element)) return;
  try {
    node.setPointerCapture(event.pointerId);
  } catch {
    // The pointer is already gone, or this environment cannot capture it.
  }
}
