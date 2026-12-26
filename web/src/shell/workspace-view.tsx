// The wide-screen tree: each tile is a section, with a grip, a menu and a
// close button. Shared borders resize that split only.
//
// Tiles are drawn as one flat list keyed by tile id and placed by position,
// so splitting, closing or moving a tile never remounts another tile's screen
// (its scroll, open thread and unsent text stay).
import { Component, type ComponentChildren, type ComponentType } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { RouteDef, RouteProps } from '@contracts/section';
import { Button, IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { BreakpointScope, PanesScope, breakpointForWidth } from '@kit/layout';
import { MenuButton } from '@kit/menu';
import { EmptyState, ErrorState, Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { beginDrag, dragGesture, endDrag } from './drag';
import { TileContext, sections } from './state';
import {
  closeTile,
  dropOn,
  dropOnEmpty,
  duplicateTile,
  focusedTile,
  leaves,
  maximised,
  noteAddress,
  noteFocus,
  notePress,
  placeTiles,
  resizeSplit,
  resolvePath,
  restoreTiles,
  splitTile,
  toggleMaximise,
  workspace,
  type Box,
  type Edge,
  type GutterBox,
  type Leaf,
} from './workspace';

/** Space between tiles; the gutter's grab reaches past it into both tiles. */
const GAP_PX = 6;
const NUDGE = 0.05;

const screens = new Map<RouteDef['load'], ComponentType<RouteProps>>();

function titleOf(sectionId: string): string {
  const section = sections.value.find((item) => item.id === sectionId);
  return section ? t(section.title) : sectionId;
}

type ScreenProps = Readonly<{ load: RouteDef['load']; params: Readonly<Record<string, string>>; query: Readonly<Record<string, string>>; live: boolean }>;

function LazyScreen({ load, params, query, live }: ScreenProps) {
  const [Comp, setComp] = useState<ComponentType<RouteProps> | null>(() => screens.get(load) ?? null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const cached = screens.get(load);
    if (cached) {
      setComp(() => cached);
      return;
    }
    let current = true;
    setFailed(false);
    load().then(
      (mod) => {
        screens.set(load, mod.default);
        if (current) setComp(() => mod.default);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [load, attempt]);
  if (failed && !Comp) return <ErrorState title={t('core.shell.workspace.loadFailed')} body={t('core.shell.reload')} onRetry={() => setAttempt((n) => n + 1)} />;
  if (!Comp) return <Spinner label={t('core.shell.loading')} />;
  const Screen = Comp as ComponentType<RouteProps & { live?: boolean }>;
  return <Screen params={params} query={query} live={live} />;
}

/** A screen that crashes shows a card in its own tile; the other tiles carry on. */
class TileBoundary extends Component<{ children: ComponentChildren }, { failed: boolean; round: number }> {
  override state = { failed: false, round: 0 };
  override componentDidCatch(error: unknown) {
    console.error(error);
    this.setState({ failed: true });
  }
  override render() {
    if (!this.state.failed) return <div class="workspace-screen" key={this.state.round}>{this.props.children}</div>;
    return (
      <div class="workspace-error">
        <ErrorState title={t('core.shell.workspace.crashed')} />
        <Button variant="soft" size="sm" icon="refresh" onClick={() => this.setState((state) => ({ failed: false, round: state.round + 1 }))}>
          {t('core.shell.workspace.reload')}
        </Button>
      </div>
    );
  }
}

interface DragLike {
  preventDefault(): void;
  stopPropagation(): void;
  currentTarget: EventTarget | null;
  relatedTarget?: EventTarget | null;
}

function Zones({ tileId }: Readonly<{ tileId: string }>) {
  const gesture = dragGesture.value;
  const [hot, setHot] = useState<Edge | null>(null);
  useEffect(() => {
    if (!gesture) setHot(null);
  }, [gesture]);
  if (gesture?.kind !== 'section') return null;
  const edges: readonly Edge[] = ['left', 'right', 'top', 'bottom', 'center'];
  const over = (edge: Edge) => (event: DragLike) => {
    event.preventDefault();
    event.stopPropagation();
    if (hot !== edge) setHot(edge);
  };
  const leave = (edge: Edge) => () => {
    setHot((now) => (now === edge ? null : now));
  };
  return (
    <div class="workspace-zones">
      {edges.map((edge) => (
        <div
          key={edge}
          class={`workspace-zone workspace-zone-${edge}`}
          data-hot={hot === edge ? '' : undefined}
          onDragOver={over(edge)}
          onDragEnter={over(edge)}
          onDragLeave={leave(edge)}
          onDrop={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setHot(null);
            dropOn(tileId, edge, { section: gesture.section, tileId: gesture.tileId });
            endDrag();
          }}
        />
      ))}
    </div>
  );
}

function onReferenceOver(event: DragLike): void {
  const gesture = dragGesture.value;
  if (!gesture || gesture.kind === 'section') return;
  event.preventDefault();
}

function onReferenceDrop(section: string, event: DragLike): void {
  const gesture = dragGesture.value;
  if (!gesture || gesture.kind === 'section') return;
  event.preventDefault();
  const tile = event.currentTarget;
  if (!(tile instanceof HTMLElement)) return;
  if (section === 'chat' && !tile.querySelector('.chat-composer')) toast({ message: t('chat.composer.needOpen') });
  else if (section === 'mail' && !tile.querySelector('.mail-composer')) toast({ message: t('mail.compose.needDraft') });
}

function place(box: Box | undefined): Record<string, string> | undefined {
  if (!box) return undefined;
  return { insetInlineStart: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` };
}

/** The bar's buttons act on their tile without focusing it (a press would move focus first). */
function keepFocus(event: { preventDefault(): void }): void {
  event.preventDefault();
}

function TileBar({ leaf, title, alone }: Readonly<{ leaf: Leaf; title: string; alone: boolean }>) {
  return (
    <header
      class="workspace-bar"
      onDblClick={(event) => {
        if (event.target instanceof Element && event.target.closest('button')) return;
        toggleMaximise(leaf.id);
      }}
    >
      <button
        type="button"
        class="workspace-grip"
        draggable
        aria-label={t('core.shell.workspace.move')}
        title={t('core.shell.workspace.move')}
        onDragStart={(event) => beginDrag({ kind: 'section', section: leaf.section, tileId: leaf.id }, event)}
        onDragEnd={() => endDrag()}
      >
        <Icon name="grip" size={16} />
      </button>
      <span class="workspace-title" title={title}>
        {title}
      </span>
      <span class="workspace-control" data-tile-control="">
        <MenuButton
          label={t('core.shell.workspace.menu')}
          size="sm"
          entries={[
            { id: 'right', label: t('core.shell.workspace.splitRight'), icon: 'columns-2', run: () => splitTile(leaf.id, 'right') },
            { id: 'down', label: t('core.shell.workspace.splitDown'), icon: 'rows-2', run: () => splitTile(leaf.id, 'bottom') },
            { id: 'dup', label: t('core.shell.workspace.duplicate'), icon: 'copy', run: () => duplicateTile(leaf.id) },
            alone
              ? { id: 'restore', label: t('core.shell.workspace.restore'), icon: 'minimize', run: () => restoreTiles() }
              : { id: 'max', label: t('core.shell.workspace.maximise'), icon: 'maximize', run: () => toggleMaximise(leaf.id) },
          ]}
        />
      </span>
      <span class="workspace-control" data-tile-control="" onMouseDown={keepFocus} onPointerDown={keepFocus}>
        <IconButton icon="x" label={t('core.shell.workspace.close')} size="sm" onClick={() => closeTile(leaf.id)} />
      </span>
    </header>
  );
}

function LeafView({ leaf, box, hidden, alone, number }: Readonly<{ leaf: Leaf; box: Box | undefined; hidden: boolean; alone: boolean; number: number }>) {
  const focused = focusedTile.value === leaf.id;
  const resolved = resolvePath(leaf.path);
  const title = titleOf(leaf.section);
  // Unknown size (before the first measure, in tests): screens use the window's.
  const size = box && box.w > 0 ? breakpointForWidth(box.w) : null;
  return (
    <section
      class="workspace-tile"
      data-tile={leaf.id}
      data-focused={focused ? '' : undefined}
      data-alone={alone ? '' : undefined}
      hidden={hidden}
      inert={hidden}
      aria-label={t('core.shell.workspace.tileLabel', { title, number })}
      style={place(box)}
      onPointerDownCapture={(event) => notePress(event.target)}
    >
      <TileBar leaf={leaf} title={title} alone={alone} />
      <div class="workspace-tile-body" onDragOver={onReferenceOver} onDrop={(event) => onReferenceDrop(leaf.section, event)}>
        <TileContext.Provider value={leaf.id}>
          <BreakpointScope.Provider value={size}>
            <PanesScope.Provider value={leaf.section}>
              <TileBoundary>
                {resolved ? <LazyScreen load={resolved.load} params={resolved.params} query={resolved.query} live={focused} /> : <EmptyState icon="circle-help" title={t('core.shell.notFound')} />}
              </TileBoundary>
            </PanesScope.Provider>
          </BreakpointScope.Provider>
        </TileContext.Provider>
      </div>
      <Zones tileId={leaf.id} />
    </section>
  );
}

function rtlOf(el: Element): boolean {
  return getComputedStyle(el).direction === 'rtl';
}

function startResize(gutter: GutterBox, event: { currentTarget: EventTarget | null; pointerId: number; preventDefault(): void }): void {
  const handle = event.currentTarget;
  if (!(handle instanceof HTMLElement)) return;
  const area = handle.parentElement;
  if (!area) return;
  event.preventDefault();
  const rect = area.getBoundingClientRect();
  const row = gutter.split.axis === 'row';
  const rtl = row && rtlOf(area);
  if (typeof handle.setPointerCapture === 'function') handle.setPointerCapture(event.pointerId);
  handle.setAttribute('data-active', '');
  const ratio = (ev: PointerEvent) => {
    if (!gutter.avail) return gutter.split.ratio;
    if (!row) return (ev.clientY - rect.top - gutter.start - GAP_PX / 2) / gutter.avail;
    const along = rtl ? rect.right - ev.clientX : ev.clientX - rect.left;
    return (along - gutter.start - GAP_PX / 2) / gutter.avail;
  };
  const move = (ev: PointerEvent) => resizeSplit(gutter.split.id, ratio(ev), false, gutter.avail);
  const up = (ev: PointerEvent) => {
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', up);
    handle.removeEventListener('pointercancel', up);
    handle.removeAttribute('data-active');
    resizeSplit(gutter.split.id, ratio(ev), true, gutter.avail);
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', up);
  handle.addEventListener('pointercancel', up);
}

function nudge(gutter: GutterBox, event: KeyboardEvent): void {
  const { split } = gutter;
  if (event.key === 'Enter') {
    event.preventDefault();
    resizeSplit(split.id, 0.5, true, gutter.avail);
    return;
  }
  const row = split.axis === 'row';
  const back = row ? 'ArrowLeft' : 'ArrowUp';
  const ahead = row ? 'ArrowRight' : 'ArrowDown';
  if (event.key !== back && event.key !== ahead) return;
  event.preventDefault();
  const flip = row && event.currentTarget instanceof Element && rtlOf(event.currentTarget);
  const grow = (event.key === ahead) !== flip;
  resizeSplit(split.id, split.ratio + (grow ? NUDGE : -NUDGE), true, gutter.avail);
}

function GutterView({ gutter }: Readonly<{ gutter: GutterBox }>) {
  const { split } = gutter;
  return (
    <div
      class="workspace-gutter"
      data-axis={split.axis}
      role="separator"
      tabIndex={0}
      aria-orientation={split.axis === 'row' ? 'vertical' : 'horizontal'}
      aria-label={t('core.shell.workspace.resize')}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(split.ratio * 100)}
      style={place(gutter.box)}
      onPointerDown={(event) => startResize(gutter, event)}
      onKeyDown={(event) => nudge(gutter, event)}
      onDblClick={() => resizeSplit(split.id, 0.5, true, gutter.avail)}
    />
  );
}

function EmptyWorkspace() {
  const gesture = dragGesture.value;
  const [hot, setHot] = useState(false);
  useEffect(() => {
    if (!gesture) setHot(false);
  }, [gesture]);
  const section = gesture?.kind === 'section' ? gesture.section : null;
  return (
    <div
      class="workspace-empty"
      data-hot={hot && section ? '' : undefined}
      onDragOver={(event) => {
        if (!section) return;
        event.preventDefault();
        if (!hot) setHot(true);
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setHot(false);
      }}
      onDrop={(event) => {
        setHot(false);
        if (!section) return;
        event.preventDefault();
        dropOnEmpty(section);
        endDrag();
      }}
    >
      <EmptyState icon="panel-left" title={t('core.shell.workspace.empty')} body={section ? t('core.shell.workspace.emptyDrop') : undefined} />
    </div>
  );
}

function useAreaSize(area: { readonly current: HTMLElement | null }): { readonly w: number; readonly h: number } {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      setSize((now) => (now.w === rect.width && now.h === rect.height ? now : { w: rect.width, h: rect.height }));
    };
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const watcher = new ResizeObserver(measure);
    watcher.observe(el);
    return () => watcher.disconnect();
  }, []);
  return size;
}

/** Tiles in the order they first appeared, so a layout change never moves one in the page. */
function useStableOrder(ids: readonly string[]): readonly string[] {
  const order = useRef<string[]>([]);
  const kept = order.current.filter((id) => ids.includes(id));
  order.current = [...kept, ...ids.filter((id) => !kept.includes(id))];
  return order.current;
}

export function WorkspaceView() {
  const [, setDragTick] = useState(0);
  const area = useRef<HTMLDivElement>(null);
  const size = useAreaSize(area);
  useEffect(() => {
    const start = () => setDragTick((tick) => tick + 1);
    const end = () => {
      endDrag();
      setDragTick((tick) => tick + 1);
    };
    const focus = (event: FocusEvent) => noteFocus(event.target);
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !maximised.peek()) return;
      if (document.querySelector('dialog[open]')) return;
      restoreTiles();
    };
    window.addEventListener('dragstart', start);
    window.addEventListener('dragend', end);
    window.addEventListener('drop', end);
    document.addEventListener('focusin', focus);
    document.addEventListener('keydown', key);
    noteAddress(globalThis.location.pathname + globalThis.location.search + globalThis.location.hash);
    return () => {
      window.removeEventListener('dragstart', start);
      window.removeEventListener('dragend', end);
      window.removeEventListener('drop', end);
      document.removeEventListener('focusin', focus);
      document.removeEventListener('keydown', key);
    };
  }, []);
  const tree = workspace.value;
  const all = tree ? leaves(tree) : [];
  const order = useStableOrder(all.map((leaf) => leaf.id));
  const alone = maximised.value && all.some((leaf) => leaf.id === maximised.value) ? maximised.value : null;
  const full: Box = { x: 0, y: 0, w: size.w, h: size.h };
  const placed = tree && !alone ? placeTiles(tree, full, GAP_PX) : { tiles: new Map<string, Box>(), gutters: [] };
  if (alone) placed.tiles.set(alone, full);
  const measured = size.w > 0 && size.h > 0;
  return (
    <div class="workspace" ref={area} data-measured={measured ? '' : undefined}>
      {tree ? null : <EmptyWorkspace />}
      {order.map((id, index) => {
        const leaf = all.find((item) => item.id === id);
        if (!leaf) return null;
        const hidden = alone !== null && alone !== id;
        return <LeafView key={id} leaf={leaf} box={measured ? placed.tiles.get(id) : undefined} hidden={hidden} alone={alone === id} number={index + 1} />;
      })}
      {measured ? placed.gutters.map((gutter) => <GutterView key={gutter.split.id} gutter={gutter} />) : null}
    </div>
  );
}
