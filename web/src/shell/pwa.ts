// The service worker (/sw.js, shared with the old pages; see
// aird/static/js/sw.js). The new app registers it too, follows its
// "open this page" messages, and clears its cached pages on sign-out.
import { isBusy } from '@lib/busy';
import { navigate } from './state';

/** How often a waiting update asks again while work runs (as the old pages did). */
const BUSY_RETRY_MS = 5000;

function worker(): ServiceWorkerContainer | null {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? navigator.serviceWorker : null;
}

/**
 * Register once the page is idle. A waiting update takes over straight away
 * (files are hashed), unless work that runs through the worker (an upload, a
 * call) is under way: then it waits for that to finish.
 */
export function startServiceWorker(): void {
  const sw = worker();
  if (!sw) return;
  sw.addEventListener('message', (event: MessageEvent<{ type?: string; url?: string }>) => {
    if (event.data?.type === 'aird-navigate' && typeof event.data.url === 'string') navigate(event.data.url);
  });
  const register = () => {
    sw.register('/sw.js', { scope: '/', updateViaCache: 'none' })
      .then((registration) => {
        let retry: ReturnType<typeof setTimeout> | undefined;
        const activate = (): void => {
          if (!registration.waiting) return;
          if (isBusy()) {
            retry ??= setTimeout(() => {
              retry = undefined;
              activate();
            }, BUSY_RETRY_MS);
            return;
          }
          registration.waiting.postMessage({ type: 'aird-skip-waiting' });
        };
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
