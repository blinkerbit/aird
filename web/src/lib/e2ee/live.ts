// Live topic 'keys' (docs/e2ee-api.md §1, live_areas): frames carry no data;
// they say "ask again" (a grant, a device approved or removed). Listeners run
// on each 'keys' frame and when the socket comes back after a drop.
import { chatSocket } from '@lib/legacy/chat/socket';
import { e2eeFollowTopic, e2eeLive, type LiveFrame } from './config';

export const KEYS_TOPIC = 'keys';

const listeners = new Set<() => void>();
let stop: (() => void) | null = null;

function isKeysFrame(frame: LiveFrame): boolean {
  return frame.type === 'live_state' && frame['topic'] === KEYS_TOPIC;
}

function emit(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // One listener's failure stays its own.
    }
  }
}

/** Start following topic 'keys' (once). */
export function followKeysTopic(): void {
  if (stop) return;
  try {
    e2eeFollowTopic()?.();
  } catch {
    // No engine yet: polling covers it.
  }
  const live = e2eeLive() ?? chatSocket();
  let lost = false;
  stop = live.subscribe((frame) => {
    if (frame.type === 'chat_ws_close') {
      lost = true;
      return;
    }
    if (frame.type === 'chat_ws_open') {
      if (lost) emit();
      lost = false;
      return;
    }
    if (isKeysFrame(frame)) emit();
  });
}

export function onKeysEvent(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function stopKeysTopic(): void {
  stop?.();
  stop = null;
  listeners.clear();
}
