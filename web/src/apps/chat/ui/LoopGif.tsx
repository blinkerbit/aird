// A GIF in a message: it plays three times, then holds the last frame.
// Play starts it again. Pause holds whatever frame is on screen.
import { useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { Pause, Play } from 'lucide';
import { IconButton } from '@kit/button';
import { registerIcons } from '@kit/icons';
import { reducedMotion } from '@kit/motion';
import { t } from '@shell';
import { gifRunMs, loadGifLoopMs } from './gif-run';

registerIcons({ pause: Pause, play: Play });

function drawFrame(img: HTMLImageElement | null, canvas: HTMLCanvasElement | null): boolean {
  if (!img || !canvas || !img.naturalWidth) return false;
  const context = canvas.getContext('2d');
  if (!context) return false;
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  try {
    context.drawImage(img, 0, 0);
    return true;
  } catch {
    return false;
  }
}

export function LoopGif({ src, alt, href, width, height }: Readonly<{ src: string; alt: string; href?: string; width?: number; height?: number }>) {
  const imgRef = useRef<HTMLImageElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const loopMs = useRef(0);
  const started = useRef(0);
  const timer = useRef(0);
  const playing = useSignal(!reducedMotion());
  const held = useSignal(false);
  const url = useSignal(src);

  const hold = (): void => {
    window.clearTimeout(timer.current);
    const drew = drawFrame(imgRef.current, canvasRef.current);
    if (drew) url.value = '';
    if (canvasRef.current) canvasRef.current.hidden = !drew;
    playing.value = false;
    held.value = drew;
  };

  const arm = (): void => {
    window.clearTimeout(timer.current);
    if (!started.current) started.current = Date.now();
    const wait = Math.max(0, gifRunMs(loopMs.current) - (Date.now() - started.current));
    timer.current = window.setTimeout(() => {
      if (playing.peek()) hold();
    }, wait);
  };

  const play = (): void => {
    if (playing.value) return;
    started.current = 0;
    held.value = false;
    if (canvasRef.current) canvasRef.current.hidden = true;
    playing.value = true;
    url.value = `${src}${src.includes('?') ? '&' : '?'}_=${Date.now()}`;
  };

  useEffect(() => {
    url.value = src;
    loopMs.current = 0;
    started.current = 0;
    held.value = false;
    playing.value = !reducedMotion();
    if (canvasRef.current) canvasRef.current.hidden = true;
    const ctrl = new AbortController();
    loadGifLoopMs(src, ctrl.signal)
      .then((ms) => {
        if (!ms || ctrl.signal.aborted) return;
        loopMs.current = ms;
        if (playing.peek() && started.current) arm();
      })
      .catch(() => undefined);
    return () => {
      ctrl.abort();
      window.clearTimeout(timer.current);
    };
  }, [src]);

  const showStill = held.value && !playing.value;
  const size = { ...(width ? { width } : {}), ...(height ? { height } : {}) };
  const picture = (
    <>
      <img
        ref={imgRef}
        class="chat-gif-img"
        src={url.value || undefined}
        alt={alt}
        decoding="async"
        hidden={showStill}
        {...size}
        onLoad={() => {
          if (playing.peek()) arm();
          else if (!held.peek()) hold();
        }}
      />
      <canvas ref={canvasRef} class="chat-gif-still" hidden={!showStill} aria-hidden="true" />
    </>
  );

  return (
    <span class="chat-gif-run">
      {href ? (
        <a class="chat-gif" href={href} target="_blank" rel="noopener noreferrer">
          {picture}
        </a>
      ) : (
        <span class="chat-gif">{picture}</span>
      )}
      <span class="chat-gif-toggle">
        <IconButton
          icon={playing.value ? 'pause' : 'play'}
          label={playing.value ? t('chat.msg.gifPause') : t('chat.msg.gifPlay')}
          pressed={playing.value}
          size="xs"
          variant="secondary"
          onClick={() => (playing.value ? hold() : play())}
        />
      </span>
    </span>
  );
}
