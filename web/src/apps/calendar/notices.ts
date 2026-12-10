// Changes other people made (CalendarEventNotification) and calendars newly
// shared with me (ShareNotification), as short lines in the side column.
import { useMemo } from 'preact/hooks';
import { getEngine } from '@engine';
import type { DataRecord } from '@engine';
import { t } from '@shell';
import { relist, useListing } from './data';
import type { CalendarEventNotification } from './model/types';

export interface Notice {
  readonly key: string;
  readonly account: string;
  readonly type: 'CalendarEventNotification' | 'ShareNotification';
  readonly id: string;
  readonly icon: string;
  /** Already translated. */
  readonly text: string;
  readonly at: number;
  /** The event to open, when there is one. */
  readonly eventId: string | null;
  /** For shares: the account that now has a calendar for me. */
  readonly sharedAccount: string | null;
}

interface ShareNotification {
  readonly id: string;
  readonly created?: string;
  readonly changedBy?: { readonly name?: string; readonly email?: string };
  readonly objectType?: string;
  readonly objectAccountId?: string;
  readonly objectId?: string;
  readonly name?: string;
  readonly newRights?: Readonly<Record<string, boolean>> | null;
}

function who(changedBy: { readonly name?: string; readonly email?: string } | undefined): string {
  return changedBy?.name || changedBy?.email || t('calendar.notices.someone');
}

function answerOf(patch: Readonly<Record<string, unknown>> | null | undefined): string | null {
  for (const [path, value] of Object.entries(patch ?? {})) {
    if (path.endsWith('/participationStatus') && typeof value === 'string') return value;
  }
  return null;
}

export function eventNotice(account: string, item: CalendarEventNotification): Notice {
  const title = item.event?.title || t('calendar.untitled');
  const name = who(item.changedBy);
  let text: string;
  let icon: string;
  if (item.type === 'created') {
    text = t('calendar.notices.invited', { name, title });
    icon = 'calendar-plus';
  } else if (item.type === 'destroyed') {
    text = t('calendar.notices.cancelled', { name, title });
    icon = 'calendar-x';
  } else {
    const answer = answerOf(item.eventPatch);
    if (answer === 'accepted') text = t('calendar.notices.accepted', { name, title });
    else if (answer === 'declined') text = t('calendar.notices.declined', { name, title });
    else if (answer === 'tentative') text = t('calendar.notices.tentative', { name, title });
    else text = t('calendar.notices.changed', { name, title });
    icon = answer ? 'calendar-check' : 'pencil';
  }
  if (item.comment) text = `${text}: “${item.comment}”`;
  return {
    key: `${account}/e/${item.id}`,
    account,
    type: 'CalendarEventNotification',
    id: item.id,
    icon,
    text,
    at: Date.parse(item.created) || 0,
    eventId: item.type === 'destroyed' ? null : (item.calendarEventId ?? null),
    sharedAccount: null,
  };
}

export function shareNotice(account: string, item: ShareNotification): Notice {
  const name = who(item.changedBy);
  const revoked = !item.newRights || !Object.values(item.newRights).some(Boolean);
  return {
    key: `${account}/s/${item.id}`,
    account,
    type: 'ShareNotification',
    id: item.id,
    icon: revoked ? 'eye-off' : 'share',
    text: revoked ? t('calendar.notices.unshared', { name, calendar: item.name ?? '' }) : t('calendar.notices.shared', { name, calendar: item.name ?? '' }),
    at: Date.parse(item.created ?? '') || 0,
    eventId: null,
    sharedAccount: item.objectAccountId ?? null,
  };
}

/** Notices in my account, newest first, and ways to dismiss them. */
export function useNotices(account: string | null): { notices: Notice[]; dismiss: (notice: Notice) => void; dismissAll: () => void } {
  const events = useListing<CalendarEventNotification & DataRecord>(account, 'CalendarEventNotification');
  const shares = useListing<ShareNotification & DataRecord>(account, 'ShareNotification');
  const notices = useMemo(() => {
    if (!account) return [];
    const list = [...events.list.map((item) => eventNotice(account, item)), ...shares.list.filter((item) => !item.objectType || item.objectType === 'Calendar').map((item) => shareNotice(account, item))];
    return list.sort((a, b) => b.at - a.at);
  }, [account, events.list, shares.list]);
  const destroy = async (list: readonly Notice[]) => {
    if (!account || !list.length) return;
    const byType = new Map<string, string[]>();
    for (const notice of list) byType.set(notice.type, [...(byType.get(notice.type) ?? []), notice.id]);
    await getEngine().jmap([...byType.entries()].map(([type, ids]) => [`${type}/set`, { accountId: account, destroy: ids }] as const));
    for (const type of byType.keys()) await relist(account, type);
  };
  return {
    notices,
    dismiss: (notice) => void destroy([notice]).catch(() => undefined),
    dismissAll: () => void destroy(notices).catch(() => undefined),
  };
}
