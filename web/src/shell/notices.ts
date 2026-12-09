// Notifications the server sends to open tabs (Notify frames on /ws/chat, from
// live.notify on the server). While this page is in front it shows them as
// toasts and tells the service worker, so the same web push does not ring
// this device too. Hidden tabs leave it to the push.
import type { Notify } from '@contracts/wire.generated';
import type { Engine } from '@engine';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { markNoticeShown } from './pwa';
import { navigate } from './state';

export function showNotice(frame: Notify): boolean {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
  const url = frame.url;
  toast({
    message: frame.body ? `${frame.title}: ${frame.body}` : frame.title,
    tone: 'info',
    ...(url ? { action: { label: t('core.notify.open'), run: () => navigate(url) } } : {}),
  });
  markNoticeShown(frame.notifyId);
  return true;
}

export function startNotices(engine: Pick<Engine, 'onNotify'>): () => void {
  return engine.onNotify((frame) => {
    showNotice(frame);
  });
}
