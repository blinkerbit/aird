// Screen sizes and the list/detail layout every section uses.
//
//   phone   (< 640px)   one pane at a time: the list, or the open item over it
//   tablet  (640–1023)  list | item; the aside (folders, filters) is a sheet
//   desktop (≥ 1024)    aside | list | item
//
// The list stays mounted while an item is open on a phone, so going back keeps
// its scroll position and selection.
import { createContext, type ComponentChildren } from 'preact';
import { useContext } from 'preact/hooks';
import { useBreakpoint, type Breakpoint } from './breakpoint';
import { t } from '@lib/i18n';
import { cx } from '../cx';
import { Dialog } from '../dialog';
import { clampPane, PANE_LIMITS, resetPaneWidth, setPaneWidth, widthsFor, type PaneName, type PaneWidths } from './widths';

export { BreakpointScope, breakpoint, breakpointForWidth, useBreakpoint, type Breakpoint } from './breakpoint';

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
  /** Already translated: name a detail pane that can be scrolled with the keyboard, even without focusable children. */
  detailLabel?: string;
  /** In the item pane while nothing is open (tablets and desktops). */
  empty?: ComponentChildren;
  class?: string;
  /** Whose saved widths to use; default: the section around it (PanesScope). */
  scope?: string;
}

const noop = () => undefined;

/** Which section's saved pane widths a Panes uses (the shell sets it per tile; a Panes may name its own). */
export const PanesScope = createContext('');

const ASIDE_SHARE = 0.25;
const LIST_SHARE_2 = 0.6;
const LIST_SHARE_3 = 0.35;
const USUAL: Readonly<Record<PaneName, number>> = { aside: 240, list: 320 };
const STEP_PX = 16;

interface GutterSpec {
  readonly which: PaneName;
  readonly column: number;
  /** The most of the panes' width this pane may take. */
  readonly share: number;
}

function paneTrack(saved: number | undefined, share: number, usual: string): string {
  return saved === undefined ? usual : `min(${saved}px, ${Math.round(share * 100)}%)`;
}

function paneColumns(size: Breakpoint, asideColumn: boolean, widths: PaneWidths): string | undefined {
  if (asideColumn) return `${paneTrack(widths.aside, ASIDE_SHARE, '15rem')} ${paneTrack(widths.list, LIST_SHARE_3, 'minmax(18rem, 26rem)')} minmax(0, 1fr)`;
  if (size !== 'phone') return `${paneTrack(widths.list, LIST_SHARE_2, 'minmax(16rem, 24rem)')} minmax(0, 1fr)`;
  return undefined;
}

function widthOf(handle: HTMLElement, which: PaneName): { readonly start: number; readonly room: number } {
  const parent = handle.parentElement;
  const pane = parent?.querySelector<HTMLElement>(`:scope > .kit-panes-${which}`);
  return { start: pane?.getBoundingClientRect().width || USUAL[which], room: parent?.getBoundingClientRect().width ?? 0 };
}

function fitted(which: PaneName, px: number, room: number, share: number): number {
  const capped = room > 0 ? Math.min(px, room * share) : px;
  return clampPane(which, capped);
}

function dragPane(event: { currentTarget: EventTarget | null; clientX: number; pointerId: number; preventDefault(): void }, scope: string, spec: GutterSpec): void {
  const handle = event.currentTarget;
  if (!(handle instanceof HTMLElement)) return;
  event.preventDefault();
  const startX = event.clientX;
  const { start, room } = widthOf(handle, spec.which);
  const rtl = getComputedStyle(handle).direction === 'rtl';
  if (typeof handle.setPointerCapture === 'function') handle.setPointerCapture(event.pointerId);
  handle.setAttribute('data-active', '');
  const apply = (clientX: number, persist: boolean) => {
    const dx = (clientX - startX) * (rtl ? -1 : 1);
    setPaneWidth(scope, spec.which, fitted(spec.which, start + dx, room, spec.share), persist);
  };
  const move = (ev: PointerEvent) => apply(ev.clientX, false);
  const up = (ev: PointerEvent) => {
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', up);
    handle.removeEventListener('pointercancel', up);
    handle.removeAttribute('data-active');
    apply(ev.clientX, true);
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', up);
  handle.addEventListener('pointercancel', up);
}

function nudgePane(event: KeyboardEvent, scope: string, spec: GutterSpec): void {
  const handle = event.currentTarget;
  if (!(handle instanceof HTMLElement)) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    resetPaneWidth(scope, spec.which);
    return;
  }
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  const rtl = getComputedStyle(handle).direction === 'rtl';
  const grow = (event.key === 'ArrowRight') !== rtl;
  const { start, room } = widthOf(handle, spec.which);
  setPaneWidth(scope, spec.which, fitted(spec.which, start + (grow ? STEP_PX : -STEP_PX), room, spec.share));
}

