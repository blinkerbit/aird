// A file reference's peek, its large view, and "Find by name".
//
// Your own file is read from Files now (its size and date), with its
// thumbnail or first page, Download, and in the large view the file viewer
// itself (pictures zoom, PDFs scroll, films play, text shows). Someone else's
// comes through the copy they shared with the place (the bytes are read from
// their file each time, so it is always the current one), with the same
// pictures and Download. A reference whose file was renamed or moved outside
// Aird reads "Moved or deleted"; its owner can look for the file by name and
// point the reference at the one they pick.
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { RefPeekProps, RefViewProps, ResolvedRef } from '@contracts/refs';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { openSharedCopy, openSharedFile, type SharedCopy } from '@kit/ref';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { formatSize, parentPath } from '@lib/files';
import { t } from '@lib/i18n';
import { fetchShare, refsUser, resolveNow, shareFileUrl } from '@lib/refs';
import { allowed } from '../data/refs';
import { fullDate } from '../data/format';
import { previewOf, extensionOf } from '../data/kinds';
import { rawUrl } from '../data/api';
import { downloadFile } from '../data/transfers';
import type { FileEntry } from '../data/types';
import { ImageView, NoPreview, PdfFrom, PlayerView } from '../viewer/MediaViews';
import { TextView } from '../viewer/TextView';
import { registerFilesIcons } from '../icons';
import { fileKindIcon, fileSubtitle, fileTarget, findFiles, relinkFile, statFile, type FoundFile, type RefGoneProps } from '../refs';

/** First pages drawn in a peek only for PDFs up to this size (the whole file is read). */
const PEEK_PDF_BYTES = 20 * 1024 * 1024;
/** Text shown from someone else's file, at most. */
const SHARED_TEXT_BYTES = 256 * 1024;
/** Pictures the shared copy serves inline (others download). */
const INLINE_IMAGES = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif']);

type Detail =
  | { readonly state: 'loading' }
  | { readonly state: 'missing' }
  | { readonly state: 'failed' }
  /** Yours: read from Files. */
  | { readonly state: 'own'; readonly file: FileEntry }
  /** Someone else's, through the copy shared with the place. */
  | { readonly state: 'shared'; readonly file: FileEntry; readonly url: string; readonly owner: string };

function entryOf(file: Pick<FoundFile, 'path' | 'name' | 'size' | 'modified'>): FileEntry {
  return { path: file.path, name: file.name, isDir: false, size: file.size, childCount: null, modified: file.modified, shared: false, tags: [] };
}

interface ShareCopy {
  readonly id?: string;
  readonly owner?: string;
  readonly snapshot?: { readonly path?: unknown; readonly name?: unknown; readonly size?: unknown; readonly e2e?: unknown };
  readonly space?: string;
  readonly field?: string;
}

/**
 * End to end: a copy shared with an end-to-end place is sealed, and its file
 * is ciphertext. Both open on this device; the file becomes an object URL
 * (revoked when the peek closes). Rejects when this device can't open it.
 */
async function openedCopy(copy: ShareCopy, shareId: string, url: string, signal: AbortSignal): Promise<{ copy: ShareCopy; url: string }> {
  if (!copy.snapshot || !('e2e' in copy.snapshot)) return { copy, url };
  const share = { ...copy, id: copy.id || shareId, snapshot: copy.snapshot } as SharedCopy;
  const opened = await openSharedCopy(share);
  const cipher = await getEngine().http.get<Blob>(url, { expect: 'blob', timeoutMs: 0, signal });
  const plain = await openSharedFile(share, cipher);
  return { copy: opened, url: URL.createObjectURL(plain) };
}

