// Widths of the aside and the list inside a section, dragged by the person.
// Remembered on this device per section, separate from how the tiles are
// arranged. Nothing saved: the panes keep their usual sizes.
import { signal } from '@preact/signals';
import { readStored, writeStored } from '@lib/storage';

const KEY = 'shell.panes';

export type PaneName = 'aside' | 'list';

export interface PaneWidths {
  readonly aside?: number;
  readonly list?: number;
}

/** Smallest and largest width of each pane, in pixels (16–40rem and 12–24rem). */
export const PANE_LIMITS: Readonly<Record<PaneName, readonly [number, number]>> = {
  list: [256, 640],
  aside: [192, 384],
};

export function clampPane(which: PaneName, px: number): number {
  const [min, max] = PANE_LIMITS[which];
  return Math.round(Math.min(max, Math.max(min, px)));
}

function readOne(value: unknown): PaneWidths {
  if (!value || typeof value !== 'object') return {};
  const rec = value as Record<string, unknown>;
  const out: { aside?: number; list?: number } = {};
  for (const which of ['aside', 'list'] as const) {
    const px = rec[which];
    if (typeof px === 'number' && Number.isFinite(px)) out[which] = clampPane(which, px);
  }
  return out;
}

function read(): ReadonlyMap<string, PaneWidths> {
  const raw = readStored<unknown>(KEY);
  const map = new Map<string, PaneWidths>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return map;
  for (const [scope, value] of Object.entries(raw as Record<string, unknown>)) {
    const widths = readOne(value);
    if (widths.aside !== undefined || widths.list !== undefined) map.set(scope, widths);
  }
  return map;
}

/** Saved widths by scope (the section's id). */
export const paneWidths = signal<ReadonlyMap<string, PaneWidths>>(read());

function save(map: ReadonlyMap<string, PaneWidths>): void {
  writeStored(KEY, Object.fromEntries(map));
}

export function widthsFor(scope: string): PaneWidths {
  return paneWidths.value.get(scope) ?? {};
}

/** Set one pane's width in a scope; `persist` false while dragging. */
export function setPaneWidth(scope: string, which: PaneName, px: number, persist = true): void {
  const next = new Map(paneWidths.value);
  next.set(scope, { ...next.get(scope), [which]: clampPane(which, px) });
  paneWidths.value = next;
  if (persist) save(next);
}

/** Back to the usual width (double-click, Enter). */
export function resetPaneWidth(scope: string, which: PaneName): void {
  const current = paneWidths.value.get(scope);
  if (!current || current[which] === undefined) return;
  const next = new Map(paneWidths.value);
  const rest: { aside?: number; list?: number } = { ...current };
  delete rest[which];
  if (rest.aside === undefined && rest.list === undefined) next.delete(scope);
  else next.set(scope, rest);
  paneWidths.value = next;
  save(next);
}

/** Read the device's widths again (tests; another tab). */
export function reloadPaneWidths(): void {
  paneWidths.value = read();
}
