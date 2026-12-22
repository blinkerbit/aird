// Full-screen images: previous and next by buttons, arrow keys (Home and End
// for the ends) or a swipe, Escape to close, and a download link. A picture
// starts fitted to the screen; it zooms with the buttons, + and - (0 fits it
// again), the wheel or a trackpad pinch, a double click or double tap, or two
// fingers, and a zoomed picture moves by dragging (viewer-zoom.ts). The modal
// dialog keeps focus inside; motion follows the person's setting (the theme's
// motion tokens drop to zero when they ask for less).
import type { JSX, RefObject } from 'preact';
import { ZoomIn, ZoomOut } from 'lucide';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { swipeTracker, type SwipeSide } from '@kit/gestures';
import { Icon, registerIcons } from '@kit/icons';
import { Spinner } from '@kit/states';
import { t } from '@lib/i18n';
import type { DialogBaseProps, ViewerImage } from './base';
import { fitScale, fromMiddle, keepInside, maxScale, pictureStyle, wheelFactor, ZOOM_STEP, ZoomGestures, zoomBy, type Size, type View, type ZoomHost } from './viewer-zoom';

registerIcons({ 'zoom-in': ZoomIn, 'zoom-out': ZoomOut });

type ViewerProps = DialogBaseProps<undefined> & {
  readonly images: readonly ViewerImage[];
  readonly index: number;
};

type LoadState = 'loading' | 'ready' | 'failed';

function clamp(index: number, count: number): number {
  return Math.min(Math.max(0, Math.trunc(index) || 0), Math.max(0, count - 1));
}

function rightToLeft(): boolean {
  return document.documentElement.dir === 'rtl';
}

/** A data attribute that is there or not. */
function flag(on: unknown): '' | undefined {
  return on ? '' : undefined;
}

/** Where a key moves the index, or null for other keys. */
export function viewerStep(key: string, index: number, count: number, rtl = false): number | null {
  const back = rtl ? 'ArrowRight' : 'ArrowLeft';
  const forward = rtl ? 'ArrowLeft' : 'ArrowRight';
  if (key === back) return Math.max(0, index - 1);
  if (key === forward) return Math.min(count - 1, index + 1);
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

/** What a zoom key does: a factor, 0 to fit, or null for other keys. */
function zoomKey(key: string): number | null {
  if (key === '+' || key === '=') return ZOOM_STEP;
  if (key === '-' || key === '_') return 1 / ZOOM_STEP;
  if (key === '0') return 0;
  return null;
}

/** The room the picture has, kept current as the window changes. */
function useRoom(stage: RefObject<HTMLDivElement | null>, open: boolean): Size {
  const [room, setRoom] = useState<Size>({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = stage.current;
    if (!el || !open) return undefined;
    const measure = (): void => setRoom({ w: el.clientWidth, h: el.clientHeight });
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open]);
  return room;
}

/**
 * Arrow keys anywhere in the viewer (the dialog keeps focus inside it), from
 * the moment it shows; + and - zoom, 0 fits.
 */
function useViewerKeys(open: boolean, count: number, host: ZoomHost, step: (key: string) => number | null, go: (next: number) => void): void {
  useLayoutEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      const zoom = zoomKey(event.key);
      const next = zoom === null ? step(event.key) : null;
      if (zoom === null && next === null) return;
      event.preventDefault();
      if (zoom === 0) host.setView(null);
      else if (zoom !== null) zoomBy(host, zoom);
      else if (next !== null) go(next);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, count]);
}

