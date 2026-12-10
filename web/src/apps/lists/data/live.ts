// Changes made outside the new engine calls (the old Lists page while it
// lasts, reminders, meetings scheduled from items) arrive only as the chat
// socket's {type: 'collab_update', kind: 'list', id}. Ask the server to
// announce those lists' states; the engine then fetches what changed.
import { chatSocket } from '@lib/legacy/chat/socket';
import { nudge } from './store';

const WAIT_MS = 1500;

export function followOldFrames(): () => void {
  const waiting = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    timer = undefined;
    const ids = [...waiting];
    waiting.clear();
    void nudge(ids).catch(() => undefined);
  };
  const stop = chatSocket().subscribe((frame) => {
    const id = frame['id'];
    if (frame.type !== 'collab_update' || frame['kind'] !== 'list' || typeof id !== 'string' || !id) return;
    waiting.add(id);
    timer ??= setTimeout(flush, WAIT_MS);
  });
  return () => {
    stop();
    if (timer !== undefined) clearTimeout(timer);
  };
}
