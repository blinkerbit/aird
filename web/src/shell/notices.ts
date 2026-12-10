// Notifications the server sends to open tabs (Notify frames on /ws/chat, from
// live.notify on the server). One tab in front shows each: as a toast, or the
// way a section registered for its kind (a calendar alert with Snooze). It
// tells the service worker, so the same web push does not ring this device
// too. Hidden tabs leave it to the push.
//
// A section's always-on layer registers its kinds:
//
//   useEffect(() => registerNoticeRenderer('calendar.alert', (notice) => {
//     toast({ message: notice.title, timeoutMs: 0, action: join(notice), actions: [snooze(notice)] });
//   }), []);                        // return false to get the plain toast instead
import type { Notify, NotifyKind } from '@contracts/wire.generated';
import type { Engine } from '@engine';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { markNoticeShown } from './pwa';
import { navigate } from './state';

/** Shows a notice its own way. Return false to show the toast instead. */
export type NoticeRenderer = (notice: Notify) => boolean | void;

const renderers = new Map<NotifyKind, NoticeRenderer>();

/**
 * Show notices of one kind ('calendar.alert') your own way instead of the
 * toast. Returns the unregister function. A later renderer for the same kind
 * replaces the earlier one.
 */
export function registerNoticeRenderer(kind: NotifyKind, render: NoticeRenderer): () => void {
  renderers.set(kind, render);
  return () => {
    if (renderers.get(kind) === render) renderers.delete(kind);
  };
}

/** How long the tab showing a notice keeps it from the person's other tabs. */
const CLAIM_MS = 10_000;

function browserLocks(): LockManager | null {
  return typeof navigator !== 'undefined' && 'locks' in navigator ? navigator.locks : null;
}

/** One tab shows each notice: the first in front to take its lock. Without Web Locks, every tab does. */
function claim(locks: LockManager | null, id: string): Promise<boolean> {
  if (!locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    locks
      .request(`aird.notice.${id}`, { ifAvailable: true }, async (lock) => {
        resolve(lock !== null);
        if (lock) await new Promise((done) => setTimeout(done, CLAIM_MS));
      })
      .catch(() => resolve(true));
  });
}

function rendered(notice: Notify): boolean {
  const render = renderers.get(notice.kind);
  if (!render) return false;
  try {
    return render(notice) !== false;
  } catch (error) {
    // The person still gets the toast.
    console.error('aird notice renderer:', notice.kind, error);
    return false;
  }
}

function showToast(notice: Notify): void {
  const url = notice.url;
  toast({
    message: notice.body ? `${notice.title}: ${notice.body}` : notice.title,
    tone: 'info',
    ...(url ? { action: { label: t('core.notify.open'), run: () => navigate(url) } } : {}),
  });
}

/** Show a notice in this tab if it is in front and no other tab took it. True when shown here. */
export async function showNotice(notice: Notify, locks: LockManager | null = browserLocks()): Promise<boolean> {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
  if (!(await claim(locks, notice.notifyId))) return false;
  if (!rendered(notice)) showToast(notice);
  markNoticeShown(notice.notifyId);
  return true;
}

export function startNotices(engine: Pick<Engine, 'onNotify'>, locks: LockManager | null = browserLocks()): () => void {
  return engine.onNotify((notice) => {
    void showNotice(notice, locks);
  });
}
