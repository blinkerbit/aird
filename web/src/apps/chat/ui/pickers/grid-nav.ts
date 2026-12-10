// Arrow-key movement through items laid out in rows `cols` wide (a list is a
// grid one wide), shared by the pickers. Home and End go to the ends of the
// row (of a list: its ends), Ctrl+Home and Ctrl+End to the first and last
// item, and the Page keys jump four rows.

/** gridMove's answer for ArrowUp on the first row: focus what sits above the grid. */
export const ABOVE = -1;
const PAGE_ROWS = 4;

function moveDown(at: number, count: number, width: number): number {
  if (at + width < count) return at + width;
  const lastRowStart = count - 1 - ((count - 1) % width);
  return at < lastRowStart ? count - 1 : at;
}

/** The index `key` moves to from `index`, ABOVE to leave upwards, or null for keys a grid ignores. */
export function gridMove(key: string, index: number, count: number, cols: number, ctrl = false): number | null {
  if (count <= 0) return null;
  const width = Math.max(1, Math.floor(cols));
  const at = Math.min(Math.max(index, 0), count - 1);
  const rowStart = at - (at % width);
  // In a list (one wide) Home and End go to its ends.
  const ends = ctrl || width === 1;
  switch (key) {
    case 'ArrowRight':
      return Math.min(at + 1, count - 1);
    case 'ArrowLeft':
      return Math.max(at - 1, 0);
    case 'ArrowDown':
      return moveDown(at, count, width);
    case 'ArrowUp':
      return at < width ? ABOVE : at - width;
    case 'Home':
      return ends ? 0 : rowStart;
    case 'End':
      return ends ? count - 1 : Math.min(rowStart + width - 1, count - 1);
    case 'PageDown':
      return Math.min(at + width * PAGE_ROWS, count - 1);
    case 'PageUp':
      return Math.max(at - width * PAGE_ROWS, 0);
    default:
      return null;
  }
}

/** True on a mouse or trackpad, where focusing a search box won't pop up an on-screen keyboard. */
export function finePointer(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(pointer: fine)').matches;
}

/** A key that types a character (no Ctrl, Alt or Meta), so a picker can pass it to its search box. */
export function isTypingKey(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey'>): boolean {
  return event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey;
}

/** The data-index of the item an event happened in, or -1. */
export function itemIndex(target: EventTarget | null): number {
  const item = target instanceof Element ? target.closest<HTMLElement>('[data-index]') : null;
  const value = Number(item?.dataset.index ?? Number.NaN);
  return Number.isInteger(value) ? value : -1;
}

/** Add a typed character to the end of a search box and move there (the picker's type-to-search). */
export function typeInto(input: HTMLInputElement | null, char: string, setQuery: (query: string) => void): void {
  if (!input) return;
  const next = input.value + char;
  input.value = next;
  input.focus();
  input.setSelectionRange(next.length, next.length);
  setQuery(next);
}
