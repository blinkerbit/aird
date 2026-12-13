// The message list as an ARIA treegrid: conversations are rows that open in
// place to show their messages, under section and date headers that fold.
// Only the rows on screen are in the page, so 10,000 messages scroll smoothly.
// Keyboard: arrows, Home/End, Page Up/Down, Space ticks, Enter opens, Right and
// Left open and close a conversation (or fold a header), Shift extends, Ctrl+A
// ticks everything loaded, Escape clears, the menu key opens the row's (or the
// section's) menu. A plain click or tap opens the message and does not tick it.
// Shift and Ctrl/⌘ tick. On touch, pulling down at the top refreshes.
import type { ComponentChildren, TargetedKeyboardEvent, TargetedTouchEvent } from 'preact';
import { useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';
import type { Selection } from '@kit/list';
import { useVirtualizer } from '@kit/list';
import { swipeTracker, type SwipeSide, type SwipeState } from '@kit/gestures';
import { Icon } from '@kit/icons';
import { cx } from '@kit/cx';
import type { IconName, Tone } from '@contracts/ui';
import type { ListItem } from './model';

/** A press on a message: Shift or Ctrl/⌘ ticks it; anything else opens it. */
export function rowPress(event: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }): 'tick' | 'open' {
  return event.shiftKey || event.ctrlKey || event.metaKey ? 'tick' : 'open';
}

export type GridRowItem = Extract<ListItem, { kind: 'row' | 'member' }>;
export type GridHeaderItem = Extract<ListItem, { kind: 'header' }>;

export interface GridSwipe {
  readonly label: string;
  readonly icon: IconName;
  readonly tone?: Tone;
  readonly run: (item: GridRowItem) => unknown;
}

export interface GridSwipes {
  readonly start?: GridSwipe | null;
  readonly end?: GridSwipe | null;
}

export interface GridRowState {
  readonly active: boolean;
  readonly selected: boolean;
  readonly toggle: (event: { shiftKey?: boolean }) => void;
}

export interface MailGridProps {
  readonly items: readonly ListItem[];
  readonly selection: Selection;
  readonly label: string;
  /** Typical height of a message row, in pixels. */
  readonly rowHeight: number;
  /** Rows in the whole list (for screen readers), when known. */
  readonly total: number | null;
  readonly renderRow: (item: GridRowItem, state: GridRowState) => ComponentChildren;
  readonly renderHeader: (item: GridHeaderItem, active: boolean) => ComponentChildren;
  readonly onOpen: (item: GridRowItem, how: 'click' | 'key' | 'double') => void;
  readonly onExpand: (key: string, open: boolean) => void;
  readonly onFold: (key: string, folded: boolean) => void;
  readonly onContextMenu?: (item: GridRowItem, at: { x: number; y: number } | HTMLElement) => void;
  /** A section heading's menu (Archive all); null when that heading has none. */
  readonly onHeaderMenu?: (item: GridHeaderItem, at: { x: number; y: number } | HTMLElement) => boolean;
  readonly onDragStart?: (item: GridRowItem, event: DragEvent) => void;
  readonly swipe?: GridSwipes;
  /** Items first..last (inclusive) are on screen. */
  readonly onRange?: (first: number, last: number) => void;
  /** Pull to refresh (touch): settles when the list is fresh again. */
  readonly onRefresh?: () => Promise<unknown>;
  readonly empty?: ComponentChildren;
  readonly class?: string;
  /** The scroll element, for focusing and scrolling from outside. */
  readonly gridRef?: (el: HTMLDivElement | null) => void;
}

/** Heading and conversation-member heights in px; mail.css ("Rows") and MailRow.tsx HEIGHTS must agree (heights.test.ts checks). */
export const HEADER_HEIGHT = 34;
export const MEMBER_HEIGHT = 44;
const LONG_PRESS_MS = 500;
/** How far to pull (after damping) before letting go refreshes. */
export const PULL_TRIGGER = 64;
const PULL_MAX = 96;

const isRow = (item: ListItem | undefined): item is GridRowItem => item?.kind === 'row' || item?.kind === 'member';
const navigable = (item: ListItem) => item.kind !== 'hole';

