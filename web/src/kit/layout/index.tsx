// Screen sizes and the list/detail layout every section uses.
//
//   phone   (< 640px)   one pane at a time: the list, or the open item over it
//   tablet  (640–1023)  list | item; the aside (folders, filters) is a sheet
//   desktop (≥ 1024)    aside | list | item
//
// The list stays mounted while an item is open on a phone, so going back keeps
// its scroll position and selection.
import { signal } from '@preact/signals';
import type { ReadonlySignal, Signal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { cx } from '../cx';
import { Dialog } from '../dialog';

export type Breakpoint = 'phone' | 'tablet' | 'desktop';

const TABLET = '(min-width: 640px)';
const DESKTOP = '(min-width: 1024px)';

let current: Signal<Breakpoint> | null = null;

function matches(query: string): boolean {
  return typeof globalThis.matchMedia === 'function' && globalThis.matchMedia(query).matches;
}

function compute(): Breakpoint {
  if (typeof globalThis.matchMedia !== 'function') return 'desktop';
  if (matches(DESKTOP)) return 'desktop';
  return matches(TABLET) ? 'tablet' : 'phone';
}

/** The screen size, kept current as the window changes. */
export function breakpoint(): ReadonlySignal<Breakpoint> {
  if (!current) {
    const size = signal<Breakpoint>(compute());
    current = size;
    if (typeof globalThis.matchMedia === 'function') {
      for (const query of [TABLET, DESKTOP]) {
        globalThis.matchMedia(query).addEventListener('change', () => {
          size.value = compute();
        });
      }
    }
  }
  return current;
}

export function useBreakpoint(): Breakpoint {
  return breakpoint().value;
}

export interface PanesProps {
  /** Folders, filters, saved searches: a column on desktops, a sheet elsewhere. */
  aside?: ComponentChildren;
  /** Already translated: the sheet's title. */
  asideLabel?: string;
  /** Phones and tablets: show the aside sheet. */
  asideOpen?: boolean;
  onAsideClose?: () => void;
  list: ComponentChildren;
  /** The open item, or null. */
  detail: ComponentChildren | null;
  /** In the item pane while nothing is open (tablets and desktops). */
  empty?: ComponentChildren;
  class?: string;
}

const noop = () => undefined;

export function Panes({ aside, asideLabel = '', asideOpen = false, onAsideClose = noop, list, detail, empty, class: className }: Readonly<PanesProps>) {
  const size = useBreakpoint();
  const asideColumn = size === 'desktop' && aside !== undefined && aside !== null;
  const open = detail !== null && detail !== undefined;
  const listHidden = size === 'phone' && open;
  return (
    <div class={cx('kit-panes', className)} data-layout={size} data-aside={asideColumn ? '' : undefined} data-detail={open ? '' : undefined}>
      {asideColumn ? <div class="kit-panes-aside">{aside}</div> : null}
      <div class="kit-panes-list" inert={listHidden} aria-hidden={listHidden ? 'true' : undefined}>
        {list}
      </div>
      {size !== 'phone' || open ? <div class="kit-panes-detail">{open ? detail : empty}</div> : null}
      {aside && !asideColumn ? (
        <Dialog open={asideOpen} onClose={onAsideClose} title={asideLabel} variant="sheet" size="sm">
          {aside}
        </Dialog>
      ) : null}
    </div>
  );
}
