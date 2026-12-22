// Keeping your place when a live update adds rows above it: note the first
// row in view and its offset, then scroll so it sits there again.

export interface ScrollAnchor {
  readonly id: string;
  readonly offset: number;
}

const ROW = '[data-id]';

/** The first row showing in `box`, or null at the top (new rows may then come into view). */
export function captureAnchor(box: HTMLElement | null): ScrollAnchor | null {
  if (!box || box.scrollTop <= 0) return null;
  const top = box.getBoundingClientRect().top;
  for (const row of box.querySelectorAll<HTMLElement>(ROW)) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom > top && row.dataset['id']) return { id: row.dataset['id'], offset: rect.top - top };
  }
  return null;
}

export function restoreAnchor(box: HTMLElement | null, anchor: ScrollAnchor | null): void {
  if (!box || !anchor) return;
  const row = [...box.querySelectorAll<HTMLElement>(ROW)].find((one) => one.dataset['id'] === anchor.id);
  if (!row) return;
  const moved = row.getBoundingClientRect().top - box.getBoundingClientRect().top - anchor.offset;
  if (moved) box.scrollTop += moved;
}