function coarsePointer(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
}

interface Pull {
  /** Damped distance pulled, px. */
  readonly distance: number;
  readonly refreshing: boolean;
}

/** Pull down at the very top to refresh: the list follows the finger, and a spinner says when it is armed and working. */
function usePullToRefresh(scroller: { readonly current: HTMLDivElement | null }, onRefresh: (() => Promise<unknown>) | undefined) {
  const [pull, setPull] = useState<Pull>({ distance: 0, refreshing: false });
  const origin = useRef<number | null>(null);
  const latest = useRef(pull);
  latest.current = pull;
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  if (!onRefresh) return { pull, handlers: {} };
  const handlers = {
    onTouchStart: (event: TargetedTouchEvent<HTMLDivElement>) => {
      const touch = event.touches[0];
      origin.current = touch && event.touches.length === 1 && (scroller.current?.scrollTop ?? 0) <= 0 && !latest.current.refreshing ? touch.clientY : null;
    },
    onTouchMove: (event: TargetedTouchEvent<HTMLDivElement>) => {
      const touch = event.touches[0];
      if (origin.current === null || !touch) return;
      const dy = touch.clientY - origin.current;
      if (dy <= 0 || (scroller.current?.scrollTop ?? 0) > 0) {
        if (latest.current.distance) setPull({ distance: 0, refreshing: false });
        return;
      }
      setPull({ distance: Math.min(PULL_MAX, dy / 2), refreshing: false });
    },
    onTouchEnd: () => {
      const armed = latest.current.distance >= PULL_TRIGGER;
      origin.current = null;
      if (!armed) {
        if (latest.current.distance) setPull({ distance: 0, refreshing: false });
        return;
      }
      setPull({ distance: PULL_TRIGGER, refreshing: true });
      void onRefresh()
        .catch(() => undefined)
        .finally(() => {
          if (live.current) setPull({ distance: 0, refreshing: false });
        });
    },
    onTouchCancel: () => {
      origin.current = null;
      if (!latest.current.refreshing && latest.current.distance) setPull({ distance: 0, refreshing: false });
    },
  };
  return { pull, handlers };
}

function PullIndicator({ pull }: Readonly<{ pull: Pull }>) {
  if (!pull.distance && !pull.refreshing) return null;
  const armed = pull.refreshing || pull.distance >= PULL_TRIGGER;
  return (
    <div class={cx('mail-pull', armed && 'mail-pull-armed', pull.refreshing && 'mail-pull-busy')} style={{ height: `${pull.distance}px` }} aria-hidden="true">
      <span class="mail-pull-icon" style={pull.refreshing ? undefined : { transform: `rotate(${Math.round((pull.distance / PULL_TRIGGER) * 270)}deg)` }}>
        <Icon name="refresh-cw" size={18} />
      </span>
    </div>
  );
}

