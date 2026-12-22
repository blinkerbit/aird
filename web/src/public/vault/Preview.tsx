// One file of a guest link, decrypted in this page and shown over the list:
// pictures, video, sound and PDFs as blob: URLs of a fixed safe type, text as
// text. Files above SHOW_MAX_BYTES (and kinds the browser can't show) only
// download: there is no service worker here to stream them.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { Spinner } from '@kit/states';
import { t } from '@lib/i18n';
import { previewKind, safeType, SHOW_MAX_BYTES, TEXT_MAX_BYTES, type PreviewKind } from './kinds';
import type { GuestItem } from './model';
import { readBlob, saveObject } from './save';

type Shown =
  | { readonly status: 'loading'; readonly percent: number }
  | { readonly status: 'media'; readonly kind: Exclude<PreviewKind, 'text'>; readonly url: string }
  | { readonly status: 'text'; readonly text: string; readonly cut: boolean }
  | { readonly status: 'download'; readonly why: 'none' | 'tooBig' }
  | { readonly status: 'failed' };

function percentOf(done: number, total: number): number {
  return total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 100;
}

function Media({ kind, url, name }: Readonly<{ kind: Exclude<PreviewKind, 'text'>; url: string; name: string }>) {
  switch (kind) {
    case 'image':
      return <img class="mx-auto max-h-[70vh] max-w-full rounded-box object-contain" src={url} alt={name} />;
    case 'video':
      return <video class="mx-auto max-h-[70vh] max-w-full rounded-box" src={url} controls />;
    case 'audio':
      return <audio class="w-full" src={url} controls />;
    default:
      return <iframe class="h-[70vh] w-full rounded-box border-0 bg-base-200" src={url} title={name} />;
  }
}

export function Preview({ item, open, onClose, onClosed }: Readonly<{ item: GuestItem; open: boolean; onClose: () => void; onClosed: () => void }>) {
  const kind = previewKind(item.name, item.type);
  const [shown, setShown] = useState<Shown>({ status: 'loading', percent: 0 });

  useEffect(() => {
    const object = item.object;
    if (!object || !kind) {
      setShown({ status: 'download', why: 'none' });
      return undefined;
    }
    let live = true;
    let url: string | null = null;
    void (async () => {
      try {
        const size = await object.plainSize();
        if (kind === 'text') {
          const blob = await readBlob(object, 'text/plain', undefined, TEXT_MAX_BYTES);
          if (live) setShown({ status: 'text', text: await blob.text(), cut: size > TEXT_MAX_BYTES });
          return;
        }
        if (size > SHOW_MAX_BYTES) {
          if (live) setShown({ status: 'download', why: 'tooBig' });
          return;
        }
        const blob = await readBlob(object, safeType(kind, item.name, item.type), (done, total) => {
          if (live) setShown({ status: 'loading', percent: percentOf(done, total) });
        });
        if (!live) return;
        url = URL.createObjectURL(blob);
        setShown({ status: 'media', kind, url });
      } catch {
        if (live) setShown({ status: 'failed' });
      }
    })();
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [item]);

  let body;
  switch (shown.status) {
    case 'loading':
      body = (
        <div class="flex flex-col items-center gap-3 py-10" role="status">
          <Spinner label={t('public-vault.preview.decrypting', { percent: shown.percent })} />
          <progress class="progress progress-primary w-56" max={100} value={shown.percent} />
        </div>
      );
      break;
    case 'media':
      body = <Media kind={shown.kind} url={shown.url} name={item.name} />;
      break;
    case 'text':
      body = (
        <div class="flex flex-col gap-2">
          <pre class="max-h-[65vh] overflow-auto whitespace-pre-wrap break-words rounded-box bg-base-200 p-3 text-sm">{shown.text}</pre>
          {shown.cut ? <p class="text-sm text-fg-muted">{t('public-vault.preview.cut')}</p> : null}
        </div>
      );
      break;
    case 'download':
      body = <p class="py-6 text-center text-fg-muted">{t(shown.why === 'tooBig' ? 'public-vault.preview.tooBig' : 'public-vault.preview.none')}</p>;
      break;
    default:
      body = (
        <p class="py-6 text-center text-fg-error" role="alert">
          {t('public-vault.preview.failed')}
        </p>
      );
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      onClosed={onClosed}
      title={item.name}
      size="lg"
      footer={
        item.object ? (
          <Button variant="primary" icon="download" onClick={() => (item.object ? saveObject(item.object, item.name) : undefined)}>
            {t('public-vault.preview.download')}
          </Button>
        ) : null
      }
    >
      {body}
    </Dialog>
  );
}