/** The wheel zooms at the pointer. Not passive: the page must not scroll instead. */
function useWheelZoom(stage: RefObject<HTMLDivElement | null>, open: boolean, host: ZoomHost): void {
  useEffect(() => {
    const el = stage.current;
    if (!el || !open) return undefined;
    const onWheel = (event: WheelEvent): void => {
      if (!host.now().natural) return;
      event.preventDefault();
      zoomBy(host, wheelFactor(event), fromMiddle(host, event.clientX, event.clientY));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [open]);
}

function ZoomBar({ host, natural, room, view }: Readonly<{ host: ZoomHost; natural: Size | null; room: Size; view: View | null }>): JSX.Element {
  const known = natural !== null && room.w > 0;
  const fit = known ? fitScale(natural, room) : 1;
  const scale = view?.scale ?? fit;
  const atMost = known && scale >= maxScale(natural, fit) * 0.99;
  return (
    <span class="chat-viewer-zoom" role="toolbar" aria-label={t('chat.dialog.viewerZoomTools')}>
      <IconButton icon="zoom-out" label={t('chat.dialog.viewerZoomOut')} shortcut="-" disabled={!view} onClick={() => zoomBy(host, 1 / ZOOM_STEP)} />
      <span class="chat-viewer-zoom-level" aria-live="polite">
        {known ? t('chat.dialog.viewerZoomLevel', { percent: Math.round(scale * 100) }) : ''}
      </span>
      <IconButton icon="zoom-in" label={t('chat.dialog.viewerZoomIn')} shortcut="+" disabled={!known || atMost} onClick={() => zoomBy(host, ZOOM_STEP)} />
      <Button size="xs" variant={view ? 'soft' : 'ghost'} disabled={!view} onClick={() => host.setView(null)}>
        {t('chat.dialog.viewerFit')}
      </Button>
    </span>
  );
}

export default function ImageViewer({ images, index: first, open, onDone, onClosed }: Readonly<ViewerProps>): JSX.Element {
  const count = images.length;
  const [index, setIndex] = useState(() => clamp(first, count));
  const [state, setState] = useState<LoadState>('loading');
  const [offset, setOffset] = useState(0);
  const [natural, setNatural] = useState<Size | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [moving, setMoving] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const room = useRoom(stage, open);
  const at = useRef(index);
  at.current = index;
  const image = images[index];
  const close = (): void => onDone(undefined);

  // The latest values, for listeners and gestures that outlive a render.
  const live = useRef({ natural, room, view });
  live.current = { natural, room, view };
  const host = useMemo<ZoomHost>(() => ({ stage: () => stage.current, now: () => live.current, setView, setMoving }), []);

  const go = (next: number): void => {
    const target = clamp(next, count);
    if (target === at.current) return;
    setIndex(target);
    setState('loading');
    setNatural(null);
    setView(null);
  };

  useViewerKeys(open, count, host, (key) => viewerStep(key, at.current, count, rightToLeft()), go);
  useWheelZoom(stage, open, host);

  // A smaller window shrinks the fit, and a zoomed picture stays over the room.
  useEffect(() => {
    const now = live.current.view;
    if (!natural || !room.w || !now) return;
    const kept = keepInside(now, natural, room);
    if (kept.scale <= fitScale(natural, room) * 1.01) setView(null);
    else if (kept.x !== now.x || kept.y !== now.y) setView(kept);
  }, [room, natural]);

  // The neighbours load ahead, so stepping is instant.
  useEffect(() => {
    for (const near of [images[index - 1], images[index + 1]]) {
      if (near) new Image().src = near.url;
    }
  }, [index, images]);

  const gestures = useMemo(() => {
    // A swipe moves toward the reading start ('start': the finger went right in
    // left-to-right text) or away from it; which image that is depends on
    // direction. Only a fitted picture swipes; a zoomed one drags.
    const step = (side: SwipeSide): number => ((side === 'start') === rightToLeft() ? 1 : -1);
    const swipe = swipeTracker({
      width: () => stage.current?.offsetWidth ?? 1,
      threshold: 0.18,
      enabled: (side) => {
        const next = at.current + step(side);
        return live.current.view === null && next >= 0 && next < count;
      },
      onChange: (next) => setOffset(next.offset),
      onCommit: (side) => go(at.current + step(side)),
    });
    return new ZoomGestures(host, swipe);
  }, [count]);

  const rtl = rightToLeft();
  return (
    <Dialog open={open} onClose={close} onClosed={onClosed} title={image?.name ?? ''} size="full" class="chat-viewer" initialFocus=".chat-viewer-stage">
      <div
        ref={stage}
        class="chat-viewer-stage"
        tabIndex={-1}
        role="group"
        aria-roledescription={t('chat.dialog.viewerRole')}
        aria-label={t('chat.dialog.viewerPosition', { index: index + 1, count })}
        data-zoomed={flag(view)}
        data-moving={flag(moving)}
        onPointerDown={(event) => gestures.down(event)}
        onPointerMove={(event) => gestures.move(event)}
        onPointerUp={(event) => gestures.end(event, false)}
        onPointerCancel={(event) => gestures.end(event, true)}
      >
        {image ? (
          <img
            key={image.url}
            src={image.url}
            alt={image.name}
            class="chat-viewer-img"
            data-sized={flag(natural && room.w)}
            data-dragging={flag(offset || view || moving)}
            style={pictureStyle(natural, room, view, offset)}
            draggable={false}
            onLoad={(event) => {
              setNatural({ w: event.currentTarget.naturalWidth, h: event.currentTarget.naturalHeight });
              setState('ready');
            }}
            onError={() => setState('failed')}
          />
        ) : null}
        {state === 'loading' ? (
          <span class="chat-viewer-overlay">
            <Spinner size="lg" label={t('chat.dialog.viewerLoading')} />
          </span>
        ) : null}
        {state === 'failed' ? (
          <span class="chat-viewer-overlay" role="alert">
            <Icon name="circle-alert" size={32} />
            <span>{t('chat.dialog.viewerFailed')}</span>
          </span>
        ) : null}
        {count > 1 ? (
          <>
            <span class="chat-viewer-nav chat-viewer-prev">
              <IconButton icon={rtl ? 'chevron-right' : 'chevron-left'} label={t('chat.dialog.viewerPrevious')} variant="soft" size="md" disabled={index === 0} onClick={() => go(index - 1)} />
            </span>
            <span class="chat-viewer-nav chat-viewer-next">
              <IconButton icon={rtl ? 'chevron-left' : 'chevron-right'} label={t('chat.dialog.viewerNext')} variant="soft" size="md" disabled={index === count - 1} onClick={() => go(index + 1)} />
            </span>
          </>
        ) : null}
      </div>
      <div class="chat-viewer-bar">
        <span class="chat-viewer-count" aria-live="polite">
          {count > 1 ? t('chat.dialog.viewerPosition', { index: index + 1, count }) : ''}
        </span>
        <ZoomBar host={host} natural={natural} room={room} view={view} />
        {image ? (
          <a class="btn kit-btn btn-soft btn-sm" href={image.url} download={image.name}>
            <Icon name="download" size={16} />
            {t('chat.dialog.download')}
          </a>
        ) : null}
      </div>
    </Dialog>
  );
}
