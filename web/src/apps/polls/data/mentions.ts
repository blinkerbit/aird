// "Someone mentioned you here": unread mentions of you in poll questions
// (Notifications kind 'mention', group 'mention:polls.poll:<poll id>'). The
// rail dots those polls; opening one reads its mention (the dot stays while
// it is open). Asked for on first use, again after each Notification frame on
// the page's socket (debounced) and after the socket comes back.
import { signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { getEngine } from '@engine';
import { chatSocket } from '@lib/legacy/chat/socket';

export const MENTION_PREFIX = 'mention:polls.poll:';
export const MENTIONS_DEBOUNCE_MS = 400;

interface FeedItem {
  readonly group?: unknown;
  readonly readAt?: unknown;
}

/** Polls with an unread mention of you, by id. */
export const pollMentions = signal<ReadonlySet<string>>(new Set());

export function mentionedPolls(items: readonly FeedItem[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const item of items) {
    const group = typeof item.group === 'string' ? item.group : '';
    if (group.startsWith(MENTION_PREFIX) && item.readAt === null) out.add(group.slice(MENTION_PREFIX.length));
  }
  return out;
}

let loading: Promise<void> | null = null;
/** Bumped by resetMentions(): answers asked for before then are dropped. */
let generation = 0;

export function refreshMentions(): Promise<void> {
  const asked = generation;
  loading ??= getEngine()
    .http.get<{ items?: readonly FeedItem[] }>('/api/next/notifications', { query: { filter: 'mentions', limit: 100 } })
    .then(
      (reply) => {
        if (asked === generation) pollMentions.value = mentionedPolls(reply.items ?? []);
      },
      () => undefined,
    )
    .finally(() => {
      loading = null;
    });
  return loading;
}

/** A Notification change on the 'notifications' topic, or the socket back after being lost. */
function onNotifications(listener: () => void): () => void {
  let lost = false;
  return chatSocket().subscribe((frame) => {
    if (frame.type === 'chat_ws_close') lost = true;
    else if (frame.type === 'chat_ws_open') {
      if (lost) listener();
      lost = false;
    } else if (frame.type === 'live_state' && frame['topic'] === 'notifications') {
      const changed = frame['changed'];
      if (typeof changed === 'object' && changed !== null && 'Notification' in changed) listener();
    }
  });
}

let watchers = 0;
let stop: (() => void) | null = null;

function watch(): () => void {
  watchers += 1;
  if (!stop) {
    void refreshMentions();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = onNotifications(() => {
      clearTimeout(timer);
      timer = setTimeout(() => void refreshMentions(), MENTIONS_DEBOUNCE_MS);
    });
    stop = () => {
      off();
      clearTimeout(timer);
    };
  }
  return () => {
    watchers = Math.max(0, watchers - 1);
    if (watchers === 0) {
      stop?.();
      stop = null;
    }
  };
}

/** Polls someone mentioned you in, kept current while a component uses them. */
export function usePollMentions(): ReadonlySet<string> {
  useEffect(() => watch(), []);
  return pollMentions.value;
}

/** Read the mention in a poll (it was opened). Returns whether there was one. */
export function readPollMention(pollId: string): boolean {
  if (!pollMentions.value.has(pollId)) return false;
  const next = new Set(pollMentions.value);
  next.delete(pollId);
  pollMentions.value = next;
  void getEngine()
    .http.post('/api/next/notifications/read', { group: `${MENTION_PREFIX}${pollId}` })
    .catch(() => undefined);
  return true;
}

/** Tests: start again. */
export function resetMentions(): void {
  generation += 1;
  pollMentions.value = new Set();
  loading = null;
  stop?.();
  stop = null;
  watchers = 0;
}
