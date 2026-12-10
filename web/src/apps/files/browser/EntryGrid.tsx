// The grid view: tiles with photo thumbnails, as many per row as fit. Only the
// rows on screen are drawn. Keyboard and selection follow the list's rules,
// with Left/Right and Up/Down moving across and down the grid.
import type { ComponentChildren, HTMLAttributes, TargetedKeyboardEvent } from 'preact';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useVirtualizer, type RowState, type Selection } from '@kit/list';

const LONG_PRESS_MS = 500;
const GAP = 8;

export interface EntryGridProps<T> {
  readonly items: readonly T[];
  readonly getKey: (item: T) => string;
  readonly render: (item: T, state: RowState) => ComponentChildren;
  readonly label: string;
  readonly selection: Selection;
  /** Narrowest a tile may be; the grid fits as many as it can. */
  readonly minTile: number;
  /** Tile height for a given tile width. */
  readonly tileHeight: (width: number) => number;
  readonly onOpen: (item: T) => void;
  readonly onContextMenu: (item: T, at: { x: number; y: number } | HTMLElement) => void;
  /** A plain click (no Shift/Ctrl) opens, as in the list. */
  readonly openOnClick: boolean;
  /** A plain click ticks or unticks instead (a phone with entries ticked). */
  readonly tapToggles?: boolean;
  /** Extra props for a tile (drag and drop). */
  readonly tileProps?: (item: T) => HTMLAttributes<HTMLDivElement>;
  readonly class?: string;
}

function useWidth(ref: { readonly current: HTMLElement | null }): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return width;
}

