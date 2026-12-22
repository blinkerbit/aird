// "Someone mentioned you here": unread mentions of you in lines (Notifications
// kind 'mention', group 'mention:lists.item:<line id>', its link naming the
// list). The rail dots the lists, the outline dots the lines; opening a list
// reads its mentions (the dots stay on its lines while it is open). Asked for
// on first use, again after each Notification frame (debounced) and after the
// socket comes back.
import { signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { getEngine } from '@engine';
import { NOTIFICATIONS_TOPIC, onLive } from './live';

export const MENTION_PREFIX = 'mention:lists.item:';
export const MENTIONS_DEBOUNCE_MS = 400;

export interface LineMention {
  readonly group: string;
  readonly listId: string;
  readonly itemId: string;
}

interface FeedItem {
  readonly group?: unknown;
  readonly url?: unknown;
  readonly readAt?: unknown;
}

export const lineMentions = signal<readonly LineMention[]>([]);

/** The list a line mention's link names (/lists?id=<list>&note=<line>). */
export function listOfUrl(url: string): string {
  const query = url.split('?')[1] ?? '';
  return new URLSearchParams(query).get('id') ?? '';
}

export function mentionsOf(items: readonly FeedItem[]): LineMention[] {
  const out: LineMention[] = [];
  for (const item of items) {
    const group = typeof item.group === 'string' ? item.group : '';
    if (!group.startsWith(MENTION_PREFIX) || item.readAt !== null) continue;
    const listId = listOfUrl(typeof item.url === 'string' ? item.url : '');
    if (listId) out.push({ group, listId, itemId: group.slice(MENTION_PREFIX.length) });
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
        if (asked === generation) lineMentions.value = mentionsOf(reply.items ?? []);
      },
      () => undefined,
    )
    .finally(() => {
      loading = null;
    });
  return loading;
}

let watchers = 0;
let stop: (() => void) | null = null;

function watch(): () => void {
  watchers += 1;
  if (!stop) {
    void refreshMentions();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = onLive((event) => {
      if (event !== 'reconnected' && (event.topic !== NOTIFICATIONS_TOPIC || !('Notification' in event.changed))) return;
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

/** Unread mentions of you in lines, kept current while a component uses them. */
export function useLineMentions(): readonly LineMention[] {
  useEffect(() => watch(), []);
  return lineMentions.value;
}

/** The lists with an unread mention of you. */
export function mentionedLists(mentions: readonly LineMention[]): ReadonlySet<string> {
  return new Set(mentions.map((mention) => mention.listId));
}

/** Read the mentions in a list (it was opened); returns the lines they were on. */
export function readListMentions(listId: string): ReadonlySet<string> {
  const here = lineMentions.value.filter((mention) => mention.listId === listId);
  if (!here.length) return new Set();
  lineMentions.value = lineMentions.value.filter((mention) => mention.listId !== listId);
  const http = getEngine().http;
  for (const mention of here) void http.post('/api/next/notifications/read', { group: mention.group }).catch(() => undefined);
  return new Set(here.map((mention) => mention.itemId));
}

/** Tests: start again. */
export function resetMentions(): void {
  generation += 1;
  lineMentions.value = [];
  loading = null;
  stop?.();
  stop = null;
  watchers = 0;
}
