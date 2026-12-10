// Votes and edits made outside the new engine calls (the old Polls page, chat
// while it lasts) arrive only as the chat socket's {type: 'collab_update',
// kind: 'poll', id}. Ask the server for a new state; the engine then fetches
// what changed.
import { chatSocket } from '@lib/legacy/chat/socket';
import { nudge } from './store';

const WAIT_MS = 1500;

export function followOldFrames(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = chatSocket().subscribe((frame) => {
    if (frame.type !== 'collab_update' || frame['kind'] !== 'poll') return;
    timer ??= setTimeout(() => {
      timer = undefined;
      void nudge().catch(() => undefined);
    }, WAIT_MS);
  });
  return () => {
    stop();
    if (timer !== undefined) clearTimeout(timer);
  };
}
