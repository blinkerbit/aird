// A virtual list: renders only the rows on screen, so 10,000 rows scroll as
// smoothly as 10. Keyboard, selection, swipes, context menus and paging are
// built in, so every list in Aird behaves the same.
import {
  elementScroll,
  measureElement,
  observeElementOffset,
  observeElementRect,
  Virtualizer,
  type VirtualizerOptions,
} from '@tanstack/virtual-core';
import type { ComponentChildren, TargetedKeyboardEvent } from 'preact';
import { useEffect, useId, useLayoutEffect, useReducer, useRef, useState } from 'preact/hooks';
import type { IconName, Tone } from '@contracts/ui';
import { cx } from '../cx';
import { swipeTracker, type SwipeSide, type SwipeState } from '../gestures';
import { Icon } from '../icons';
import type { Selection } from './selection';

export { createSelection, type Selection } from './selection';

type Options = Omit<VirtualizerOptions<HTMLElement, HTMLElement>, 'observeElementRect' | 'observeElementOffset' | 'scrollToFn'>;

/** The virtualizer as a hook: re-renders when the visible range changes. */
export function useVirtualizer(options: Options): Virtualizer<HTMLElement, HTMLElement> {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const full: VirtualizerOptions<HTMLElement, HTMLElement> = {
    observeElementRect,
    observeElementOffset,
    scrollToFn: elementScroll,
    measureElement,
    ...options,
    onChange: (instance, sync) => {
      rerender(0);
      options.onChange?.(instance, sync);
    },
  };
  const [instance] = useState(() => new Virtualizer(full));
  instance.setOptions(full);
  useLayoutEffect(() => instance._didMount(), []);
  useLayoutEffect(() => instance._willUpdate());
  return instance;
}

export interface RowState {
  index: number;
  /** The keyboard cursor is on this row. */
  active: boolean;
  selected: boolean;
  /** Tick or untick this row as a tick box would; Shift ticks the range from the last one. */
  toggle: (event: { shiftKey?: boolean }) => void;
}

/**
 * The tick box at the start of a row, for pointers only. The row itself tells
 * assistive tech whether it's selected, and Space toggles it from the keyboard;
 * a focusable control inside a list option is invalid, so this one is hidden
 * from the accessibility tree and never takes focus.
 */
export function RowCheck({ checked, onToggle }: Readonly<{ checked: boolean; onToggle: RowState['toggle'] }>) {
  return (
    <span
      class={cx('kit-row-check', checked && 'kit-row-check-on')}
      aria-hidden="true"
      onClick={(event) => {
        event.stopPropagation();
        onToggle(event);
      }}
      onDblClick={(event) => event.stopPropagation()}
    >
      {checked ? <Icon name="check" size={14} strokeWidth={3} /> : null}
    </span>
  );
}

export interface SwipeAction<T> {
  label: string;
  icon: IconName;
  tone?: Tone;
  run: (item: T) => unknown;
}

export interface VirtualListProps<T> {
  items: readonly T[];
  getKey: (item: T) => string;
  /** Typical row height in pixels; rows are measured after they render. */
  estimateSize: number;
  render: (item: T, state: RowState) => ComponentChildren;
  /** Spoken name of the list. */
  label: string;
  selection: Selection;
  /** Enter, or a plain click when `openOnClick`. */
  onOpen?: (item: T) => void;
  openOnClick?: boolean;
  /** Near the end of the list: load more. */
  onEndReached?: () => void;
  endThreshold?: number;
  /** Right click, long press, Shift+F10 or the menu key on a row. */
  onContextMenu?: (item: T, at: { x: number; y: number } | HTMLElement) => void;
  swipe?: { start?: SwipeAction<T>; end?: SwipeAction<T> };
  overscan?: number;
  /** Shown instead of rows when there are none. */
  empty?: ComponentChildren;
  class?: string;
}

const LONG_PRESS_MS = 500;

