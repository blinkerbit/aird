import { cloneElement, isValidElement } from 'preact';
import type { ComponentChildren, VNode } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { Placement } from '@floating-ui/dom';
import { Popover } from '../popover';

export interface TooltipProps {
  /** Already translated. */
  label: string;
  placement?: Placement;
  delayMs?: number;
  children: ComponentChildren;
}

/**
 * Shows `label` after a short hover, or at once on keyboard focus. The child
 * gets aria-describedby while the tooltip shows; give icon-only controls an
 * aria-label as well (IconButton does).
 */
export function Tooltip({ label, placement = 'top', delayMs = 500, children }: Readonly<TooltipProps>) {
  const id = useId();
  const anchor = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const show = (delay: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(true), delay);
  };
  const hide = () => {
    clearTimeout(timer.current);
    setOpen(false);
  };

  const child = isValidElement(children)
    ? cloneElement(children as VNode<Record<string, unknown>>, { 'aria-describedby': open ? id : undefined })
    : children;

  return (
    <span
      ref={anchor}
      class="kit-tooltip-anchor inline-flex"
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse') show(delayMs);
      }}
      onPointerLeave={hide}
      onPointerDown={hide}
      onFocusIn={(event) => {
        if ((event.target as HTMLElement).matches(':focus-visible')) show(0);
      }}
      onFocusOut={hide}
      onKeyDown={(event) => {
        if (event.key === 'Escape') hide();
      }}
    >
      {child}
      <Popover
        anchor={anchor.current}
        open={open && !!label}
        onClose={hide}
        placement={placement}
        gap={6}
        role="tooltip"
        id={id}
        layer="tooltip"
        class="kit-tooltip"
      >
        {label}
      </Popover>
    </span>
  );
}
