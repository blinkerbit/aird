// A file of Encrypted storage, opened on this device: pictures, PDFs and
// text decrypted in the page; video and audio streamed through the service
// worker's /__e2ee/<token> (decrypted part by part as they play), or
// decrypted whole when no worker controls the page. Text files of the
// person's own can be edited: decrypt, edit, encrypt, upload.
import { useEffect, useRef, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { TextArea } from '@kit/field';
import { Icon } from '@kit/icons';
import { EmptyState, ErrorState, Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { formatSize } from '@lib/files';
import { t } from '@lib/i18n';
import { navigate } from '@shell';
import { fileKeyOf } from '@lib/e2ee/files/decrypt';
import { cipherSizeOf, HEADER_BYTES, SEG } from '@lib/e2ee/files/format';
import { me, objectUrl, type FolderView } from './data';
import { feedOnView } from './feed';
import { cipherFetcher, downloadEntry, keyOf, readFile, saveText } from './ops';
import type { FileEntry } from './model';
import { openStream } from './stream';
import { isTextLike } from './text';

/** Pictures, PDFs and text shown in the page up to this size (bigger: download). */
const VIEW_MAX = 200 * 1024 * 1024;
/** Text shown (and edited) up to this size. */
const TEXT_MAX = 5 * 1024 * 1024;
/** PDF pages drawn at most. */
const PDF_PAGES = 60;
/** A file opened here goes into this device's search a moment after it shows (its first page draws first). */
const FEED_DELAY_MS = 1_500;

type Kind = 'image' | 'pdf' | 'text' | 'video' | 'audio' | 'other';

function kindOf(entry: FileEntry): Kind {
  if (/^image\/(jpeg|png|webp|gif|bmp|avif)$/i.test(entry.type)) return 'image';
  if (entry.type === 'application/pdf') return 'pdf';
  if (entry.type.startsWith('video/')) return 'video';
  if (entry.type.startsWith('audio/')) return 'audio';
  if (isTextLike(entry.name, entry.type)) return 'text';
  return 'other';
}

export function VaultViewer({ view, id, entry, back }: Readonly<{ view: FolderView; id: string; entry: FileEntry; back: string }>) {
  const kind = kindOf(entry);
  const editing = new URLSearchParams(location.search).get('edit') === '1' && kind === 'text' && view.owner === me();
  return (
    <div class="vault-viewer">
      <header class="vault-viewer-top">
        <Button icon="arrow-left" variant="ghost" onClick={() => navigate(back)}>
          {t('files.vault.back')}
        </Button>
        <h1 class="vault-viewer-name">
          <Icon name="lock" size={16} /> {entry.name}
        </h1>
        <span class="vault-viewer-size">{formatSize(entry.size)}</span>
        <Button icon="download" variant="secondary" onClick={() => downloadEntry(view, id)}>
          {t('files.vault.download')}
        </Button>
      </header>
      <div class="vault-viewer-body">
        {editing ? <TextEditor view={view} id={id} entry={entry} back={back} /> : <Body view={view} id={id} entry={entry} kind={kind} />}
      </div>
    </div>
  );
}

function Body({ view, id, entry, kind }: Readonly<{ view: FolderView; id: string; entry: FileEntry; kind: Kind }>) {
  if (kind === 'video' || kind === 'audio') return <MediaView view={view} id={id} entry={entry} kind={kind} />;
  if (kind === 'other') return <EmptyState icon="file" title={t('files.vault.noPreview')} body={t('files.vault.noPreviewBody')} />;
  if (entry.size > (kind === 'text' ? TEXT_MAX : VIEW_MAX)) return <EmptyState icon="file" title={t('files.vault.tooBig')} body={t('files.vault.noPreviewBody')} />;
  return <DecryptedView view={view} id={id} entry={entry} kind={kind} />;
}

function useDecrypted(view: FolderView, id: string): { blob: Blob | null; error: boolean; progress: number } {
  const [state, setState] = useState<{ blob: Blob | null; error: boolean; progress: number }>({ blob: null, error: false, progress: 0 });
  useEffect(() => {
    let live = true;
    readFile(view, id, (loaded, total) => live && setState((old) => ({ ...old, progress: total ? loaded / total : 0 }))).then(
      (blob) => {
        // Opened here: its words go into this device's search, if they aren't there yet.
        const entry = view.manifest.entries[id];
        if (entry?.kind === 'file') setTimeout(() => void feedOnView(view, id, entry, blob), FEED_DELAY_MS);
        if (live) setState({ blob, error: false, progress: 1 });
      },
      () => live && setState({ blob: null, error: true, progress: 0 }),
    );
    return () => {
      live = false;
    };
  }, [view.folder, id]);
  return state;
}

function DecryptedView({ view, id, entry, kind }: Readonly<{ view: FolderView; id: string; entry: FileEntry; kind: 'image' | 'pdf' | 'text' }>) {
  const { blob, error, progress } = useDecrypted(view, id);
  if (error) return <ErrorState title={t('files.vault.openFailed')} />;
  if (!blob) return <Spinner label={t('files.vault.decrypting', { percent: Math.round(progress * 100) })} />;
  if (kind === 'image') return <ImageView blob={blob} name={entry.name} />;
  if (kind === 'pdf') return <PdfView blob={blob} />;
  return <TextView blob={blob} />;
}

function ImageView({ blob, name }: Readonly<{ blob: Blob; name: string }>) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    const url = URL.createObjectURL(blob);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return src ? <img class="vault-image" src={src} alt={name} /> : null;
}

function TextView({ blob }: Readonly<{ blob: Blob }>) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    void blob.text().then(setText);
  }, [blob]);
  return text === null ? <Spinner /> : <pre class="vault-text">{text}</pre>;
}