export function VirtualList<T>(props: Readonly<VirtualListProps<T>>) {
  const {
    items,
    getKey,
    estimateSize,
    render,
    label,
    selection,
    onOpen,
    openOnClick = false,
    onEndReached,
    endThreshold = 10,
    onContextMenu,
    swipe,
    overscan = 8,
    empty,
    class: className,
  } = props;
  const baseId = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const keys = items.map(getKey);
  const indexOf = (key: string | null) => (key === null ? -1 : keys.indexOf(key));
  const endAsked = useRef(-1);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => estimateSize,
    getItemKey: (index) => keys[index] ?? index,
    overscan,
    initialRect: { width: 0, height: typeof window === 'undefined' ? 800 : window.innerHeight },
  });
  const virtualItems = virtualizer.getVirtualItems();

  useEffect(() => selection.retain(keys), [items]);

  useEffect(() => {
    const last = virtualItems[virtualItems.length - 1];
    if (!onEndReached || !last || items.length === 0) return;
    if (last.index >= items.length - endThreshold && endAsked.current !== items.length) {
      endAsked.current = items.length;
      onEndReached();
    }
  });

  const activeKey = selection.active.value;
  const selected = selection.selected.value;
  const activeIndex = indexOf(activeKey);

  const moveTo = (index: number, extend: boolean) => {
    const key = keys[Math.max(0, Math.min(index, keys.length - 1))];
    if (key === undefined) return;
    if (extend) selection.extendTo(key, keys);
    else selection.setActive(key);
    virtualizer.scrollToIndex(indexOf(key), { align: 'auto' });
  };

  const pageSize = Math.max(1, Math.floor((scroller.current?.clientHeight ?? 600) / estimateSize) - 1);

  const openMenu = () => {
    const item = activeIndex >= 0 ? items[activeIndex] : undefined;
    const row = scroller.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(activeKey ?? '')}"]`);
    if (!item || !row || !onContextMenu) return false;
    onContextMenu(item, row);
    return true;
  };

  // Each handler returns false when the key isn't handled (so it keeps its default).
  const keyHandlers: Record<string, (event: KeyboardEvent, extend: boolean, from: number) => boolean | void> = {
    ArrowDown: (_, extend, from) => moveTo(from + 1, extend),
    ArrowUp: (_, extend, from) => moveTo(Math.max(from - 1, 0), extend),
    Home: (_, extend) => moveTo(0, extend),
    End: (_, extend) => moveTo(keys.length - 1, extend),
    PageDown: (_, extend, from) => moveTo(from + pageSize, extend),
    PageUp: (_, extend, from) => moveTo(Math.max(from - pageSize, 0), extend),
    ' ': () => activeKey !== null && (selection.toggle(activeKey), true),
    Enter: () => {
      const item = activeIndex >= 0 ? items[activeIndex] : undefined;
      if (!item || !onOpen) return false;
      onOpen(item);
      return true;
    },
    Escape: () => selected.size > 0 && (selection.clear(), true),
    ContextMenu: openMenu,
    F10: (event) => event.shiftKey && openMenu(),
    a: (event) => (event.ctrlKey || event.metaKey) && selection.mode === 'multi' && (selection.selectAll(keys), true),
  };

  const onKeyDown = (event: TargetedKeyboardEvent<HTMLDivElement>) => {
    const handler = keyHandlers[event.key];
    if (!handler || !keys.length) return;
    const extend = event.shiftKey && selection.mode === 'multi';
    if (handler(event, extend, activeIndex) !== false) event.preventDefault();
  };

  if (!items.length && empty) return <div class={cx('kit-list kit-list-empty', className)}>{empty}</div>;

  return (
    <div
      ref={scroller}
      class={cx('kit-list', className)}
      role="listbox"
      aria-label={label}
      aria-multiselectable={selection.mode === 'multi' ? 'true' : undefined}
      aria-activedescendant={activeKey !== null && activeIndex >= 0 ? `${baseId}-${activeIndex}` : undefined}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onFocus={() => {
        if (activeKey === null && keys[0] !== undefined) selection.setActive(keys[0]);
      }}
    >
      <div class="kit-list-inner" style={{ height: `${virtualizer.getTotalSize()}px` }}>
        {virtualItems.map((virtual) => {
          const item = items[virtual.index];
          const key = keys[virtual.index];
          if (item === undefined || key === undefined) return null;
          return (
            <Row
              key={key}
              id={`${baseId}-${virtual.index}`}
              dataKey={key}
              index={virtual.index}
              start={virtual.start}
              total={items.length}
              measure={virtualizer.measureElement}
              active={key === activeKey}
              selected={selected.has(key)}
              swipe={swipe}
              item={item}
              onClick={(event) => {
                selection.click(key, event, keys);
                if (openOnClick && onOpen && !event.shiftKey && !event.ctrlKey && !event.metaKey) onOpen(item);
              }}
              onDoubleClick={() => onOpen?.(item)}
              onContextMenu={onContextMenu ? (at) => onContextMenu(item, at) : undefined}
            >
              {render(item, {
                index: virtual.index,
                active: key === activeKey,
                selected: selected.has(key),
                toggle: (event) => (event.shiftKey ? selection.extendTo(key, keys) : selection.toggle(key)),
              })}
            </Row>
          );
        })}
      </div>
    </div>
  );
}

