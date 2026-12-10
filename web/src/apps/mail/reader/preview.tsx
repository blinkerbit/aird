// Attachment previews: images (zoom and rotate), PDFs (pdf.js, loaded only
// when a PDF opens), plain text and code, Markdown (formatted, in the same
// sandboxed frame as mail) and attached messages (.eml, with "import to a
// folder"). Nothing else is opened in the page; it downloads instead: audio,
// video, HTML and Office files are outside what Aird shows itself.
import type { Ref } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Dialog } from '@kit/dialog';
import { Button, IconButton } from '@kit/button';
import { Spinner, ErrorState } from '@kit/states';
import { t } from '@shell';
import { downloadUrl } from './attachments-data';
import { cleanHtml } from './sanitize';
import { MessageFrame } from './frame';
import { frameLook, openLink } from './MessageBody';
import type * as Eml from './eml';

export type PreviewKind = 'image' | 'pdf' | 'text' | 'markdown' | 'eml' | null;

const TEXT_TYPES = /^(?:text\/(?!html)|application\/(?:json|xml|x-yaml|yaml|x-sh|javascript|csv))/i;
const TEXT_NAMES = /\.(?:txt|log|csv|md|json|xml|ya?ml|ini|conf|cfg|sh|py|js|ts|css|tsv|ics|vcf|eml)$/i;
const MARKDOWN = /^text\/(?:x-)?markdown$/i;
const MARKDOWN_NAMES = /\.(?:md|markdown)$/i;
const MESSAGE = /^message\/rfc822$/i;
const IMAGE_TYPES = /^image\/(?:png|jpe?g|gif|webp|avif|bmp)$/i;
const MAX_TEXT = 1_000_000;
const MAX_PREVIEW = 30_000_000;

export function previewKind(type: string, name: string, size: number): PreviewKind {
  if (size > MAX_PREVIEW) return null;
  if (IMAGE_TYPES.test(type)) return 'image';
  if (/^application\/pdf$/i.test(type) || /\.pdf$/i.test(name)) return 'pdf';
  if (MESSAGE.test(type) || /\.eml$/i.test(name)) return 'eml';
  if (MARKDOWN.test(type) || MARKDOWN_NAMES.test(name)) return size <= MAX_TEXT ? 'markdown' : 'text';
  if (TEXT_TYPES.test(type) || TEXT_NAMES.test(name)) return 'text';
  return null;
}

export interface PreviewTarget {
  readonly account: string;
  readonly blobId: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
}

async function renderPdf(data: ArrayBuffer, host: HTMLElement, signal: AbortSignal, onPages: (count: number) => void): Promise<void> {
  // The worker code runs on the page (sections can't start workers yet): it registers itself on globalThis.
  await import('pdfjs-dist/build/pdf.worker.mjs');
  const pdfjs = await import('pdfjs-dist');
  const task = pdfjs.getDocument({ data: new Uint8Array(data), useWasm: false, disableFontFace: false, enableXfa: false, isOffscreenCanvasSupported: false });
  signal.addEventListener('abort', () => void task.destroy());
  const doc = await task.promise;
  onPages(doc.numPages);
  const width = Math.max(320, host.clientWidth - 16);
  const pages = Math.min(doc.numPages, 50);
  for (let number = 1; number <= pages; number += 1) {
    if (signal.aborted) return;
    const page = await doc.getPage(number);
    const base = page.getViewport({ scale: 1 });
    const scale = (width / base.width) * (globalThis.devicePixelRatio || 1);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.style.width = `${Math.floor(viewport.width / (globalThis.devicePixelRatio || 1))}px`;
    canvas.className = 'mail-pdf-page';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', t('mail.preview.page', { number, count: doc.numPages }));
    host.append(canvas);
    await page.render({ canvas, viewport }).promise;
  }
}

type EmlModule = typeof Eml;

/** The attached message's preview, loaded with its own code. */
function EmlView({ target }: Readonly<{ target: PreviewTarget }>) {
  const [module, setModule] = useState<EmlModule | null>(null);
  useEffect(() => {
    void import('./eml').then(setModule);
  }, []);
  if (!module) return <Spinner label={t('mail.preview.loading')} />;
  return <module.EmlPreview account={target.account} blobId={target.blobId} name={target.name} />;
}