export function MailGrid(props: Readonly<MailGridProps>) {
  const { items, selection, label, rowHeight, total, renderRow, renderHeader, onOpen, onExpand, onFold, onContextMenu, onHeaderMenu, onDragStart, swipe, onRange, empty, gridRef } = props;
  const baseId = useId();
  const scroller = useRef<HTMLDivElement | null>(null);
  const keys = useMemo(() => items.map((item) => item.key), [items]);
  const rowKeys = useMemo(() => items.filter(isRow).map((item) => item.key), [items]);
  const navKeys = useMemo(() => items.filter(navigable).map((item) => item.key), [items]);
  const indexOf = (key: string | null) => (key === null ? -1 : keys.indexOf(key));
  const { pull, handlers: pullHandlers } = usePullToRefresh(scroller, props.onRefresh);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller.current,
    estimateSize: (index) => {
      const item = items[index];
      if (item?.kind === 'header') return HEADER_HEIGHT;
      if (item?.kind === 'member') return MEMBER_HEIGHT;
      return rowHeight;
    },
    getItemKey: (index) => keys[index] ?? index,
    overscan: 10,
    initialRect: { width: 0, height: typeof window === 'undefined' ? 800 : window.innerHeight },
  });
  const virtualItems = virtualizer.getVirtualItems();
  const first = virtualItems[0]?.index ?? 0;
  const last = virtualItems.at(-1)?.index ?? -1;

  useEffect(() => selection.retain(navKeys), [items]);
  useEffect(() => {
    if (last >= 0) onRange?.(first, last);
  }, [first, last, items]);

  const activeKey = selection.active.value;
  const selected = selection.selected.value;
  const activeIndex = indexOf(activeKey);
  const activeItem = activeIndex >= 0 ? items[activeIndex] : undefined;

  const scrollTo = (key: string) => {
    const index = indexOf(key);
    if (index >= 0) virtualizer.scrollToIndex(index, { align: 'auto' });
  };

  const moveTo = (navIndex: number, extend: boolean) => {
    const key = navKeys[Math.max(0, Math.min(navIndex, navKeys.length - 1))];
    if (key === undefined) return;
    const item = items[indexOf(key)];
    if (extend && isRow(item)) selection.extendTo(key, rowKeys);
    else selection.setActive(key);
    scrollTo(key);
  };
  const navAt = navKeys.indexOf(activeKey ?? '');
  const pageRows = Math.max(1, Math.floor((scroller.current?.clientHeight ?? 600) / rowHeight) - 1);

  const openMenu = () => {
    if (!activeItem || activeItem.kind === 'hole') return false;
    const row = scroller.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(activeItem.key)}"]`);
    if (!row) return false;
    if (activeItem.kind === 'header') return onHeaderMenu?.(activeItem, row) ?? false;
    if (!onContextMenu) return false;
    onContextMenu(activeItem, row);
    return true;
  };

  const right = () => {
    if (activeItem?.kind === 'header') {
      if (!activeItem.folded) return false;
      onFold(activeItem.key, false);
      return true;
    }
    if (activeItem?.kind !== 'row' || !activeItem.expandable) return false;
    if (!activeItem.expanded) onExpand(activeItem.key, true);
    else moveTo(navAt + 1, false);
    return true;
  };

  const left = () => {
    if (activeItem?.kind === 'header') {
      if (activeItem.folded) return false;
      onFold(activeItem.key, true);
      return true;
    }
    if (activeItem?.kind === 'member') {
      selection.setActive(activeItem.parent);
      scrollTo(activeItem.parent);
      return true;
    }
    if (activeItem?.kind === 'row' && activeItem.expanded) {
      onExpand(activeItem.key, false);
      return true;
    }
    return false;
  };

  const activate = (how: 'key') => {
    if (activeItem?.kind === 'header') {
      onFold(activeItem.key, !activeItem.folded);
      return true;
    }
    if (!isRow(activeItem)) return false;
    onOpen(activeItem, how);
    return true;
  };

  const handlers: Record<string, (event: KeyboardEvent, extend: boolean) => boolean | void> = {
    ArrowDown: (_, extend) => moveTo(navAt + 1, extend),
    ArrowUp: (_, extend) => moveTo(Math.max(navAt - 1, 0), extend),
    Home: (_, extend) => moveTo(0, extend),
    End: (_, extend) => moveTo(navKeys.length - 1, extend),
    PageDown: (_, extend) => moveTo(navAt + pageRows, extend),
    PageUp: (_, extend) => moveTo(Math.max(navAt - pageRows, 0), extend),
    ArrowRight: right,
    ArrowLeft: left,
    ' ': () => {
      if (activeItem?.kind === 'header') return activate('key');
      if (!isRow(activeItem)) return false;
      selection.toggle(activeItem.key);
      return true;
    },
    Enter: () => activate('key'),
    Escape: () => selected.size > 0 && (selection.clear(), true),
    ContextMenu: openMenu,
    F10: (event) => event.shiftKey && openMenu(),
    a: (event) => (event.ctrlKey || event.metaKey) && (selection.selectAll(rowKeys), true),
  };

  const onKeyDown = (event: TargetedKeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    const handler = handlers[event.key];
    if (!handler || !navKeys.length) return;
    if (handler(event, event.shiftKey) !== false) event.preventDefault();
  };

  if (!items.length && empty) return <div class={cx('mail-grid mail-grid-empty', props.class)}>{empty}</div>;

  const draggable = !!onDragStart && !coarsePointer();
  const shifted = pull.distance ? { transform: `translateY(${pull.distance}px)` } : {};

  return (
    <div
      ref={(el) => {
        scroller.current = el;
        gridRef?.(el);
      }}
      class={cx('mail-grid', pull.distance > 0 && !pull.refreshing && 'mail-grid-pulling', props.class)}
      role="treegrid"
      aria-label={label}
      aria-multiselectable="true"
      aria-rowcount={total ?? items.length}
      aria-busy={pull.refreshing || undefined}
      aria-activedescendant={activeIndex >= 0 ? `${baseId}-${activeIndex}` : undefined}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onFocus={(event) => {
        if (event.target !== event.currentTarget || activeKey !== null) return;
        const firstRow = navKeys.find((key) => rowKeys.includes(key)) ?? navKeys[0];
        if (firstRow !== undefined) selection.setActive(firstRow);
      }}
      {...pullHandlers}
    >
      <PullIndicator pull={pull} />
      <div class="mail-grid-inner" style={{ height: `${virtualizer.getTotalSize()}px`, ...shifted }}>
        {virtualItems.map((virtual) => {
          const item = items[virtual.index];
          if (!item) return null;
          const id = `${baseId}-${virtual.index}`;
          const place = { transform: `translateY(${virtual.start}px)` };
          const measure = (node: HTMLElement | null) => virtualizer.measureElement(node);
          if (item.kind === 'hole') {
            return (
              <div key={item.key} ref={measure} id={id} data-index={virtual.index} role="row" aria-rowindex={virtual.index + 1} aria-busy="true" class="mail-grid-row mail-hole" style={{ ...place, height: `${rowHeight}px` }}>
                <div role="gridcell" class="mail-hole-cell">
                  <span class="mail-hole-bar w-1/4" />
                  <span class="mail-hole-bar w-2/3" />
                </div>
              </div>
            );
          }
          if (item.kind === 'header') {
            return (
              <div
                key={item.key}
                ref={measure}
                id={id}
                data-index={virtual.index}
                data-key={item.key}
                role="row"
                aria-rowindex={virtual.index + 1}
                aria-level={1}
                aria-expanded={!item.folded}
                class={cx('mail-grid-row mail-grid-header', item.key === activeKey && 'mail-row-active', `mail-header-${item.level}`)}
                style={place}
                onClick={() => {
                  selection.setActive(item.key);
                  onFold(item.key, !item.folded);
                }}
                onContextMenu={(event) => {
                  if (!onHeaderMenu) return;
                  selection.setActive(item.key);
                  if (onHeaderMenu(item, { x: event.clientX, y: event.clientY })) event.preventDefault();
                }}
              >
                <div role="gridcell" class="mail-header-cell">
                  {renderHeader(item, item.key === activeKey)}
                </div>
              </div>
            );
          }
          const order = rowKeys;
          return (
            <GridRow
              key={item.key}
              id={id}
              index={virtual.index}
              item={item}
              place={place}
              measure={measure}
              active={item.key === activeKey}
              selected={selected.has(item.key)}
              swipe={swipe}
              draggable={draggable}
              onDragStart={onDragStart}
              onClick={(event) => {
                if (rowPress(event) === 'tick') {
                  selection.click(item.key, event, order);
                  return;
                }
                if (selection.selected.peek().size) selection.clear();
                selection.setActive(item.key);
                onOpen(item, 'click');
              }}
              onDoubleClick={() => onOpen(item, 'double')}
              onContextMenu={onContextMenu ? (at) => onContextMenu(item, at) : undefined}
            >
              {renderRow(item, {
                active: item.key === activeKey,
                selected: selected.has(item.key),
                toggle: (event) => (event.shiftKey ? selection.extendTo(item.key, order) : selection.toggle(item.key)),
              })}
            </GridRow>
          );
        })}
      </div>
    </div>
  );
}