interface PdfPage {
  getViewport(options: { scale: number }): { readonly width: number; readonly height: number };
  render(options: { canvas: HTMLCanvasElement; viewport: { readonly width: number; readonly height: number } }): { promise: Promise<void> };
}
interface PdfDoc {
  readonly numPages: number;
  getPage(number: number): Promise<PdfPage>;
  /** pdf.js 6 closes a document through its loading task: the document itself has no destroy(). */
  readonly loadingTask: { destroy(): Promise<void> };
}

function PdfView({ blob }: Readonly<{ blob: Blob }>) {
  const holder = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let doc: PdfDoc | null = null;
    let live = true;
    (async () => {
      await import('pdfjs-dist/build/pdf.worker.mjs');
      const pdfjs = await import('pdfjs-dist');
      doc = (await pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()), useWasm: false, isOffscreenCanvasSupported: false }).promise) as unknown as PdfDoc;
      const width = Math.min(holder.current?.clientWidth || 800, 1100);
      for (let number = 1; number <= Math.min(doc.numPages, PDF_PAGES) && live; number++) {
        const page = await doc.getPage(number);
        const base = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: (width / base.width) * (window.devicePixelRatio || 1) });
        const canvas = document.createElement('canvas');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        canvas.style.width = `${width}px`;
        canvas.className = 'vault-pdf-page';
        holder.current?.append(canvas);
        await page.render({ canvas, viewport }).promise;
      }
    })().catch(() => live && setFailed(true));
    return () => {
      live = false;
      void doc?.loadingTask.destroy().catch(() => undefined);
    };
  }, [blob]);
  if (failed) return <ErrorState title={t('files.vault.openFailed')} />;
  return <div ref={holder} class="vault-pdf" />;
}

function MediaView({ view, id, entry, kind }: Readonly<{ view: FolderView; id: string; entry: FileEntry; kind: 'video' | 'audio' }>) {
  const [src, setSrc] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let close: (() => void) | null = null;
    let live = true;
    (async () => {
      const url = objectUrl(view.owner, view.folder, id);
      const header = await cipherFetcher(url)(0, HEADER_BYTES - 1);
      const fileKey = await fileKeyOf(header, await keyOf(view, entry));
      const stream = await openStream({
        url,
        cipherSize: cipherSizeOf(entry.size),
        plainSize: entry.size,
        type: entry.type,
        header,
        fileKey,
        segment: SEG,
        fallback: () => readFile(view, id),
      });
      if (!live) {
        stream.close();
        return;
      }
      close = () => stream.close();
      setSrc(stream.src);
    })().catch(() => live && setFailed(true));
    return () => {
      live = false;
      close?.();
    };
  }, [view.folder, id]);
  if (failed) return <ErrorState title={t('files.vault.openFailed')} />;
  if (!src) return <Spinner label={t('files.loading')} />;
  return kind === 'video' ? <video class="vault-video" src={src} controls playsInline /> : <audio class="vault-audio" src={src} controls />;
}

function TextEditor({ view, id, entry, back }: Readonly<{ view: FolderView; id: string; entry: FileEntry; back: string }>) {
  const { blob, error } = useDecrypted(view, id);
  const [text, setText] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  useEffect(() => {
    if (blob) void blob.text().then(setText);
  }, [blob]);
  if (error) return <ErrorState title={t('files.vault.openFailed')} />;
  if (text === null) return <Spinner label={t('files.loading')} />;
  return (
    <div class="vault-editor">
      <TextArea
        label={t('files.vault.editLabel', { name: entry.name })}
        hideLabel
        value={text}
        onValue={(value) => {
          setText(value);
          setChanged(true);
        }}
        rows={24}
      />
      <div class="vault-editor-actions">
        <Button variant="ghost" onClick={() => navigate(back)}>
          {t('files.vault.cancel')}
        </Button>
        <Button
          icon="check"
          variant="primary"
          disabled={!changed}
          onClick={async () => {
            await saveText(view.folder, id, text);
            toast({ message: t('files.vault.saved', { name: entry.name }), tone: 'success' });
            navigate(back);
          }}
          onError={() => toast({ message: t('files.vault.saveFailed'), tone: 'error' })}
        >
          {t('files.vault.save')}
        </Button>
      </div>
    </div>
  );
}
