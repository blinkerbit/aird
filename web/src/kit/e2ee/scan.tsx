// Scanning a QR code with the camera: a new device's approval code, or the
// QR code on a printed recovery kit. The browser's BarcodeDetector reads the
// video where it has one; elsewhere (Firefox, Safari) jsqr reads video frames
// drawn into a canvas, loaded only then. The camera stops as soon as a code is
// read or the scanner goes away.
import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '@lib/i18n';
import { cx } from '../cx';
import { Icon } from '../icons';
import { Spinner } from '../states';

/** Reads one frame; the code's text, or null when there is none in it. */
export type FrameDecoder = (video: HTMLVideoElement) => Promise<string | null>;

interface DetectedBarcode {
  readonly rawValue: string;
}
interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<readonly DetectedBarcode[]>;
}
interface BarcodeDetectorClass {
  new (options: { formats: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
}

/** Frames are scaled to at most this many pixels across for jsqr (enough for a code filling a third of the view). */
const FRAME_PX = 640;
/** Time between tries. */
export const SCAN_EVERY_MS = 200;

/** The browser's own detector, when it reads QR codes. */
async function nativeDecoder(): Promise<FrameDecoder | null> {
  const Detector = (globalThis as { BarcodeDetector?: BarcodeDetectorClass }).BarcodeDetector;
  if (!Detector) return null;
  try {
    const formats = (await Detector.getSupportedFormats?.()) ?? ['qr_code'];
    if (!formats.includes('qr_code')) return null;
    const detector = new Detector({ formats: ['qr_code'] });
    return async (video) => {
      const found = await detector.detect(video);
      return found[0]?.rawValue ?? null;
    };
  } catch {
    return null;
  }
}

/** jsqr on a frame drawn into a canvas. */
export async function canvasDecoder(canvas: HTMLCanvasElement = document.createElement('canvas')): Promise<FrameDecoder | null> {
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  const { default: jsQR } = await import('jsqr');
  return (video) => {
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) return Promise.resolve(null);
    const scale = Math.min(1, FRAME_PX / Math.max(width, height));
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    return Promise.resolve(jsQR(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' })?.data ?? null);
  };
}

/** The best way this browser has to read QR codes from video. */
export async function makeDecoder(): Promise<FrameDecoder | null> {
  return (await nativeDecoder()) ?? canvasDecoder();
}

type Phase = 'starting' | 'scanning' | 'denied' | 'unavailable' | 'failed';

function phaseOf(error: unknown): Phase {
  const name = error && typeof error === 'object' ? (error as { name?: unknown }).name : null;
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'denied';
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'NotReadableError') return 'unavailable';
  return 'failed';
}

export interface QrScannerProps {
  /** Called once, with the code's text; the camera has stopped by then. */
  onCode: (text: string) => void;
  /** What to point the camera at. */
  hint: string;
  class?: string;
}

export function QrScanner({ onCode, hint, class: className }: Readonly<QrScannerProps>) {
  const video = useRef<HTMLVideoElement>(null);
  const [phase, setPhase] = useState<Phase>('starting');
  const report = useRef(onCode);
  report.current = onCode;

  useEffect(() => {
    let stopped = false;
    let stream: MediaStream | null = null;
    let timer: number | undefined;
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      stream = null;
    };
    const start = async () => {
      const media = globalThis.navigator?.mediaDevices;
      if (!media?.getUserMedia) {
        setPhase('unavailable');
        return;
      }
      try {
        stream = await media.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      } catch (error) {
        if (!stopped) setPhase(phaseOf(error));
        return;
      }
      if (stopped) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const el = video.current;
      if (!el) return;
      try {
        el.srcObject = stream;
      } catch {
        setPhase('failed');
        stop();
        return;
      }
      try {
        await el.play();
      } catch {
        // Autoplay of a muted inline video is allowed; a refusal still shows the frame.
      }
      const decode = await makeDecoder();
      if (stopped) return;
      if (!decode) {
        setPhase('unavailable');
        stop();
        return;
      }
      setPhase('scanning');
      const tick = async () => {
        if (stopped) return;
        let text: string | null = null;
        try {
          text = await decode(el);
        } catch {
          // A frame that wasn't ready: try the next.
        }
        if (stopped) return;
        if (text) {
          stop();
          report.current(text);
          return;
        }
        timer = setTimeout(() => void tick(), SCAN_EVERY_MS);
      };
      void tick();
    };
    void start();
    return stop;
  }, []);

  let note: string | null = null;
  if (phase === 'denied') note = t('keys.scan.denied');
  else if (phase === 'unavailable') note = t('keys.scan.unavailable');
  else if (phase === 'failed') note = t('keys.scan.failed');

  return (
    <div class={cx('e2ee-scan', `is-${phase}`, className)}>
      <div class="e2ee-scan-view">
        {/* Muted and inline, so phones show it in the page without asking. */}
        <video ref={video} class="e2ee-scan-video" muted playsInline autoPlay aria-label={t('keys.scan.video')} />
        {phase === 'scanning' ? <span class="e2ee-scan-frame" aria-hidden="true" /> : null}
        {phase === 'starting' ? (
          <span class="e2ee-scan-overlay">
            <Spinner size="md" label={t('keys.scan.starting')} />
          </span>
        ) : null}
        {note ? (
          <span class="e2ee-scan-overlay is-problem" role="alert">
            <Icon name="camera-off" size={28} />
            <span>{note}</span>
          </span>
        ) : null}
      </div>
      <p class="e2ee-scan-hint" aria-live="polite">
        {phase === 'scanning' ? hint : null}
        {phase === 'starting' ? t('keys.scan.starting') : null}
      </p>
    </div>
  );
}
