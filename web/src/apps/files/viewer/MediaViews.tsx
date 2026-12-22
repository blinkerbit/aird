// Pictures (fit, zoom, a quarter turn), PDFs (drawn page by page with
// pdf.js, as they scroll into view), video and audio (the browser's player,
// from the download URL, which serves byte ranges so seeking works), and the
// "no preview" view for everything else.
import { useEffect, useRef, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button, IconButton } from '@kit/button';
import { EmptyState, ErrorState, Spinner } from '@kit/states';
import { formatSize } from '@lib/files';
import { t } from '@lib/i18n';
import { downloadUrl, rawUrl } from '../data/api';
import { allowed } from '../data/refs';
import { downloadFile } from '../data/transfers';
import type { FileEntry } from '../data/types';

const ZOOMS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 8] as const;

/** The next zoom step up or down from `now`. */
export function zoomStep(now: number, by: 1 | -1): number {
  const next = by > 0 ? ZOOMS.find((value) => value > now + 0.001) : [...ZOOMS].reverse().find((value) => value < now - 0.001);
  return next ?? now;
}

interface Size {
  readonly w: number;
  readonly h: number;
}

/** The scale that fits a picture (turned or not) into the room, never enlarging it. */
export function fitScale(natural: Size, room: Size, sideways: boolean): number {
  const across = sideways ? natural.h : natural.w;
  const down = sideways ? natural.w : natural.h;
  return Math.min(1, room.w / Math.max(across, 1), room.h / Math.max(down, 1));
}

/** A picture; render it keyed by its path, so another picture starts fitted and upright. */
export function ImageView({ entry }: Readonly<{ entry: FileEntry }>) {
  const [zoom, setZoom] = useState<number | null>(null);
  const [turn, setTurn] = useState(0);
  const [natural, setNatural] = useState<Size | null>(null);
  const [failed, setFailed] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState<Size>({ w: 800, h: 600 });

  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => setRoom({ w: el.clientWidth - 16, h: el.clientHeight - 16 }));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  if (failed) return <ErrorState title={t('files.media.imageFailed')} body={t('files.media.imageFailedBody')} />;
  const sideways = turn % 2 === 1;
  const scale = zoom ?? (natural ? fitScale(natural, room, sideways) : 1);
  const width = natural ? Math.round(natural.w * scale) : undefined;
  const height = natural ? Math.round(natural.h * scale) : undefined;
  const frameWidth = sideways ? height : width;
  const frameHeight = sideways ? width : height;
  const frame = natural ? { width: frameWidth, height: frameHeight } : {};
  return (
    <div class="files-media">
      <div class="files-media-bar" role="toolbar" aria-label={t('files.media.tools')}>
        <IconButton icon="zoom-out" label={t('files.media.zoomOut')} shortcut="-" onClick={() => setZoom(zoomStep(scale, -1))} />
        <span class="files-media-zoom">{Math.round(scale * 100)}%</span>
        <IconButton icon="zoom-in" label={t('files.media.zoomIn')} shortcut="+" onClick={() => setZoom(zoomStep(scale, 1))} />
        <Button size="xs" variant={zoom === null ? 'soft' : 'ghost'} onClick={() => setZoom(null)}>
          {t('files.media.fit')}
        </Button>
        <Button size="xs" variant={zoom === 1 ? 'soft' : 'ghost'} onClick={() => setZoom(1)}>
          100%
        </Button>
        <IconButton icon="rotate-cw" label={t('files.media.rotate')} shortcut="R" onClick={() => setTurn((turn + 1) % 4)} />
      </div>
      <div
        ref={box}
        class="files-media-stage"
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === '+' || event.key === '=') setZoom(zoomStep(scale, 1));
          else if (event.key === '-') setZoom(zoomStep(scale, -1));
          else if (event.key === '0') setZoom(null);
          else if (event.key.toLowerCase() === 'r' && !event.ctrlKey && !event.metaKey) setTurn((turn + 1) % 4);
        }}
      >
        <div class="files-media-frame" style={frame}>
          <img
            src={rawUrl(entry.path)}
            alt={entry.name}
            width={width}
            height={height}
            style={{ transform: `rotate(${turn * 90}deg)` }}
            onLoad={(event) => setNatural({ w: event.currentTarget.naturalWidth, h: event.currentTarget.naturalHeight })}
            onError={() => setFailed(true)}
          />
        </div>
      </div>
    </div>
  );
}

/** PDFs bigger than this are offered as a download only. */
const PDF_MAX_BYTES = 200 * 1024 * 1024;

interface PdfDoc {
  readonly numPages: number;
  getPage(number: number): Promise<PdfPage>;
  /** pdf.js 6 closes a document through its loading task: the document itself has no destroy(). */
  readonly loadingTask: { destroy(): Promise<void> };
}
interface PdfViewport {
  readonly width: number;
  readonly height: number;
}
interface PdfPage {
  getViewport(options: { scale: number }): PdfViewport;
  render(options: { canvas: HTMLCanvasElement; viewport: PdfViewport }): { promise: Promise<void> };
}

async function openPdf(data: ArrayBuffer): Promise<PdfDoc> {
  // The worker code runs on the page (sections can't start workers yet): it registers itself on globalThis.
  await import('pdfjs-dist/build/pdf.worker.mjs');
  const pdfjs = await import('pdfjs-dist');
  const task = pdfjs.getDocument({ data: new Uint8Array(data), useWasm: false, disableFontFace: false, enableXfa: false, isOffscreenCanvasSupported: false });
  return (await task.promise) as unknown as PdfDoc;
}