interface GridRowProps {
  readonly id: string;
  readonly index: number;
  readonly item: GridRowItem;
  readonly place: Readonly<Record<string, string>>;
  readonly measure: (el: HTMLElement | null) => void;
  readonly active: boolean;
  readonly selected: boolean;
  readonly swipe?: GridSwipes;
  readonly draggable: boolean;
  readonly onDragStart?: (item: GridRowItem, event: DragEvent) => void;
  readonly onClick: (event: MouseEvent) => void;
  readonly onDoubleClick: () => void;
  readonly onContextMenu?: (at: { x: number; y: number }) => void;
  readonly children: ComponentChildren;
}

/** What a swipe will do, shown under the row as it slides. */
function SwipeBackground({ action, state }: Readonly<{ action: GridSwipe | null | undefined; state: SwipeState }>) {
  if (!action || state.offset === 0) return null;
  return (
    <div class={cx('kit-swipe-bg', `kit-swipe-${action.tone ?? 'info'}`, state.offset > 0 ? 'justify-start' : 'justify-end')} data-armed={state.armed ? '' : undefined} aria-hidden="true">
      <Icon name={action.icon} size={20} />
      <span>{action.label}</span>
    </div>
  );
}

/**
 * A row's swipe handling. It reads the swipe settings each time a swipe
 * starts and ends, so changing them in Settings reaches rows already on
 * screen (they keep their tracker for as long as they stay mounted).
 */
