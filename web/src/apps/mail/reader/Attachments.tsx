// A message's attachments as cards: open a preview (images, PDFs, text),
// download, save into Files, or download them all as a zip.
import { useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { MenuButton } from '@kit/menu';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import type { EmailBodyPart } from '../data/types';
import { downloadAll, downloadUrl, fileIcon, formatSize, saveToFiles, startDownload } from './attachments-data';
import { previewKind, PreviewDialog, type PreviewTarget } from './preview';

export function Attachments({ account, parts, subject }: Readonly<{ account: string; parts: readonly EmailBodyPart[]; subject: string }>) {
  const [preview, setPreview] = useState<PreviewTarget | null>(null);
  const [zipping, setZipping] = useState<string | null>(null);
  if (!parts.length) return null;
  const total = parts.reduce((sum, part) => sum + (part.size ?? 0), 0);
  return (
    <section class="mail-attachments" aria-label={t('mail.attachment.label', { count: parts.length })}>
      <div class="mail-attachments-head">
        <Icon name="paperclip" size={16} />
        <span>{t('mail.attachment.summary', { count: parts.length, size: formatSize(total) })}</span>
        {parts.length > 1 ? (
          <Button
            size="xs"
            variant="ghost"
            icon="download"
            busy={zipping !== null}
            onClick={async () => {
              setZipping('0');
              try {
                await downloadAll(account, parts, `${(subject || 'attachments').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || 'attachments'}.zip`, (done, count) => setZipping(`${done}/${count}`));
              } finally {
                setZipping(null);
              }
            }}
          >
            {zipping ? t('mail.attachment.zipping', { progress: zipping }) : t('mail.attachment.downloadAll')}
          </Button>
        ) : null}
      </div>
      <ul class="mail-attachment-list">
        {parts.map((part) => {
          const name = part.name || t('mail.attachment.unnamed');
          const type = part.type ?? 'application/octet-stream';
          const target: PreviewTarget = { account, blobId: part.blobId ?? '', name, type, size: part.size ?? 0 };
          const canPreview = !!previewKind(type, name, part.size ?? 0);
          const href = downloadUrl(account, part.blobId ?? '', name);
          return (
            <li key={part.blobId ?? name} class="mail-attachment">
              <button
                type="button"
                class="mail-attachment-main"
                title={canPreview ? t('mail.attachment.previewName', { name }) : t('mail.attachment.downloadName', { name })}
                onClick={() => {
                  if (canPreview) setPreview(target);
                  else startDownload(href, name);
                }}
              >
                <Icon name={fileIcon(type, name)} size={20} />
                <span class="mail-attachment-text">
                  <span class="mail-attachment-name">{name}</span>
                  <span class="mail-attachment-size">{formatSize(part.size ?? 0)}</span>
                </span>
              </button>
              <a class="btn btn-ghost btn-xs btn-square" href={href} download={name} aria-label={t('mail.attachment.downloadName', { name })} title={t('mail.attachment.download')}>
                <Icon name="download" size={14} />
              </a>
              <MenuButton
                icon="more-vertical"
                size="xs"
                label={t('mail.attachment.more', { name })}
                entries={[
                  ...(canPreview ? [{ id: 'preview', label: t('mail.attachment.preview'), icon: 'eye', run: () => setPreview(target) }] : []),
                  { id: 'download', label: t('mail.attachment.download'), icon: 'download', run: () => startDownload(href, name) },
                  {
                    id: 'files',
                    label: t('mail.attachment.saveToFiles'),
                    icon: 'folder-down',
                    run: async () => {
                      const saved = await saveToFiles(account, part);
                      toast({ message: t('mail.attachment.saved', { path: saved.path }), tone: 'success', action: { label: t('mail.attachment.openFiles'), run: () => navigate(`/files/${saved.path.split('/').slice(0, -1).map(encodeURIComponent).join('/')}`) } });
                    },
                  },
                ]}
              />
            </li>
          );
        })}
      </ul>
      <PreviewDialog target={preview} onClose={() => setPreview(null)} />
    </section>
  );
}