async function readDetail(item: ResolvedRef, signal: AbortSignal): Promise<Detail> {
  const target = fileTarget(item);
  if (!target) return { state: 'missing' };
  if ('own' in target) {
    const file = await statFile(target.own, signal);
    return file ? { state: 'own', file: entryOf(file) } : { state: 'missing' };
  }
  const { copy, url } = await openedCopy(await fetchShare<ShareCopy>(target.share, signal), target.share, shareFileUrl(target.share, 0), signal);
  const snap = copy.snapshot ?? {};
  const path = typeof snap.path === 'string' ? snap.path : item.title;
  const name = typeof snap.name === 'string' && snap.name ? snap.name : item.title;
  const size = typeof snap.size === 'number' ? snap.size : 0;
  return { state: 'shared', file: entryOf({ path, name, size, modified: 0 }), url, owner: copy.owner ?? item.owner ?? '' };
}

function useDetail(item: ResolvedRef): Detail {
  const [detail, setDetail] = useState<Detail>({ state: 'loading' });
  const key = `${item.shareId ?? ''}|${item.entity?.id ?? ''}|${item.title}`;
  useEffect(() => {
    registerFilesIcons();
    const stop = new AbortController();
    setDetail({ state: 'loading' });
    readDetail(item, stop.signal).then(
      (next) => {
        if (!stop.signal.aborted) setDetail(next);
      },
      () => {
        if (!stop.signal.aborted) setDetail({ state: 'failed' });
      },
    );
    return () => stop.abort();
  }, [key]);
  // An opened end-to-end copy is an object URL: let it go with the peek.
  useEffect(() => {
    const url = detail.state === 'shared' ? detail.url : '';
    return url.startsWith('blob:') ? () => URL.revokeObjectURL(url) : undefined;
  }, [detail]);
  return detail;
}

/** Download: through Files for your own file, the shared copy's link for anyone else's. */
function DownloadButton({ detail }: Readonly<{ detail: Extract<Detail, { file: FileEntry }> }>) {
  const label = t('files.action.download');
  if (detail.state === 'shared') {
    return (
      <a class="btn btn-sm btn-soft kit-btn" href={detail.url} download={detail.file.name}>
        <Icon name="download" size={16} />
        {label}
      </a>
    );
  }
  if (!allowed('file_download')) return null;
  return (
    <Button size="sm" variant="soft" icon="download" onClick={() => downloadFile(detail.file.path, detail.file.name)}>
      {label}
    </Button>
  );
}

/** Your picture's thumbnail (made by Files' server). */
function thumbOf(file: FileEntry): string {
  return `/api/file-thumbs?${new URLSearchParams({ path: file.path, size: '256', v: String(Math.round(file.modified / 1000)) }).toString()}`;
}

/** Someone else's picture, when the shared copy shows it in the page. */
function sharedPicture(url: string, extension: string): string | null {
  return INLINE_IMAGES.has(extension) ? url : null;
}

/** A picture of the file for the peek: its thumbnail, its first page, or its icon. */
function Picture({ detail }: Readonly<{ detail: Extract<Detail, { file: FileEntry }> }>) {
  const [failed, setFailed] = useState(false);
  const { file } = detail;
  const preview = previewOf(file.name);
  const extension = extensionOf(file.name);
  let picture: ComponentChildren = null;
  if (!failed && preview === 'image' && extension !== 'svg') {
    const src = detail.state === 'own' ? thumbOf(file) : sharedPicture(detail.url, extension);
    if (src) picture = <img src={src} alt="" class="files-ref-thumb" loading="lazy" decoding="async" onError={() => setFailed(true)} />;
  } else if (preview === 'pdf' && file.size > 0 && file.size <= PEEK_PDF_BYTES) {
    picture = (
      <div class="files-ref-page">
        <PdfFrom url={detail.state === 'own' ? rawUrl(file.path) : detail.url} entry={file} pages={1} />
      </div>
    );
  }
  if (!picture) {
    return (
      <span class="files-ref-icon" aria-hidden="true">
        <Icon name={fileKindIcon(file.name)} size={28} />
      </span>
    );
  }
  return <div class="files-ref-picture">{picture}</div>;
}

