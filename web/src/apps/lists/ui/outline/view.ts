// What the outline shows, apart from the lines' own data: folds on this
// device, the line a link points at, and where a dragged line would land.
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ItemRecord, Row } from '../../data/model';
import { branchEnd } from '../../data/model';
import type { Caret, EditorContext } from './edits';

export const INDENT_PX = 24;
/** From the outline's left edge to the text of a top-level line. */
export const GUTTER_PX = 40;
const FLASH_MS = 2400;

/** The lines with this device's folds: its own (for people who can't change the list), and parents opened for a link. */
export function withFolds(items: readonly ItemRecord[], editable: boolean, localFold: ReadonlySet<string>, revealed: ReadonlySet<string>): ItemRecord[] {
  return items.map((item) => {
    let folded = item.collapsed;
    if (!editable && localFold.has(item.id)) folded = !folded;
    if (folded && revealed.has(item.id)) folded = false;
    return folded === item.collapsed ? item : { ...item, collapsed: folded };
  });
}

/** The ids of a line's parents, or null when it isn't there. */
export function parentsOf(items: readonly ItemRecord[], id: string): string[] | null {
  const index = items.findIndex((item) => item.id === id);
  if (index < 0) return null;
  const parents: string[] = [];
  let depth = items[index]?.depth ?? 0;
  for (let at = index - 1; at >= 0 && depth > 0; at -= 1) {
    const above = items[at];
    if (above && above.depth < depth) {
      parents.push(above.id);
      depth = above.depth;
    }
  }
  return parents;
}

/** A linked line (?note=): open its parents on this device, scroll to it once and mark it for a moment. */
export function useReveal(target: string | null, items: readonly ItemRecord[], rowOf: (id: string) => HTMLElement | undefined): { readonly revealed: ReadonlySet<string>; readonly flash: string | null } {
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(new Set());
  const [flash, setFlash] = useState<string | null>(null);
  const shown = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!target || shown.current === target) return;
    const parents = parentsOf(items, target);
    if (!parents) return;
    if (parents.some((id) => !revealed.has(id))) {
      setRevealed(new Set([...revealed, ...parents]));
      return;
    }
    const row = rowOf(target);
    if (!row) return;
    shown.current = target;
    row.scrollIntoView({ block: 'center' });
    setFlash(target);
    setTimeout(() => setFlash((current) => (current === target ? null : current)), FLASH_MS);
  }, [target, items, revealed]);
  return { revealed, flash };
}

/** Where a dragged line would land: after item `target` (-1: first) at `depth`, with the marker `top` px down. */
export interface DropSpot {
  readonly id: string;
  readonly target: number;
  readonly depth: number;
  readonly top: number;
}

export function dropSpot(ctx: EditorContext, row: Row, outline: HTMLElement, rowOf: (id: string) => HTMLElement | undefined, x: number, y: number): DropSpot {
  const box = outline.getBoundingClientRect();
  let target = -1;
  let top = 0;
  for (const candidate of ctx.rows) {
    const rect = rowOf(candidate.item.id)?.getBoundingClientRect();
    if (!rect || y <= rect.top + rect.height / 2) continue;
    // Below a folded line (or the dragged one) means after its whole branch.
    target = candidate.item.collapsed || candidate.index === row.index ? branchEnd(ctx.items, candidate.index) - 1 : candidate.index;
    top = rect.bottom - box.top;
  }
  return { id: row.item.id, target, depth: Math.max(0, Math.round((x - box.left - GUTTER_PX) / INDENT_PX)), top };
}

// Browsers that size a field to its text themselves (CSS field-sizing) need no help.
const SIZES_ITSELF = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content');

/** Grow a line's field to its text. */
export function fit(element: HTMLTextAreaElement | null): void {
  if (!element || SIZES_ITSELF) return;
  element.style.height = 'auto';
  element.style.height = `${element.scrollHeight}px`;
}

export function placeCaret(element: HTMLTextAreaElement, at: Caret): void {
  element.focus();
  const end = element.value.length;
  let spot = Math.min(typeof at === 'number' ? at : end, end);
  if (at === 'start') spot = 0;
  element.setSelectionRange(spot, spot);
}
