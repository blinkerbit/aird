// Attachment previews: images, PDFs (pdf.js, loaded only when a PDF opens)
// and plain text. Nothing else is opened in the page; it downloads instead.
import { useEffect, useRef, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Dialog } from '@kit/dialog';
import { Button, IconButton } from '@kit/button';
import { Spinner, ErrorState } from '@kit/states';
import { t } from '@shell';
import { downloadUrl } from './attachments-data';

export type PreviewKind = 'image' | 'pdf' | 'text' | null;

const TEXT_TYPES = /^(?:text\/(?!html)|application\/(?:json|xml|x-yaml|yaml|x-sh|javascript|csv))/i;
const TEXT_NAMES = /\.(?:txt|log|csv|md|json|xml|ya?ml|ini|conf|cfg|sh|py|js|ts|css|tsv|ics|vcf|eml)$/i;
const IMAGE_TYPES = /^image\/(?:png|jpe?g|gif|webp|avif|bmp)$/i;
const MAX_TEXT = 1_000_000;
const MAX_PREVIEW = 30_000_000;

export function previewKind(type: string, name: string, size: number): PreviewKind {
  if (size > MAX_PREVIEW) return null;
  if (IMAGE_TYPES.test(type)) return 'image';
  if (/^application\/pdf$/i.test(type) || /\.pdf$/i.test(name)) return 'pdf';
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

export function PreviewDialog({ target, onClose }: Readonly<{ target: PreviewTarget | null; onClose: () => void }>) {
  const [state, setState] = useState<{ status: 'loading' | 'ready' | 'error'; url?: string; text?: string; pages?: number; progress?: number }>({ status: 'loading' });
  const pdfHost = useRef<HTMLDivElement>(null);
  const kind = target ? previewKind(target.type, target.name, target.size) : null;

  useEffect(() => {
    if (!target || !kind) return undefined;
    const controller = new AbortController();
    let objectUrl: string | null = null;
    setState({ status: 'loading' });
    void (async () => {
      try {
        const blob = await getEngine().download(target.account, target.blobId, target.name, target.type, {
          signal: controller.signal,
          onProgress: (loaded, total) => setState((old) => ({ ...old, progress: total ? loaded / total : undefined })),
        });
        if (controller.signal.aborted) return;
        if (kind === 'image') {
          objectUrl = URL.createObjectURL(blob);
          setState({ status: 'ready', url: objectUrl });
        } else if (kind === 'text') {
          const text = await blob.slice(0, MAX_TEXT).text();
          setState({ status: 'ready', text: blob.size > MAX_TEXT ? `${text}\n…` : text });
        } else {
          setState({ status: 'ready' });
          const host = pdfHost.current;
          if (host) await renderPdf(await blob.arrayBuffer(), host, controller.signal, (pages) => setState((old) => ({ ...old, pages })));
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          console.warn('mail: preview failed', error);
          setState({ status: 'error' });
        }
      }
    })();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      pdfHost.current?.replaceChildren();
    };
  }, [target?.blobId, kind]);

  if (!target) return null;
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
        {state.status === 'loading' ? (
          <div class="mail-preview-wait">
            <Spinner label={t('mail.preview.loading')} />
            {state.progress !== undefined ? <progress class="progress w-48" value={state.progress} max={1} /> : null}
          </div>
        ) : null}
        {state.status === 'error' ? <ErrorState title={t('mail.preview.failed')} body={t('mail.preview.failedHint')} /> : null}
        {kind === 'image' && state.url ? <img class="mail-preview-image" src={state.url} alt={target.name} /> : null}
        {kind === 'text' && state.text !== undefined ? <pre class="mail-preview-text">{state.text}</pre> : null}
        {kind === 'pdf' ? (
          <>
            {state.pages && state.pages > 50 ? <p class="mail-preview-note">{t('mail.preview.firstPages', { count: 50, total: state.pages })}</p> : null}
            <div ref={pdfHost} class="mail-preview-pdf" />
          </>
        ) : null}
      </div>
    </Dialog>
  );
}

export function PreviewButton({ target, onOpen }: Readonly<{ target: PreviewTarget; onOpen: (target: PreviewTarget) => void }>) {
  if (!previewKind(target.type, target.name, target.size)) return null;
  return <IconButton icon="eye" size="xs" label={t('mail.attachment.preview')} onClick={() => onOpen(target)} />;
}
