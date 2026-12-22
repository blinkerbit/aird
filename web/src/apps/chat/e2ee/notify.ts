// Chat's in-page toasts for end-to-end chats (docs/build-notes/e2ee-built-D.md
// "Toasts"). The socket's chat_notify frame carries general words ("New
// message from Asha") and, beside them, the sealed push the sender's device
// made (format §8). This opens it here with the space's push key
// (lib/e2ee openPush, the same checks as the service worker), or gives null
// so the toast keeps the general words. A collab toast about an end-to-end
// list, poll or meeting has its title sealed; that opens here too.
import type { SealedPush } from '@lib/e2ee';
import { loadLib } from './lib';
import { isSealedValue } from './state';

/** How long a toast waits for its words before it shows the general ones. */
export const OPEN_WAIT_MS = 3000;

export interface ToastWords {
  readonly title: string;
  readonly body: string;
  readonly url?: string;
}

function inTime<T>(work: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((done) => {
    const timer = setTimeout(() => done(null), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        done(value);
      },
      () => {
        clearTimeout(timer);
        done(null);
      },
    );
  });
}

/** The words of a sealed push, opened on this device, or null (keys not on here, a bad or foreign push, too slow). */
export async function openToast(sealed: SealedPush, waitMs = OPEN_WAIT_MS): Promise<ToastWords | null> {
  const open = async (): Promise<ToastWords | null> => {
    const lib = await loadLib();
    if (lib.e2ee.state.value !== 'on') return null;
    return lib.space(sealed.space).openPush(sealed);
  };
  return inTime(open(), waitMs);
}

/** Where a collab item's sealed title opens (docs/build-notes/e2ee-built-G.md "Where titles open"). */
function titleField(kind: string): string {
  return kind === 'poll' ? 'question' : 'title';
}

const KINDS = new Set(['list', 'poll', 'meet']);

/**
 * A collab toast's sender and preview with the item's sealed title opened
 * (`fallback` words when it can't be), or null when nothing in it is sealed.
 */
export async function openCollabToast(
  frame: Readonly<Record<string, unknown>>,
  fallback: string,
  waitMs = OPEN_WAIT_MS,
): Promise<{ sender: string; preview: string } | null> {
  const title = typeof frame['title'] === 'string' ? frame['title'] : '';
  const kind = typeof frame['collab_kind'] === 'string' ? frame['collab_kind'] : '';
  const id = typeof frame['collab_id'] === 'string' ? frame['collab_id'] : '';
  if (!isSealedValue(title) || !KINDS.has(kind) || !id) return null;
  const opened = await inTime(
    (async () => {
      const lib = await loadLib();
      if (lib.e2ee.state.value !== 'on') return null;
      return lib.openSafe(lib.space(`${kind}:${id}`), titleField(kind), title);
    })(),
    waitMs,
  );
  // openSafe gives '🔒' when it can't open it.
  const shown = opened && opened !== '🔒' ? opened : fallback;
  const swap = (text: unknown): string => (typeof text === 'string' ? text.split(title).join(shown) : '');
  return { sender: swap(frame['sender']) || shown, preview: swap(frame['preview']) };
}
