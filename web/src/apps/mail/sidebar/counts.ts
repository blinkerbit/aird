// Unread counts for tags and saved searches: a small live query each (one row
// of ids) whose total the server counts, so the number keeps up as mail
// arrives or is read anywhere.
import { useQuery, type QuerySpec } from '@engine';
import { KEYWORD } from '../data/types';
import { andFilters, type JmapFilter } from '../query/jmap';

export function unreadSpec(account: string, filter: JmapFilter | null, conversations: boolean): QuerySpec {
  return {
    source: 'jmap',
    account,
    type: 'Email',
    filter: andFilters(filter, { notKeyword: KEYWORD.seen }) ?? { notKeyword: KEYWORD.seen },
    sort: [{ property: 'receivedAt', isAscending: false }],
    args: { collapseThreads: conversations },
    properties: ['id'],
    pageSize: 1,
  };
}

/** How many unread messages (or conversations) a filter finds; null until known, or when off. */
export function useUnread(account: string | null, filter: JmapFilter | null, conversations: boolean, on = true): number | null {
  const state = useQuery(on && account ? unreadSpec(account, filter, conversations) : null);
  if (!on || !account || state.status === 'loading' || state.status === 'error') return null;
  return typeof state.total === 'number' ? state.total : null;
}

/** A count as the sidebar shows it. */
export const shortCount = (count: number): string => (count > 999 ? '999+' : String(count));
