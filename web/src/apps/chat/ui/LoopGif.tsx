// A GIF in a message: it plays three times, then holds the last frame.
// Play starts it again. Pause holds whatever frame is on screen.
import { useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { Pause, Play } from 'lucide';
import { IconButton } from '@kit/button';
import { registerIcons } from '@kit/icons';
import { motionMs, reducedMotion } from '@kit/motion';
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
  const frameRef = useRef<HTMLSpanElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const loopMs = useRef(0);
  const started = useRef(0);
  const timer = useRef(0);
  const releaseTimer = useRef(0);
  const epoch = useRef(0);
  const playing = useSignal(!reducedMotion());
  /** The still is painted over the GIF. The GIF stays in the box underneath. */
  const frozen = useSignal(false);
  /** The still fully covers the GIF, so the file can stop without a gap. */
  const still = useSignal(false);
  const fitted = useSignal(false);
  const url = useSignal(src);

  const lockFrame = (): boolean => {
    const img = imgRef.current;
    const frame = frameRef.current;
    const box = img?.getBoundingClientRect();
    if (!img || !frame || !box || !img.naturalWidth || !box.width || !box.height) return false;
    frame.style.width = `${box.width}px`;
    frame.style.maxWidth = '100%';
    frame.style.aspectRatio = `${img.naturalWidth} / ${img.naturalHeight}`;
    fitted.value = true;
    return true;
  };

  const releaseGif = (): void => {
    const mine = epoch.current + 1;
    epoch.current = mine;
    const apply = (): void => {
      if (epoch.current !== mine || playing.peek()) return;
      still.value = true;
      url.value = '';
    };
    const wait = motionMs('fast');
    if (wait === 0) {
      requestAnimationFrame(apply);
      return;
    }
    const canvas = canvasRef.current;
    const onEnd = (event: TransitionEvent): void => {
      if (event.propertyName !== 'opacity') return;
      canvas?.removeEventListener('transitionend', onEnd);
      apply();
    };
    canvas?.addEventListener('transitionend', onEnd);
    releaseTimer.current = window.setTimeout(() => {
      canvas?.removeEventListener('transitionend', onEnd);
      apply();
    }, wait);
  };

  const hold = (): void => {
    window.clearTimeout(timer.current);
    window.clearTimeout(releaseTimer.current);
    const drew = lockFrame() && drawFrame(imgRef.current, canvasRef.current);
    playing.value = false;
    if (!drew) return;
    frozen.value = true;
    releaseGif();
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
    window.clearTimeout(timer.current);
    window.clearTimeout(releaseTimer.current);
    epoch.current += 1;
    if (!frozen.peek() && lockFrame() && drawFrame(imgRef.current, canvasRef.current)) frozen.value = true;
    started.current = 0;
    still.value = false;
    playing.value = true;
    url.value = `${src}${src.includes('?') ? '&' : '?'}_=${Date.now()}`;
  };

  useEffect(() => {
    url.value = src;
    loopMs.current = 0;
    started.current = 0;
    epoch.current += 1;
    frozen.value = false;
    still.value = false;
    fitted.value = false;
    playing.value = !reducedMotion();
    const frame = frameRef.current;
    if (frame) {
      frame.style.width = '';
      frame.style.aspectRatio = '';
      frame.style.maxWidth = '';
    }
    const ctrl = new AbortController();
    loadGifLoopMs(src, ctrl.signal)
      .then((ms) => {
        if (!ms || ctrl.signal.aborted) return;
        loopMs.current = ms;
        if (playing.peek() && started.current) arm();
      })
      .catch(() => undefined);
    return () => {
      epoch.current += 1;
      ctrl.abort();
      window.clearTimeout(timer.current);
      window.clearTimeout(releaseTimer.current);
    };
  }, [src]);

  const size = { ...(width ? { width } : {}), ...(height ? { height } : {}) };
  const picture = (
    <span ref={frameRef} class="chat-gif-frame" data-frozen={frozen.value ? '' : undefined} data-still={still.value ? '' : undefined}>
      <img
        ref={imgRef}
        class={fitted.value ? 'chat-gif-img chat-gif-img-fill' : 'chat-gif-img'}
        src={url.value || undefined}
        alt={alt}
        decoding="async"
        {...size}
        onLoad={() => {
          if (playing.peek()) {
            frozen.value = false;
            arm();
            return;
          }
          if (!frozen.peek()) hold();
        }}
      />
      <canvas ref={canvasRef} class="chat-gif-still" aria-hidden="true" />
    </span>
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
