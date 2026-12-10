// Full-screen images: previous and next by buttons, arrow keys (Home and End
// for the ends) or a swipe, Escape to close, and a download link. The modal
// dialog keeps focus inside; motion follows the person's setting (the theme's
// motion tokens drop to zero when they ask for less).
import type { JSX } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { IconButton } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { swipeTracker, type SwipeSide } from '@kit/gestures';
import { Icon } from '@kit/icons';
import { Spinner } from '@kit/states';
import { t } from '@lib/i18n';
import type { DialogBaseProps, ViewerImage } from './base';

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

export default function ImageViewer({ images, index: first, open, onDone, onClosed }: Readonly<ViewerProps>): JSX.Element {
  const count = images.length;
  const [index, setIndex] = useState(() => clamp(first, count));
  const [state, setState] = useState<LoadState>('loading');
  const [offset, setOffset] = useState(0);
  const stage = useRef<HTMLDivElement>(null);
  const at = useRef(index);
  at.current = index;
  const image = images[index];
  const close = (): void => onDone(undefined);

  const go = (next: number): void => {
    const target = clamp(next, count);
    if (target === at.current) return;
    setIndex(target);
    setState('loading');
  };

  // Arrow keys anywhere in the viewer (the dialog keeps focus inside it),
  // listening from the moment it shows.
  useLayoutEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      const next = viewerStep(event.key, at.current, count, rightToLeft());
      if (next === null) return;
      event.preventDefault();
      go(next);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, count]);

  // The neighbours load ahead, so stepping is instant.
  useEffect(() => {
    for (const near of [images[index - 1], images[index + 1]]) {
      if (near) new Image().src = near.url;
    }
  }, [index, images]);

  const swipe = useMemo(() => {
    // A swipe moves toward the reading start ('start': the finger went right in
    // left-to-right text) or away from it; which image that is depends on direction.
    const step = (side: SwipeSide): number => ((side === 'start') === rightToLeft() ? 1 : -1);
    return swipeTracker({
      width: () => stage.current?.offsetWidth ?? 1,
      threshold: 0.18,
      enabled: (side) => {
        const next = at.current + step(side);
        return next >= 0 && next < count;
      },
      onChange: (next) => setOffset(next.offset),
      onCommit: (side) => go(at.current + step(side)),
    });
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
        onPointerDown={(event) => swipe.down(event)}
        onPointerMove={(event) => swipe.move(event)}
        onPointerUp={() => swipe.up()}
        onPointerCancel={() => swipe.cancel()}
      >
        {image ? (
          <img
            key={image.url}
            src={image.url}
            alt={image.name}
            class="chat-viewer-img"
            data-dragging={offset ? '' : undefined}
            style={offset ? { transform: `translateX(${offset}px)` } : undefined}
            draggable={false}
            onLoad={() => setState('ready')}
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