function Facts({ detail }: Readonly<{ detail: Extract<Detail, { file: FileEntry }> }>) {
  const { file } = detail;
  return (
    <div class="flex min-w-0 flex-col gap-0.5">
      <p class="truncate font-medium" title={file.name}>
        {file.name}
      </p>
      <p class="text-fg-muted truncate text-sm">
        {detail.state === 'own'
          ? fileSubtitle({ folder: parentPath(file.path), size: file.size })
          : t('files.ref.sharedBy', { name: detail.owner || t('files.ref.someone'), size: formatSize(file.size) })}
      </p>
      {detail.state === 'own' && file.modified ? <p class="text-fg-muted text-xs">{t('files.ref.changed', { date: fullDate(file.modified) })}</p> : null}
    </div>
  );
}

function Missing() {
  return (
    <p class="text-fg-muted flex items-center gap-2 text-sm">
      <Icon name="trash" size={16} />
      {t('core.refs.gone.file')}
    </p>
  );
}

/** The peek: a picture of the file, its name, size and date, and Download. */
export default function FilePeek({ item }: Readonly<RefPeekProps>) {
  const detail = useDetail(item);
  if (detail.state === 'loading') return <Skeleton lines={3} />;
  if (detail.state === 'missing') return <Missing />;
  if (detail.state === 'failed') return <ErrorState title={t('files.ref.failed')} />;
  return (
    <div class="files-ref flex flex-col gap-2" data-state={detail.state}>
      <Picture detail={detail} />
      <div class="flex items-center gap-2">
        <Facts detail={detail} />
        <span class="ms-auto shrink-0">
          <DownloadButton detail={detail} />
        </span>
      </div>
    </div>
  );
}

/** Someone else's text file, read from the shared copy (the first part of a long one). */
function SharedText({ url }: Readonly<{ url: string }>) {
  const [body, setBody] = useState<{ text: string; cut: boolean } | 'loading' | 'failed'>('loading');
  useEffect(() => {
    const stop = new AbortController();
    getEngine()
      .http.get<Blob>(url, { expect: 'blob', signal: stop.signal, timeoutMs: 0 })
      .then(async (blob) => ({ text: await blob.slice(0, SHARED_TEXT_BYTES).text(), cut: blob.size > SHARED_TEXT_BYTES }))
      .then(setBody, () => {
        if (!stop.signal.aborted) setBody('failed');
      });
    return () => stop.abort();
  }, [url]);
  if (body === 'loading') return <Skeleton lines={8} />;
  if (body === 'failed') return <ErrorState title={t('files.ref.failed')} />;
  return (
    <div class="files-ref-text">
      <pre>{body.text}</pre>
      {body.cut ? <p class="text-fg-muted text-sm">{t('files.ref.textCut')}</p> : null}
    </div>
  );
}

function SharedBody({ detail }: Readonly<{ detail: Extract<Detail, { state: 'shared' }> }>) {
  const [failed, setFailed] = useState(false);
  const { file, url } = detail;
  const preview = previewOf(file.name);
  const extension = extensionOf(file.name);
  const none = (
    <EmptyState icon={fileKindIcon(file.name)} title={t('files.media.noPreview')} body={t('files.media.noPreviewBody', { size: formatSize(file.size) })} action={<DownloadButton detail={detail} />} />
  );
  if (failed) return none;
  if (preview === 'image' && INLINE_IMAGES.has(extension)) {
    return (
      <div class="files-ref-image">
        <img src={url} alt={file.name} onError={() => setFailed(true)} />
      </div>
    );
  }
  if (preview === 'pdf') return <PdfFrom url={url} entry={file} />;
  if (preview === 'video') {
    return (
      <div class="files-player files-player-video">
        <video src={url} controls preload="metadata" playsInline onError={() => setFailed(true)}>
          <track kind="captions" />
        </video>
      </div>
    );
  }
  if (preview === 'audio') {
    return (
      <div class="files-player files-player-audio">
        <audio src={url} controls preload="metadata" onError={() => setFailed(true)} />
      </div>
    );
  }
  if (preview === 'text') return <SharedText url={url} />;
  return none;
}

