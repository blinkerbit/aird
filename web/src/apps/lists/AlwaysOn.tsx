// Lists on every page (for people who may use it): the nav badge counts the
// changes in shared lists you haven't seen. The counts come from
// GET /api/next/lists/unread, on start and after every ListUnread frame on the
// 'notifications' topic (debounced), and again after the socket comes back.
// The engine follows that topic for the lists source's account '~unread'
// (source.ts), which the watch below names; it holds no records.
import { useEffect } from 'preact/hooks';
import { getEngine } from '@engine';
import type { Where } from '@engine';
import { setBadge } from '@shell';
import { refreshUnread, unreadCounts } from './data/activity';
import { isUnreadChange, onLive } from './data/live';
import { SOURCE } from './data/model';

/** Watched with no ids, only so the engine follows its topic ('notifications') on every page. */
const unreadWhere: Where = { source: SOURCE, account: '~unread', type: 'ListUnread' };

export const UNREAD_DEBOUNCE_MS = 500;

/** Keep the unseen counts current until the returned stop is called. */
export function watchUnread(): () => void {
  void refreshUnread();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void refreshUnread(), UNREAD_DEBOUNCE_MS);
  };
  const off = onLive((event) => {
    if (event === 'reconnected' || isUnreadChange(event)) soon();
  });
  let follow: { close(): void } | null = null;
  try {
    follow = getEngine().watch(unreadWhere, []);
  } catch {
    follow = null;
  }
  return () => {
    off();
    clearTimeout(timer);
    try {
      follow?.close();
    } catch {
      // The engine stopped first (signing out): nothing left to close.
    }
  };
}

export default function ListsAlwaysOn() {
  const total = unreadCounts.value.total;
  useEffect(() => watchUnread(), []);
  useEffect(() => setBadge('lists', total), [total]);
  useEffect(() => () => setBadge('lists', 0), []);
  return null;
}
