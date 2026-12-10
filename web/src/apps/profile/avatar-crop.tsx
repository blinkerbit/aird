// Choose the square of a picture that becomes your photo: drag it, resize it
// from its corner (or with the keyboard), or let Fit take the largest one.
// Resolves the square as fractions of the picture (POST /api/profile/avatar).
import { useEffect, useRef, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Dialog, openDialog } from '@kit/dialog';
import { t } from '@shell';
import type { Crop } from './api';

const MIN = 48;

interface Box {
  readonly x: number;
  readonly y: number;
  readonly size: number;
}

function clamp(box: Box, width: number, height: number): Box {
  const size = Math.max(Math.min(MIN, width, height), Math.min(box.size, width, height));
  return { size, x: Math.min(Math.max(0, box.x), width - size), y: Math.min(Math.max(0, box.y), height - size) };
}

function fit(width: number, height: number): Box {
  const size = Math.min(width, height);
  return { size, x: (width - size) / 2, y: (height - size) / 2 };
}

export function cropPhoto(file: File): Promise<Crop | null> {
  return openDialog<Crop>((slot) => <CropDialog file={file} open={slot.open} onDone={slot.done} onClosed={slot.closed} />);
}

function CropDialog({ file, open, onDone, onClosed }: Readonly<{ file: File; open: boolean; onDone: (crop: Crop | null) => void; onClosed: () => void }>) {
  const [url] = useState(() => URL.createObjectURL(file));
  const [frame, setFrame] = useState<{ width: number; height: number } | null>(null);
  const [box, setBox] = useState<Box | null>(null);
  const [broken, setBroken] = useState(false);
  const drag = useRef<{ mode: 'move' | 'size'; startX: number; startY: number; start: Box } | null>(null);

  useEffect(() => () => URL.revokeObjectURL(url), [url]);

  const loaded = (event: Event) => {
    const image = event.currentTarget as HTMLImageElement;
    const width = image.clientWidth;
    const height = image.clientHeight;
    setFrame({ width, height });
    setBox(fit(width, height));
  };

  const begin = (mode: 'move' | 'size') => (event: PointerEvent) => {
    if (!box) return;
    event.preventDefault();
    event.stopPropagation();
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    drag.current = { mode, startX: event.clientX, startY: event.clientY, start: box };
  };
  const move = (event: PointerEvent) => {
    const now = drag.current;
    if (!now || !frame) return;
    const dx = event.clientX - now.startX;
    const dy = event.clientY - now.startY;
    if (now.mode === 'move') setBox(clamp({ ...now.start, x: now.start.x + dx, y: now.start.y + dy }, frame.width, frame.height));
    else {
      const grow = Math.max(dx, dy);
      const limit = Math.min(frame.width - now.start.x, frame.height - now.start.y);
      setBox(clamp({ ...now.start, size: Math.min(limit, now.start.size + grow) }, frame.width, frame.height));
    }
  };
  const end = () => {
    drag.current = null;
  };
  const keys = (event: KeyboardEvent) => {
    if (!box || !frame) return;
    const step = event.shiftKey ? 16 : 4;
    const moves: Record<string, Partial<Box>> = {
      ArrowLeft: { x: box.x - step },
      ArrowRight: { x: box.x + step },
      ArrowUp: { y: box.y - step },
      ArrowDown: { y: box.y + step },
      '+': { size: box.size + step },
      '=': { size: box.size + step },
      '-': { size: box.size - step },
    };
    const change = moves[event.key];
    if (!change) return;
    event.preventDefault();
    setBox(clamp({ ...box, ...change }, frame.width, frame.height));
  };

  const save = () => {
    if (!box || !frame) return;
    onDone({ x: box.x / frame.width, y: box.y / frame.height, w: box.size / frame.width, h: box.size / frame.height });
  };

  return (
    <Dialog
      open={open}
      onClose={() => onDone(null)}
      onClosed={onClosed}
      title={t('profile.photo.cropTitle')}
      description={t('profile.photo.cropHint')}
      dismissable={false}
      footer={
        <>
          <Button variant="ghost" onClick={() => frame && setBox(fit(frame.width, frame.height))} disabled={!frame}>
            {t('profile.photo.fit')}
          </Button>
          <Button variant="ghost" onClick={() => onDone(null)}>
            {t('profile.cancel')}
          </Button>
          <Button variant="primary" icon="check" onClick={save} disabled={!box}>
            {t('profile.photo.use')}
          </Button>
        </>
      }
    >
      <div class="profile-crop" onPointerMove={move} onPointerUp={end} onPointerCancel={end}>
        {broken ? (
          <p class="settings-error">{t('profile.photo.unreadable')}</p>
        ) : (
          <img src={url} alt="" class="profile-crop-image" onLoad={loaded} onError={() => setBroken(true)} draggable={false} />
        )}
        {box ? (
          <div
            class="profile-crop-box"
            style={{ left: `${box.x}px`, top: `${box.y}px`, width: `${box.size}px`, height: `${box.size}px` }}
            role="slider"
            tabIndex={0}
            aria-label={t('profile.photo.cropArea')}
            aria-valuemin={MIN}
            aria-valuemax={Math.round(Math.min(frame?.width ?? box.size, frame?.height ?? box.size))}
            aria-valuenow={Math.round(box.size)}
            aria-valuetext={t('profile.photo.cropValue', { size: Math.round(box.size) })}
            onPointerDown={begin('move')}
            onKeyDown={keys}
          >
            <span class="profile-crop-handle" onPointerDown={begin('size')} aria-hidden="true" />
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