export function EntryGrid<T>(props: Readonly<EntryGridProps<T>>) {
  const { items, getKey, render, label, selection, minTile, tileHeight, onOpen, onContextMenu, openOnClick, tapToggles = false, tileProps } = props;
  const baseId = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const width = useWidth(scroller);
  const inner = Math.max(width - GAP, minTile);
  const columns = Math.max(2, Math.floor(inner / (minTile + GAP)));
  const tile = Math.floor((inner - GAP * (columns - 1)) / columns);
  const rowHeight = tileHeight(tile) + GAP;
  const keys = items.map(getKey);
  const rows = Math.ceil(items.length / columns);
  const press = useRef<number | undefined>(undefined);
  const pressed = useRef(false);

  const virtualizer = useVirtualizer({
    count: rows,
    getScrollElement: () => scroller.current,
    estimateSize: () => rowHeight,
    overscan: 3,
    initialRect: { width: 0, height: typeof window === 'undefined' ? 800 : window.innerHeight },
  });
  // Tile size changes with the width: measure rows again.
  useEffect(() => virtualizer.measure(), [rowHeight]);
  useEffect(() => selection.retain(keys), [items]);
  useEffect(() => () => clearTimeout(press.current), []);

  const activeKey = selection.active.value;
  const selected = selection.selected.value;
  const activeIndex = activeKey === null ? -1 : keys.indexOf(activeKey);

  const moveTo = (index: number, extend: boolean) => {
    const key = keys[Math.max(0, Math.min(index, keys.length - 1))];
    if (key === undefined) return;
    if (extend) selection.extendTo(key, keys);
    else selection.setActive(key);
    virtualizer.scrollToIndex(Math.floor(keys.indexOf(key) / columns), { align: 'auto' });
  };

  const openMenu = () => {
    const item = activeIndex >= 0 ? items[activeIndex] : undefined;
    const el = scroller.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(activeKey ?? '')}"]`);
    if (!item || !el) return false;
    onContextMenu(item, el);
    return true;
  };

  const keyHandlers: Record<string, (event: KeyboardEvent, extend: boolean, from: number) => boolean | void> = {
    ArrowRight: (_, extend, from) => moveTo(from + 1, extend),
    ArrowLeft: (_, extend, from) => moveTo(Math.max(from - 1, 0), extend),
    ArrowDown: (_, extend, from) => moveTo(from < 0 ? 0 : from + columns, extend),
    ArrowUp: (_, extend, from) => moveTo(Math.max(from - columns, 0), extend),
    Home: (_, extend) => moveTo(0, extend),
    End: (_, extend) => moveTo(keys.length - 1, extend),
    ' ': () => activeKey !== null && (selection.toggle(activeKey), true),
    Enter: () => {
      const item = activeIndex >= 0 ? items[activeIndex] : undefined;
      if (!item) return false;
      onOpen(item);
      return true;
    },
    Escape: () => selected.size > 0 && (selection.clear(), true),
    ContextMenu: openMenu,
    F10: (event) => event.shiftKey && openMenu(),
    a: (event) => (event.ctrlKey || event.metaKey) && (selection.selectAll(keys), true),
  };

  const onKeyDown = (event: TargetedKeyboardEvent<HTMLDivElement>) => {
    const handler = keyHandlers[event.key];
    if (!handler || !keys.length) return;
    if (handler(event, event.shiftKey, activeIndex) !== false) event.preventDefault();
  };

  const tileFor = (index: number) => {
    const item = items[index];
    const key = keys[index];
    if (item === undefined || key === undefined) return null;
    const isSelected = selected.has(key);
    const state: RowState = {
      index,
      active: key === activeKey,
      selected: isSelected,
      toggle: (event) => (event.shiftKey ? selection.extendTo(key, keys) : selection.toggle(key)),
    };
    return (
      <div
        key={key}
        id={`${baseId}-${index}`}
        role="option"
        data-key={key}
        aria-selected={isSelected}
        aria-setsize={items.length}
        aria-posinset={index + 1}
        class={`files-grid-cell${key === activeKey ? ' files-grid-active' : ''}`}
        style={{ width: `${tile}px` }}
        {...tileProps?.(item)}
        onClick={(event) => {
          if (pressed.current) {
            pressed.current = false;
            return;
          }
          const plain = !event.shiftKey && !event.ctrlKey && !event.metaKey;
          if (tapToggles && plain) {
            selection.toggle(key);
            return;
          }
          selection.click(key, event, keys);
          if (openOnClick && plain) onOpen(item);
        }}
        onDblClick={() => onOpen(item)}
        onContextMenu={(event) => {
          event.preventDefault();
          onContextMenu(item, { x: event.clientX, y: event.clientY });
        }}
        onPointerDown={(event) => {
          if (event.pointerType === 'mouse') return;
          const point = { x: event.clientX, y: event.clientY };
          press.current = setTimeout(() => {
            pressed.current = true;
            navigator.vibrate?.(10);
            onContextMenu(item, point);
          }, LONG_PRESS_MS);
        }}
        onPointerMove={() => clearTimeout(press.current)}
        onPointerUp={() => clearTimeout(press.current)}
        onPointerCancel={() => clearTimeout(press.current)}
      >
        {render(item, state)}
      </div>
    );
  };

  return (
    <div
      ref={scroller}
      class={['files-grid', props.class].filter(Boolean).join(' ')}
      role="listbox"
      aria-label={label}
      aria-multiselectable="true"
      aria-activedescendant={activeIndex >= 0 ? `${baseId}-${activeIndex}` : undefined}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onFocus={() => {
        if (activeKey === null && keys[0] !== undefined) selection.setActive(keys[0]);
      }}
    >
      <div class="files-grid-inner" style={{ height: `${virtualizer.getTotalSize()}px` }}>
        {width > 0
          ? virtualizer.getVirtualItems().map((row) => (
              <div key={row.key} class="files-grid-row" style={{ transform: `translateY(${row.start}px)`, height: `${rowHeight}px`, gap: `${GAP}px` }}>
                {Array.from({ length: columns }, (_, column) => tileFor(row.index * columns + column))}
              </div>
            ))
          : null}
      </div>
    </div>
  );
}