/** Markdown, formatted: rendered to HTML, cleaned like mail, in the sandboxed frame. */
function MarkdownView({ text, name }: Readonly<{ text: string; name: string }>) {
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void import('./markdown').then(({ markdownToHtml }) => live && setHtml(markdownToHtml(text)));
    return () => {
      live = false;
    };
  }, [text]);
  if (html === null) return <Spinner label={t('mail.preview.loading')} />;
  const cleaned = cleanHtml(html, { images: { kind: 'block' }, inline: () => null });
  return <MessageFrame html={cleaned.html} css="" title={name} look={{ ...frameLook(), mono: false }} quoteLabel={t('mail.reader.showQuoted')} onLink={(url, label) => openLink(url, label, false)} />;
}

const ZOOMS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4] as const;

interface Size {
  readonly w: number;
  readonly h: number;
}

/** The next zoom step up or down from `now` (it stays put at either end). */
export function zoomStep(now: number, by: 1 | -1): number {
  const next = by > 0 ? ZOOMS.find((value) => value > now + 0.001) : [...ZOOMS].reverse().find((value) => value < now - 0.001);
  return next ?? now;
}

/**
 * How big a picture is drawn: the box it takes (turned a quarter, its sides
 * swap) and the picture's own size inside it. Fit (zoom null) shrinks it
 * into the room, never enlarging; otherwise it's drawn at the zoom.
 */
export function imageBox(natural: Size, room: Size, zoom: number | null, sideways: boolean): { width: number; height: number; imageWidth: number; imageHeight: number; scale: number } {
  const across = sideways ? natural.h : natural.w;
  const down = sideways ? natural.w : natural.h;
  const scale = zoom ?? Math.min(1, room.w / Math.max(across, 1), room.h / Math.max(down, 1));
  return { width: Math.round(across * scale), height: Math.round(down * scale), imageWidth: Math.round(natural.w * scale), imageHeight: Math.round(natural.h * scale), scale };
}

/** A picture with zoom (fit, in, out) and a quarter turn either way. */
function ImageView({ url, name }: Readonly<{ url: string; name: string }>) {
  const [zoom, setZoom] = useState<number | null>(null);
  const [turn, setTurn] = useState(0);
  const [natural, setNatural] = useState<Size | null>(null);
  const [room, setRoom] = useState<Size | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = stage.current;
    if (!element) return undefined;
    const measure = () => setRoom({ w: element.clientWidth, h: Math.round(globalThis.innerHeight * 0.7) });
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const box = natural && room ? imageBox(natural, room, zoom, turn % 180 !== 0) : null;
  const fit = zoom === null;
  const shown = box?.scale ?? 1;
  return (
    <div class="mail-preview-image-wrap">
      <div class="mail-preview-tools" role="toolbar" aria-label={t('mail.preview.imageTools')}>
        <IconButton icon="zoom-out" label={t('mail.preview.zoomOut')} disabled={shown <= ZOOMS[0] + 0.001} onClick={() => setZoom(zoomStep(shown, -1))} />
        <span class="mail-preview-zoom" aria-live="polite">
          {fit ? t('mail.preview.fit') : `${Math.round(shown * 100)}%`}
        </span>
        <IconButton icon="zoom-in" label={t('mail.preview.zoomIn')} disabled={shown >= (ZOOMS.at(-1) ?? 4) - 0.001} onClick={() => setZoom(zoomStep(shown, 1))} />
        <IconButton icon="scan" label={t('mail.preview.fitToWindow')} pressed={fit} onClick={() => setZoom(null)} />
        <IconButton icon="rotate-ccw" label={t('mail.preview.rotateLeft')} onClick={() => setTurn((turn + 270) % 360)} />
        <IconButton icon="rotate-cw" label={t('mail.preview.rotateRight')} onClick={() => setTurn((turn + 90) % 360)} />
      </div>
      <div ref={stage} class="mail-preview-image-stage" data-fit={fit ? '' : undefined}>
        <div class="mail-preview-image-box" data-sized={box ? '' : undefined} style={box ? { width: `${box.width}px`, height: `${box.height}px` } : undefined}>
          <img
            class="mail-preview-image"
            src={url}
            alt={name}
            onLoad={(event) => setNatural({ w: event.currentTarget.naturalWidth, h: event.currentTarget.naturalHeight })}
            style={box ? { width: `${box.imageWidth}px`, height: `${box.imageHeight}px`, transform: `translate(-50%, -50%) rotate(${turn}deg)` } : undefined}
          />
        </div>
      </div>
    </div>
  );
}

interface Loaded {
  readonly status: 'loading' | 'ready' | 'error';
  readonly url?: string;
  readonly text?: string;
  readonly pages?: number;
  readonly progress?: number;
}

type SetLoaded = (update: (old: Loaded) => Loaded) => void;

