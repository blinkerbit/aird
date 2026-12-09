// Selection for lists and grids: an active row (the keyboard cursor), a set of
// selected rows, and an anchor for Shift ranges. Gmail-like rules: a plain
// click moves the cursor and selects that row alone; Ctrl/⌘ toggles one row;
// Shift adds the range from the anchor to the rows picked before it.
//
// The anchor is the last row clicked, toggled or moved to with a plain arrow
// key. Repeated Shift presses resize the one range around that anchor, so
// Shift+Down twice then Shift+Up leaves two rows, not three.
import { batch, computed, signal, type ReadonlySignal } from '@preact/signals';

export interface Selection {
  readonly mode: 'single' | 'multi';
  readonly selected: ReadonlySignal<ReadonlySet<string>>;
  readonly active: ReadonlySignal<string | null>;
  readonly count: ReadonlySignal<number>;
  isSelected(key: string): boolean;
  setActive(key: string | null): void;
  /** Select exactly this row and move the cursor and anchor to it. */
  only(key: string): void;
  toggle(key: string): void;
  /** Select the range from the anchor to `key`, in `order`, on top of what was selected when the anchor was set. */
  extendTo(key: string, order: readonly string[]): void;
  selectAll(keys: readonly string[]): void;
  clear(): void;
  /** Drop selected keys that are no longer present (after a reload). */
  retain(keys: readonly string[]): void;
  /** Apply a click with its modifier keys. */
  click(key: string, modifiers: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }, order: readonly string[]): void;
}

export function createSelection(mode: 'single' | 'multi' = 'multi'): Selection {
  const selected = signal<ReadonlySet<string>>(new Set());
  const active = signal<string | null>(null);
  let anchor: string | null = null;
  /** What was selected when the anchor was set; a Shift range adds to it. */
  let base: ReadonlySet<string> = new Set();

  const setAnchor = (key: string | null) => {
    anchor = key;
    base = selected.value;
  };

  const only = (key: string) =>
    batch(() => {
      anchor = key;
      base = new Set();
      selected.value = new Set([key]);
      active.value = key;
    });

  const extendTo = (key: string, order: readonly string[]) => {
    if (mode === 'single') {
      only(key);
      return;
    }
    const from = order.indexOf(anchor ?? key);
    const to = order.indexOf(key);
    if (from < 0 || to < 0) {
      only(key);
      return;
    }
    const [start, end] = from < to ? [from, to] : [to, from];
    batch(() => {
      selected.value = new Set([...base, ...order.slice(start, end + 1)]);
      active.value = key;
    });
  };

  const toggle = (key: string) => {
    if (mode === 'single') {
      if (selected.value.has(key)) selected.value = new Set();
      else only(key);
      return;
    }
    const next = new Set(selected.value);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    batch(() => {
      selected.value = next;
      active.value = key;
      setAnchor(key);
    });
  };

  return {
    mode,
    selected,
    active,
    count: computed(() => selected.value.size),
    isSelected: (key) => selected.value.has(key),
    setActive(key) {
      active.value = key;
      setAnchor(key);
    },
    only,
    toggle,
    extendTo,
    selectAll(keys) {
      if (mode === 'single') return;
      selected.value = new Set(keys);
      base = selected.value;
    },
    clear() {
      selected.value = new Set();
      setAnchor(active.value);
    },
    retain(keys) {
      const present = new Set(keys);
      const kept = [...selected.value].filter((key) => present.has(key));
      batch(() => {
        if (kept.length !== selected.value.size) selected.value = new Set(kept);
        if (active.value && !present.has(active.value)) active.value = null;
      });
    },
    click(key, modifiers, order) {
      if (modifiers.shiftKey) extendTo(key, order);
      else if (modifiers.ctrlKey || modifiers.metaKey) toggle(key);
      else only(key);
    },
  };
}
