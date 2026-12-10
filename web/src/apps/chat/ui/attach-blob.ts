// The Android app hands images to the page (keyboard stickers, shared photos)
// by calling window.__AIRD_ATTACH_BLOB__(name, mime, base64), as on the old
// chat page. They go into whichever composer is on screen.
import { toast } from '@kit/toast';
import { t } from '@shell';
import { stageFiles } from './composer-state';

type AttachBlob = (name: string, mime: string, b64: string) => void;
type Host = { __AIRD_ATTACH_BLOB__?: AttachBlob };

export function fileFromBase64(name: string, mime: string, b64: string): File {
  const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  return new File([bytes], name || 'sticker.png', { type: mime || 'image/png' });
}

/** Install the hook; `composerKey` says which composer is open (null: none). */
export function installAttachBlob(composerKey: () => string | null): () => void {
  const host = globalThis as Host;
  const hook: AttachBlob = (name, mime, b64) => {
    const key = composerKey();
    if (!key) {
      toast({ message: t('chat.screen.attachPickFirst'), tone: 'warning' });
      return;
    }
    try {
      stageFiles(key, [fileFromBase64(name, mime, b64)]);
    } catch {
      toast({ message: t('chat.screen.attachFailed'), tone: 'error' });
    }
  };
  host.__AIRD_ATTACH_BLOB__ = hook;
  return () => {
    if (host.__AIRD_ATTACH_BLOB__ === hook) delete host.__AIRD_ATTACH_BLOB__;
  };
}
