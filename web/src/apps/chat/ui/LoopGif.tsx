// A GIF in a message (picked from the GIF search or attached as a file): it
// plays three times, then holds the last frame. Tapping the GIF, or the button
// in its corner, plays it again or pauses it on whatever frame is on screen.
// onOpen adds a corner button that opens it full size.
import { useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { Pause, Play } from 'lucide';
import { IconButton } from '@kit/button';
import { registerIcons } from '@kit/icons';
import { motionMs, reducedMotion } from '@kit/motion';
import { t } from '@shell';
import { gifFrameAt, gifRunMs, gifStill, loadGif, type GifFile } from './gif-run';

registerIcons({ pause: Pause, play: Play });

function drawFrame(img: HTMLImageElement | null, canvas: HTMLCanvasElement | null, still: CanvasImageSource | null = null): boolean {
  if (!img || !canvas || !img.naturalWidth) return false;
  const context = canvas.getContext('2d');
  if (!context) return false;
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  try {
    context.drawImage(still ?? img, 0, 0);
    return true;
  } catch {
    return false;
  }
}

export function LoopGif({ src, alt, width, height, onOpen }: Readonly<{ src: string; alt: string; width?: number; height?: number; onOpen?: () => void }>) {
  const frameRef = useRef<HTMLSpanElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const file = useRef<GifFile | null>(null);
  const reading = useRef<AbortController | null>(null);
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

  const freeze = (picture: CanvasImageSource | null): void => {
    if (!lockFrame() || !drawFrame(imgRef.current, canvasRef.current, picture)) return;
    frozen.value = true;
    releaseGif();
  };

  /** Stop on the frame on screen, or on the last one once the loops are done. */
  const hold = (finished = false): void => {
    window.clearTimeout(timer.current);
    window.clearTimeout(releaseTimer.current);
    playing.value = false;
    const gif = file.current;
    if (!gif || !started.current) {
      freeze(null);
      return;
    }
    const mine = epoch.current + 1;
    epoch.current = mine;
    const index = finished ? gif.delays.length - 1 : gifFrameAt(gif.delays, Date.now() - started.current);
    void gifStill(gif, index).then((picture) => {
      if (epoch.current === mine && !playing.peek()) freeze(picture);
      picture?.close();
    });
  };

  const arm = (): void => {
    window.clearTimeout(timer.current);
    if (!started.current) started.current = Date.now();
    const loop = file.current?.delays.reduce((sum, delay) => sum + delay, 0) ?? 0;
    const wait = Math.max(0, gifRunMs(loop) - (Date.now() - started.current));
    timer.current = window.setTimeout(() => {
      if (playing.peek()) hold(true);
    }, wait);
  };

  /** Read the frame times once the picture is here, so a GIF far up the thread isn't fetched early. */
  const readFile = (): void => {
    if (reading.current) return;
    const ctrl = new AbortController();
    reading.current = ctrl;
    void loadGif(src, ctrl.signal).then((gif) => {
      if (!gif || ctrl.signal.aborted) return;
      file.current = gif;
      if (playing.peek() && started.current) arm();
    });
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
    // A new address makes the browser start the GIF from its first frame. A
    // blob: or data: address can't take a query, so it is set again as it is.
    const join = src.includes('?') ? '&' : '?';
    url.value = /^(?:blob|data):/.test(src) ? src : `${src}${join}_=${Date.now()}`;
  };

  useEffect(() => {
    url.value = src;
    file.current = null;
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
    return () => {
      epoch.current += 1;
      reading.current?.abort();
      reading.current = null;
      window.clearTimeout(timer.current);
      window.clearTimeout(releaseTimer.current);
    };
  }, [src]);

  const toggle = (): void => (playing.peek() ? hold() : play());

  const size = { ...(width ? { width } : {}), ...(height ? { height } : {}) };
  const picture = (
    <span ref={frameRef} class="chat-gif-frame" data-frozen={frozen.value ? '' : undefined} data-still={still.value ? '' : undefined}>
      <img
        ref={imgRef}
        class={fitted.value ? 'chat-gif-img chat-gif-img-fill' : 'chat-gif-img'}
        src={url.value || undefined}
        alt={alt}
        loading="lazy"
        decoding="async"
        {...size}
        onLoad={() => {
          readFile();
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
      {/* The corner button is the keyboard way in; this is the big tap target. */}
      <button type="button" class="chat-gif" tabIndex={-1} onClick={toggle}>
        {picture}
      </button>
      <span class="chat-gif-toggle">
        <IconButton
          icon={playing.value ? 'pause' : 'play'}
          label={playing.value ? t('chat.msg.gifPause') : t('chat.msg.gifPlay')}
          pressed={playing.value}
          size="xs"
          variant="secondary"
          onClick={toggle}
        />
      </span>
      {onOpen ? (
        <span class="chat-gif-open">
          <IconButton icon="maximize" label={t('chat.msg.viewImage', { name: alt })} size="xs" variant="secondary" onClick={onOpen} />
        </span>
      ) : null}
    </span>
  );
}
