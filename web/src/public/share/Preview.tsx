// A picture, video or sound from a shared link, shown over the list (loaded
// only when someone opens one).
import { Dialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { t } from '@lib/i18n';
import { fileUrl } from './api';
import type { GuestFile } from './boot';
import { baseName, previewKind } from './files';

export interface PreviewProps {
  readonly sid: string;
  readonly file: GuestFile;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onClosed: () => void;
}

export function Preview({ sid, file, open, onClose, onClosed }: Readonly<PreviewProps>) {
  const name = baseName(file.path);
  const src = fileUrl(sid, file.path, 'raw');
  const kind = previewKind(file.path);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      onClosed={onClosed}
      title={name}
      size="lg"
      footer={
        <a class="btn kit-btn btn-primary" href={fileUrl(sid, file.path, 'download')} download={name}>
          <Icon name="download" size={18} />
          {t('public-share.list.save')}
        </a>
      }
    >
      <div class="share-preview">
        {kind === 'image' ? <img class="share-preview-media" src={src} alt={name} /> : null}
        {kind === 'video' ? <video class="share-preview-media" src={src} controls preload="metadata" /> : null}
        {kind === 'audio' ? <audio src={src} controls preload="metadata" /> : null}
      </div>
    </Dialog>
  );
}