/** Your own file, in Files' viewer. */
function OwnBody({ file }: Readonly<{ file: FileEntry }>) {
  const [asText, setAsText] = useState(false);
  const preview = asText ? 'text' : previewOf(file.name);
  switch (preview) {
    case 'text':
      return <TextView entry={file} query={{}} onFollow={() => undefined} onBinary={() => setAsText(false)} />;
    case 'image':
      return <ImageView key={file.path} entry={file} />;
    case 'pdf':
      return <PdfFrom url={rawUrl(file.path)} entry={file} />;
    case 'video':
    case 'audio':
      return <PlayerView entry={file} kind={preview} />;
    default:
      return <NoPreview entry={file} onText={file.size <= 50 * 1024 * 1024 ? () => setAsText(true) : undefined} />;
  }
}

/** The large view: the file itself, with its name, size and Download above it. */
export function FileView({ item }: Readonly<RefViewProps>) {
  const detail = useDetail(item);
  if (detail.state === 'loading') return <Skeleton lines={8} />;
  if (detail.state === 'missing') return <Missing />;
  if (detail.state === 'failed') return <ErrorState title={t('files.ref.failed')} />;
  return (
    <div class="files-ref-view flex min-h-0 flex-col gap-3" data-state={detail.state}>
      <div class="flex items-center gap-2">
        <Facts detail={detail} />
        <span class="ms-auto shrink-0">
          <DownloadButton detail={detail} />
        </span>
      </div>
      <div class="files-ref-body">{detail.state === 'own' ? <OwnBody file={detail.file} /> : <SharedBody detail={detail} />}</div>
    </div>
  );
}

type Finding = { readonly state: 'idle' } | { readonly state: 'looking' } | { readonly state: 'found'; readonly files: readonly FoundFile[] } | { readonly state: 'failed' };

/**
 * "Find by name", under "Moved or deleted file": your files named like the one
 * the reference was to; pick one and the reference points at it from now on.
 * Only for the reference's owner (nobody else may move it).
 */
export function FindByName({ token, item }: Readonly<RefGoneProps>) {
  const [finding, setFinding] = useState<Finding>({ state: 'idle' });
  const me = refsUser();
  if (!item.title || (item.owner && me && item.owner !== me)) return null;

  const look = async () => {
    setFinding({ state: 'looking' });
    try {
      // The name it had, then without its extension (a file saved again as .docx, say).
      let files = await findFiles(item.title.trim(), 6);
      const stem = item.title.replace(/\.[^.]+$/, '');
      if (!files.length && stem && stem !== item.title) files = await findFiles(stem, 6);
      setFinding({ state: 'found', files });
    } catch (error) {
      setFinding({ state: 'failed' });
      throw error;
    }
  };
  const pick = async (file: FoundFile) => {
    try {
      await relinkFile(token.name, file.path);
    } catch (error) {
      toast({ message: t('files.ref.relinkFailed'), tone: 'error' });
      throw error;
    }
    toast({ message: t('files.ref.relinked', { name: file.name }), tone: 'success' });
    await resolveNow([token], { force: true });
  };

  if (finding.state === 'idle' || finding.state === 'looking') {
    return (
      <Button size="sm" variant="soft" icon="search" busy={finding.state === 'looking'} onClick={look}>
        {t('files.ref.findByName')}
      </Button>
    );
  }
  if (finding.state === 'failed') {
    return (
      <Button size="sm" variant="soft" icon="refresh" onClick={look}>
        {t('files.ref.findAgain')}
      </Button>
    );
  }
  if (!finding.files.length) return <p class="text-fg-muted text-sm">{t('files.ref.noneFound', { name: item.title })}</p>;
  return (
    <div class="flex flex-col gap-1">
      <p class="text-fg-muted text-sm">{t('files.ref.pickOne')}</p>
      <ul class="files-ref-found">
        {finding.files.map((file) => (
          <li key={file.path}>
            <Button size="sm" variant="ghost" icon={fileKindIcon(file.name)} class="files-ref-found-item" onClick={() => pick(file)}>
              <span class="flex min-w-0 flex-col items-start">
                <span class="truncate">{file.name}</span>
                <span class="text-fg-muted truncate text-xs">{fileSubtitle(file)}</span>
              </span>
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