/** Download the file and get it ready to show (attached messages load themselves). */
async function loadPreview(target: PreviewTarget, kind: PreviewKind, signal: AbortSignal, set: SetLoaded, pdfHost: { readonly current: HTMLDivElement | null }): Promise<string | null> {
  const blob = await getEngine().download(target.account, target.blobId, target.name, target.type, {
    signal,
    onProgress: (loaded, total) => set((old) => ({ ...old, progress: total ? loaded / total : undefined })),
  });
  if (signal.aborted) return null;
  if (kind === 'image') {
    const url = URL.createObjectURL(blob);
    set(() => ({ status: 'ready', url }));
    return url;
  }
  if (kind === 'text' || kind === 'markdown') {
    const text = await blob.slice(0, MAX_TEXT).text();
    set(() => ({ status: 'ready', text: blob.size > MAX_TEXT ? `${text}\n…` : text }));
    return null;
  }
  set(() => ({ status: 'ready' }));
  const host = pdfHost.current;
  if (host) await renderPdf(await blob.arrayBuffer(), host, signal, (pages) => set((old) => ({ ...old, pages })));
  return null;
}

function usePreview(target: PreviewTarget | null, kind: PreviewKind, pdfHost: { readonly current: HTMLDivElement | null }): Loaded {
  const [state, setState] = useState<Loaded>({ status: 'loading' });
  useEffect(() => {
    if (!target || !kind || kind === 'eml') return undefined;
    const controller = new AbortController();
    let objectUrl: string | null = null;
    setState({ status: 'loading' });
    loadPreview(target, kind, controller.signal, setState, pdfHost).then(
      (url) => {
        objectUrl = url;
        if (url && controller.signal.aborted) URL.revokeObjectURL(url);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        console.warn('mail: preview failed', error);
        setState({ status: 'error' });
      },
    );
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      pdfHost.current?.replaceChildren();
    };
  }, [target?.blobId, kind]);
  return state;
}

interface BodyProps {
  readonly target: PreviewTarget;
  readonly kind: PreviewKind;
  readonly state: Loaded;
  readonly pdfHost: Ref<HTMLDivElement>;
}

/** The file itself, once it's in (attached messages show their own progress). */
function PreviewBody({ target, kind, state, pdfHost }: BodyProps) {
  if (kind === 'eml') return <EmlView target={target} />;
  if (state.status === 'error') return <ErrorState title={t('mail.preview.failed')} body={t('mail.preview.failedHint')} />;
  if (kind === 'pdf') {
    return (
      <>
        {state.pages && state.pages > 50 ? <p class="mail-preview-note">{t('mail.preview.firstPages', { count: 50, total: state.pages })}</p> : null}
        <div ref={pdfHost} class="mail-preview-pdf" />
      </>
    );
  }
  if (kind === 'image' && state.url) return <ImageView url={state.url} name={target.name} />;
  if (state.text === undefined) return null;
  return kind === 'markdown' ? <MarkdownView text={state.text} name={target.name} /> : <pre class="mail-preview-text">{state.text}</pre>;
}

export function PreviewDialog({ target, onClose }: Readonly<{ target: PreviewTarget | null; onClose: () => void }>) {
  const pdfHost = useRef<HTMLDivElement>(null);
  const kind = target ? previewKind(target.type, target.name, target.size) : null;
  const state = usePreview(target, kind, pdfHost);
  if (!target) return null;
  const waiting = kind !== 'eml' && state.status === 'loading';
  return (
    <Dialog
      open
      onClose={onClose}
      title={target.name}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('mail.preview.close')}
          </Button>
          <a class="btn btn-primary btn-sm" href={downloadUrl(target.account, target.blobId, target.name)} download={target.name}>
            {t('mail.attachment.download')}
          </a>
        </>
      }
    >
      <div class="mail-preview" data-kind={kind ?? 'none'}>
        {waiting ? (
          <div class="mail-preview-wait">
            <Spinner label={t('mail.preview.loading')} />
            {state.progress === undefined ? null : <progress class="progress w-48" value={state.progress} max={1} />}
          </div>
        ) : null}
        <PreviewBody target={target} kind={kind} state={state} pdfHost={pdfHost} />
      </div>
    </Dialog>
  );
}

export function PreviewButton({ target, onOpen }: Readonly<{ target: PreviewTarget; onOpen: (target: PreviewTarget) => void }>) {
  if (!previewKind(target.type, target.name, target.size)) return null;
  return <IconButton icon="eye" size="xs" label={t('mail.attachment.preview')} onClick={() => onOpen(target)} />;
}