interface RowProps<T> {
  id: string;
  dataKey: string;
  index: number;
  start: number;
  total: number;
  measure: (el: HTMLElement | null) => void;
  active: boolean;
  selected: boolean;
  item: T;
  swipe?: { start?: SwipeAction<T>; end?: SwipeAction<T> };
  onClick: (event: MouseEvent) => void;
  onDoubleClick: () => void;
  onContextMenu?: (at: { x: number; y: number }) => void;
  children: ComponentChildren;
}

function Row<T>(props: Readonly<RowProps<T>>) {
  const { id, dataKey, index, start, total, measure, active, selected, item, swipe, onClick, onDoubleClick, onContextMenu, children } = props;
  const el = useRef<HTMLDivElement | null>(null);
  const [state, setState] = useState<SwipeState>({ offset: 0, armed: null });
  const press = useRef<number | undefined>(undefined);
  const pressed = useRef(false);
  const tracker = useRef<ReturnType<typeof swipeTracker> | null>(null);
  if (!tracker.current && swipe) {
    tracker.current = swipeTracker({
      width: () => el.current?.offsetWidth ?? 320,
      enabled: (side: SwipeSide) => !!swipe[side],
      onChange: setState,
      onCommit: (side) => {
        void swipe[side]?.run(item);
      },
    });
  }
  useEffect(() => () => clearTimeout(press.current), []);
  const action = state.offset > 0 ? swipe?.start : swipe?.end;

  return (
    <div
      ref={(node) => {
        el.current = node;
        measure(node);
      }}
      id={id}
      role="option"
      data-index={index}
      data-key={dataKey}
      aria-selected={selected}
      aria-setsize={total}
      aria-posinset={index + 1}
      class={cx('kit-row', active && 'kit-row-active', selected && 'kit-row-selected')}
      style={{ transform: `translateY(${start}px)` }}
      onClick={(event) => {
        if (pressed.current) {
          pressed.current = false;
          return;
        }
        onClick(event);
      }}
      onDblClick={onDoubleClick}
      onContextMenu={(event) => {
        if (!onContextMenu) return;
        event.preventDefault();
        onContextMenu({ x: event.clientX, y: event.clientY });
      }}
      onPointerDown={(event) => {
        tracker.current?.down(event);
        if (event.pointerType !== 'mouse' && onContextMenu) {
          const point = { x: event.clientX, y: event.clientY };
          press.current = setTimeout(() => {
            pressed.current = true;
            navigator.vibrate?.(10);
            onContextMenu(point);
          }, LONG_PRESS_MS);
        }
      }}
      onPointerMove={(event) => {
        tracker.current?.move(event);
        if (state.offset !== 0) clearTimeout(press.current);
      }}
      onPointerUp={() => {
        clearTimeout(press.current);
        tracker.current?.up();
      }}
      onPointerCancel={() => {
        clearTimeout(press.current);
        tracker.current?.cancel();
      }}
    >
      {action && state.offset !== 0 ? (
        <div
          class={cx('kit-swipe-bg', `kit-swipe-${action.tone ?? 'info'}`, state.offset > 0 ? 'justify-start' : 'justify-end')}
          data-armed={state.armed ? '' : undefined}
          aria-hidden="true"
        >
          <Icon name={action.icon} size={20} />
          <span>{action.label}</span>
        </div>
      ) : null}
      <div class="kit-row-content" style={state.offset ? { transform: `translateX(${state.offset}px)` } : undefined}>
        {children}
      </div>
    </div>
  );
}
