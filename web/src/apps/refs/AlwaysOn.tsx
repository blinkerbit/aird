// On every page: follow live topic 'refs' and refresh the chips on screen when
// a frame says references changed (a title, a deletion, access given or taken),
// and after the socket comes back from a drop (frames may have been missed).
import { useEffect } from 'preact/hooks';
import { getEngine } from '@engine';
import { chatSocket, type ChatFrame } from '@lib/legacy/chat/socket';
import { invalidateRefs, refsChanged } from '@lib/refs/resolve';

export const TOPIC = 'refs';

/** Whether a frame is a live_state on topic 'refs'. */
export function isRefsFrame(frame: ChatFrame): boolean {
  return frame.type === 'live_state' && frame['topic'] === TOPIC;
}

/** Asks the engine to follow topic 'refs' on this page's socket (an empty watch on ./source). */
export function followTopic(): void {
  try {
    getEngine().watch({ source: 'refs', account: 'me', type: 'Ref' }, []).close();
  } catch {
    // No engine on this page (yet): nothing to subscribe through.
  }
}

/** Every 'refs' frame, and each reconnect, refreshes the chips. Returns the unsubscribe. */
export function followRefs(): () => void {
  let lost = false;
  return chatSocket().subscribe((frame) => {
    if (frame.type === 'chat_ws_close') {
      lost = true;
      return;
    }
    if (frame.type === 'chat_ws_open') {
      if (lost) invalidateRefs();
      lost = false;
      return;
    }
    if (!isRefsFrame(frame)) return;
    const changed = frame['changed'];
    refsChanged(typeof changed === 'object' && changed !== null ? (changed as Record<string, unknown>) : null);
  });
}

export default function RefsAlwaysOn() {
  useEffect(() => {
    followTopic();
    return followRefs();
  }, []);
  return null;
}
