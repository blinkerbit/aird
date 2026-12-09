// A floating box anchored to an element or a point: the base of menus, pickers,
// tooltips and person cards. Positioned with Floating UI; closes on Escape (when
// focus is inside) and on a press outside it and outside any popover opened
// from it. Focus returns to where it was when the popover closes.
import {
  autoUpdate,
  computePosition,
  flip,
  offset,
  shift,
  size,
  type Placement,
  type VirtualElement,
} from '@floating-ui/dom';
import type { ComponentChildren, Ref, TargetedKeyboardEvent } from 'preact';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { cx } from '../cx';
import { focusInside, useRestoreFocus } from '../focus';
import { Layer } from '../layer';
import { enter } from '../motion';
import { mergeRefs } from '../refs';

export type { Placement } from '@floating-ui/dom';
export type Anchor = HTMLElement | VirtualElement;
export type CloseReason = 'escape' | 'outside';

/** Open popovers, oldest first, so a press inside a child keeps its parents open. */
const openStack: HTMLElement[] = [];

/** An anchor at a screen point, for context menus. */
export function pointAnchor(x: number, y: number): VirtualElement {
  return {
    getBoundingClientRect: () => ({ x, y, left: x, top: y, right: x, bottom: y, width: 0, height: 0 }),
  };
}

export interface PopoverProps {
  anchor: Anchor | null;
  open: boolean;
  onClose: (reason: CloseReason) => void;
  placement?: Placement;
  /** Distance from the anchor in pixels. */
  gap?: number;
  /** At least as wide as the anchor (dropdowns). */
  matchWidth?: boolean;
  role?: 'dialog' | 'menu' | 'listbox' | 'tooltip' | 'group';
  label?: string;
  id?: string;
  class?: string;
  /** Move focus inside when opened: true for the first focusable, or a CSS selector. */
  focus?: boolean | string;
  /** Tooltips go in their own layer and never take presses. */
  layer?: 'popover' | 'tooltip';
  ref?: Ref<HTMLDivElement>;
  onKeyDown?: (event: TargetedKeyboardEvent<HTMLDivElement>) => void;
  children: ComponentChildren;
}

export function Popover(props: Readonly<PopoverProps>) {
  const {
    anchor,
    open,
    onClose,
    placement = 'bottom-start',
    gap = 6,
    matchWidth = false,
    role,
    label,
    id,
    class: className,
    focus = false,
    layer = 'popover',
    ref: outerRef,
    onKeyDown,
    children,
  } = props;
  const box = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Give focus back if it was inside when the popover closed.
  useRestoreFocus(open && layer !== 'tooltip', box, anchor instanceof HTMLElement ? anchor : null);

  useLayoutEffect(() => {
    const el = box.current;
    if (!open || !el || !anchor) return;
    openStack.push(el);
    const update = () => {
      void computePosition(anchor, el, {
        strategy: 'fixed',
        placement,
        middleware: [
          offset(gap),
          flip({ padding: 8 }),
          shift({ padding: 8 }),
          size({
            padding: 8,
            apply({ availableWidth, availableHeight, rects }) {
              el.style.maxWidth = `${Math.max(availableWidth, 160)}px`;
              el.style.maxHeight = `${Math.max(availableHeight, 120)}px`;
              if (matchWidth) el.style.minWidth = `${rects.reference.width}px`;
            },
          }),
        ],
      }).then(({ x, y, placement: final }) => {
        el.style.left = `${x}px`;
        el.style.top = `${y}px`;
        el.dataset.placement = final;
      });
    };
    const stop = autoUpdate(anchor, el, update);
    enter(el, 'scale', 'fast');
    if (focus) focusInside(el, typeof focus === 'string' ? focus : undefined);
    return () => {
      stop();
      const at = openStack.indexOf(el);
      if (at >= 0) openStack.splice(at, 1);
    };
  }, [open, anchor]);

  useEffect(() => {
    if (!open || layer === 'tooltip') return;
    const onPointerDown = (event: PointerEvent) => {
      const el = box.current;
      const target = event.target as Node | null;
      if (!el || !target) return;
      const at = openStack.indexOf(el);
      const inside = [el, ...openStack.slice(at + 1)].some((popover) => popover.contains(target));
      const onAnchor = anchor instanceof HTMLElement && anchor.contains(target);
      if (!inside && !onAnchor) closeRef.current('outside');
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open, anchor]);

  if (!open) return null;
  return (
    <Layer name={layer}>
      <div
        ref={mergeRefs(box, outerRef)}
        id={id}
        role={role}
        aria-label={label}
        tabIndex={-1}
        class={cx('kit-popover', layer === 'tooltip' && 'kit-popover-tooltip', className)}
        style={{ position: 'fixed', left: '0px', top: '0px' }}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (!event.defaultPrevented && event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeRef.current('escape');
          }
        }}
      >
        {children}
      </div>
    </Layer>
  );
}
