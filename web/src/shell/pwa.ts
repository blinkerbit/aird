// The service worker (/sw.js, shared with the old pages; see
// aird/static/js/sw.js). The new app registers it too, follows its
// "open this page" messages, and clears its cached pages on sign-out.
import { navigate } from './state';

function worker(): ServiceWorkerContainer | null {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? navigator.serviceWorker : null;
}

/** Register once the page is idle; a waiting update takes over straight away (files are hashed). */
export function startServiceWorker(): void {
  const sw = worker();
  if (!sw) return;
  sw.addEventListener('message', (event: MessageEvent<{ type?: string; url?: string }>) => {
    if (event.data?.type === 'aird-navigate' && typeof event.data.url === 'string') navigate(event.data.url);
  });
  const register = () => {
    sw.register('/sw.js', { scope: '/', updateViaCache: 'none' })
      .then((registration) => {
        const activate = () => registration.waiting?.postMessage({ type: 'aird-skip-waiting' });
        activate();
        registration.addEventListener('updatefound', () => {
          registration.installing?.addEventListener('statechange', activate);
        });
      })
      .catch(() => undefined);
  };
  if ('requestIdleCallback' in globalThis) requestIdleCallback(register, { timeout: 4000 });
  else setTimeout(register, 1500);
}

/** This page showed notification *id*, so the service worker skips its web push. */
export function markNoticeShown(id: string): void {
  worker()?.controller?.postMessage({ type: 'aird-notify-shown', notify_id: id });
}

/** Forget cached pages (sign-out): the next person on this device must not see them. */
export function clearCachedPages(): void {
  worker()?.controller?.postMessage({ type: 'aird-clear-pages' });
}