export function rowSwiper(swipes: { readonly current: GridSwipes | undefined }, width: () => number, onChange: (state: SwipeState) => void, item: () => GridRowItem) {
  const tracker = swipeTracker({
    width,
    enabled: (side: SwipeSide) => !!swipes.current?.[side],
    onChange,
    onCommit: (side) => void swipes.current?.[side]?.run(item()),
  });
  return {
    ...tracker,
    down(event: PointerEvent) {
      if (swipes.current?.start || swipes.current?.end) tracker.down(event);
    },
  };
}

function GridRow(props: Readonly<GridRowProps>) {
  const { id, index, item, place, measure, active, selected, swipe, draggable, onDragStart, onClick, onDoubleClick, onContextMenu, children } = props;
  const el = useRef<HTMLDivElement | null>(null);
  const [state, setState] = useState<SwipeState>({ offset: 0, armed: null });
  const press = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pressed = useRef(false);
  const latest = useRef(item);
  latest.current = item;
  const swipes = useRef(swipe);
  swipes.current = swipe;
  const tracker = useRef<ReturnType<typeof rowSwiper> | null>(null);
  tracker.current ??= rowSwiper(swipes, () => el.current?.offsetWidth ?? 320, setState, () => latest.current);
  useEffect(() => () => clearTimeout(press.current), []);
  const action = state.offset > 0 ? swipe?.start : swipe?.end;
  const member = item.kind === 'member';
  const rowClass = cx('mail-grid-row mail-row', member && 'mail-row-member', member && 'last' in item && item.last && 'mail-row-member-last', active && 'mail-row-active', selected && 'mail-row-selected');
  return (
    <div
      ref={(node) => {
        el.current = node;
        measure(node);
      }}
      id={id}
      role="row"
      data-index={index}
      data-key={item.key}
      aria-rowindex={index + 1}
      aria-level={item.kind === 'member' ? 2 : 1}
      aria-expanded={item.kind === 'row' && item.expandable ? item.expanded : undefined}
      aria-selected={selected}
      draggable={draggable}
      class={rowClass}
      style={place}
      onClick={(event) => {
        if (pressed.current) {
          pressed.current = false;
          return;
        }
        onClick(event);
      }}
      onDblClick={onDoubleClick}
      onDragStart={(event) => onDragStart?.(item, event)}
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
      <SwipeBackground action={action} state={state} />
      <div role="gridcell" class="mail-row-content" style={state.offset ? { transform: `translateX(${state.offset}px)` } : undefined}>
        {children}
      </div>
    </div>
  );
}