function PdfPageView({ doc, number, width }: Readonly<{ doc: PdfDoc; number: number; width: number }>) {
  const holder = useRef<HTMLDivElement>(null);
  const [ratio, setRatio] = useState(1.414);
  const [seen, setSeen] = useState(number <= 2);
  useEffect(() => {
    const el = holder.current;
    if (!el || seen || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver((items) => {
      if (items.some((item) => item.isIntersecting)) setSeen(true);
    }, { rootMargin: '600px 0px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [seen]);
  useEffect(() => {
    if (!seen) return undefined;
    let live = true;
    const draw = async () => {
      const page = await doc.getPage(number);
      const base = page.getViewport({ scale: 1 });
      if (!live) return;
      setRatio(base.height / base.width);
      const pixels = globalThis.devicePixelRatio || 1;
      const viewport = page.getViewport({ scale: (width / base.width) * pixels });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = `${width}px`;
      await page.render({ canvas, viewport }).promise;
      if (live) holder.current?.replaceChildren(canvas);
    };
    draw().catch(() => undefined);
    return () => {
      live = false;
    };
  }, [seen, width, doc]);
  return <div ref={holder} class="files-pdf-page" role="img" aria-label={t('files.media.page', { number, count: doc.numPages })} style={{ width: `${width}px`, height: `${Math.round(width * ratio)}px` }} />;
}

export function PdfView({ entry }: Readonly<{ entry: FileEntry }>) {
  return <PdfFrom url={rawUrl(entry.path)} entry={entry} />;
}

/**
 * A PDF read from `url` (the file's own, or a reference's shared copy), drawn
 * page by page; `pages` stops after that many (1 for a reference's peek).
 */
export function PdfFrom({ url, entry, pages }: Readonly<{ url: string; entry: FileEntry; pages?: number }>) {
  const [doc, setDoc] = useState<PdfDoc | null>(null);
  const [state, setState] = useState<{ loaded: number; error: string }>({ loaded: 0, error: '' });
  const [width, setWidth] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (entry.size > PDF_MAX_BYTES) return undefined;
    const abort = new AbortController();
    let opened: PdfDoc | null = null;
    getEngine()
      .http.get<Blob>(url, { expect: 'blob', signal: abort.signal, timeoutMs: 0, onProgress: (loaded) => setState({ loaded, error: '' }) })
      .then((blob) => blob.arrayBuffer())
      .then(openPdf)
      .then((next) => {
        opened = next;
        setDoc(next);
      })
      .catch(() => {
        if (!abort.signal.aborted) setState({ loaded: 0, error: t('files.media.pdfFailed') });
      });
    return () => {
      abort.abort();
      void opened?.loadingTask.destroy().catch(() => undefined);
    };
  }, [url, entry.modified]);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => setWidth(Math.min(el.clientWidth - 24, 1100)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  if (entry.size > PDF_MAX_BYTES) return <NoPreview entry={entry} reason={t('files.media.pdfTooBig', { size: formatSize(entry.size) })} />;
  if (state.error) return <ErrorState title={state.error} body={t('files.media.tryDownload')} />;
  return (
    <div ref={box} class="files-pdf" tabIndex={0}>
      {doc && width > 0 ? (
        Array.from({ length: Math.min(doc.numPages, pages ?? doc.numPages) }, (_, index) => <PdfPageView key={index} doc={doc} number={index + 1} width={width} />)
      ) : (
        <Spinner label={state.loaded ? t('files.text.loadingSize', { size: formatSize(state.loaded) }) : t('files.text.loading')} />
      )}
    </div>
  );
}

/** Video and audio play from the download URL (it serves byte ranges); downloads must be allowed. */
export function PlayerView({ entry, kind }: Readonly<{ entry: FileEntry; kind: 'video' | 'audio' }>) {
  const [failed, setFailed] = useState(false);
  if (!allowed('file_download')) return <NoPreview entry={entry} reason={t('files.media.playNeedsDownload')} />;
  if (failed) return <NoPreview entry={entry} reason={t('files.media.playFailed')} />;
  return (
    <div class={`files-player files-player-${kind}`}>
      {kind === 'video' ? (
        <video src={downloadUrl(entry.path)} controls preload="metadata" playsInline onError={() => setFailed(true)}>
          <track kind="captions" />
        </video>
      ) : (
        <audio src={downloadUrl(entry.path)} controls preload="metadata" onError={() => setFailed(true)} />
      )}
    </div>
  );
}

/** Files the page can't show: what it is, and the way to get it. */
export function NoPreview({ entry, reason, onText }: Readonly<{ entry: FileEntry; reason?: string; onText?: () => void }>) {
  return (
    <EmptyState
      icon="file"
      title={reason ?? t('files.media.noPreview')}
      body={t('files.media.noPreviewBody', { size: formatSize(entry.size) })}
      action={
        <span class="files-empty-actions">
          {allowed('file_download') ? (
            <Button size="sm" variant="primary" icon="download" onClick={() => downloadFile(entry.path, entry.name)}>
              {t('files.action.download')}
            </Button>
          ) : null}
          {onText ? (
            <Button size="sm" icon="file-text" onClick={onText}>
              {t('files.media.asText')}
            </Button>
          ) : null}
        </span>
      }
    />
  );
}