function Gutter({ scope, spec, saved }: Readonly<{ scope: string; spec: GutterSpec; saved: number | undefined }>) {
  const [min, max] = PANE_LIMITS[spec.which];
  return (
    <div
      class="kit-panes-gutter"
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t(spec.which === 'aside' ? 'core.layout.resizeAside' : 'core.layout.resizeList')}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={saved ?? USUAL[spec.which]}
      style={{ gridColumn: String(spec.column), gridRow: '1' }}
      onPointerDown={(event) => dragPane(event, scope, spec)}
      onKeyDown={(event) => nudgePane(event, scope, spec)}
      onDblClick={() => resetPaneWidth(scope, spec.which)}
    />
  );
}

function at(column: number | null): Record<string, string> | undefined {
  return column === null ? undefined : { gridColumn: String(column), gridRow: '1' };
}

function AsideColumn({ aside, scope, saved }: Readonly<{ aside: ComponentChildren; scope: string; saved: number | undefined }>) {
  return (
    <>
      <div class="kit-panes-aside" style={at(1)}>
        {aside}
      </div>
      <Gutter scope={scope} saved={saved} spec={{ which: 'aside', column: 1, share: ASIDE_SHARE }} />
    </>
  );
}

function DetailColumn({ column, label, children }: Readonly<{ column: number | null; label?: string; children: ComponentChildren }>) {
  return (
    <div
      class="kit-panes-detail"
      style={at(column)}
      tabIndex={label ? 0 : undefined}
      role={label ? 'group' : undefined}
      aria-label={label || undefined}
    >
      {children}
    </div>
  );
}

/** A data attribute that is there or not. */
function flag(on: boolean): '' | undefined {
  return on ? '' : undefined;
}

function present(node: ComponentChildren | null | undefined): boolean {
  return node !== null && node !== undefined;
}

export function Panes({ aside, asideLabel = '', asideOpen = false, onAsideClose = noop, list, detail, detailLabel, empty, scope, class: className }: Readonly<PanesProps>) {
  const size = useBreakpoint();
  const inherited = useContext(PanesScope);
  const key = scope ?? inherited;
  const asideColumn = size === 'desktop' && present(aside);
  const open = present(detail);
  const split = size !== 'phone';
  const listHidden = !split && open;
  const widths = widthsFor(key);
  const columns = paneColumns(size, asideColumn, widths);
  const listColumn = asideColumn ? 2 : 1;
  const listSpec: GutterSpec = { which: 'list', column: listColumn, share: asideColumn ? LIST_SHARE_3 : LIST_SHARE_2 };
  return (
    <div class={cx('kit-panes', className)} data-layout={size} data-aside={flag(asideColumn)} data-detail={flag(open)} style={columns && { gridTemplateColumns: columns }}>
      {asideColumn ? <AsideColumn aside={aside} scope={key} saved={widths.aside} /> : null}
      <div class="kit-panes-list" style={at(split ? listColumn : null)} inert={listHidden} aria-hidden={listHidden ? 'true' : undefined}>
        {list}
      </div>
      {split ? <Gutter scope={key} saved={widths.list} spec={listSpec} /> : null}
      {split || open ? (
        <DetailColumn column={split ? listColumn + 1 : null} label={detailLabel}>
          {open ? detail : empty}
        </DetailColumn>
      ) : null}
      {aside && !asideColumn ? (
        <Dialog open={asideOpen} onClose={onAsideClose} title={asideLabel} variant="sheet" size="sm">
          {aside}
        </Dialog>
      ) : null}
    </div>
  );
}
