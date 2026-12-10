// Mounted on every new-UI page: calendar reminders (calendar.alert notices the
// server sends when Stalwart's alarm fires) show as a toast that stays until
// closed, with Join when the event has a meeting link (else Open) and Snooze.
// The shell picks one tab in front to show each notice; hidden tabs leave it
// to the system notification.
import { useEffect } from 'preact/hooks';
import type { Notify } from '@contracts/wire.generated';
import { getEngine } from '@engine';
import { toast } from '@kit/toast';
import { navigate, registerNoticeRenderer, t } from '@shell';
import { joinLink } from './model/links';
import type { CalendarEvent } from './model/types';

export const SNOOZE_MS = 5 * 60_000;

/** The event the alert is for, to find its meeting link (null when it can't be read). */
async function eventOf(notice: Notify): Promise<CalendarEvent | null> {
  const entity = notice.entity;
  if (entity?.kind !== 'calendar.event' || !entity.accountId) return null;
  try {
    const [reply] = await getEngine().jmap([['CalendarEvent/get', { accountId: entity.accountId, ids: [entity.id], properties: null }]]);
    const list = Array.isArray(reply?.list) ? (reply.list as CalendarEvent[]) : [];
    return list[0] ?? null;
  } catch {
    return null;
  }
}

function firstButton(notice: Notify, event: CalendarEvent | null) {
  const join = event ? joinLink(event) : null;
  if (join) {
    return {
      label: t('calendar.alert.join'),
      run: () => {
        globalThis.open(join, '_blank', 'noopener,noreferrer');
      },
    };
  }
  const url = notice.url;
  return url ? { label: t('calendar.alert.open'), run: () => navigate(url) } : null;
}

/** The reminder toast; Snooze shows it again in a few minutes. */
export function showAlert(notice: Notify, event: CalendarEvent | null): void {
  const first = firstButton(notice, event);
  const snooze = {
    label: t('calendar.alert.snooze'),
    run: () => {
      setTimeout(() => showAlert(notice, event), SNOOZE_MS);
    },
  };
  toast({
    message: notice.body ? t('calendar.alert.message', { title: notice.title, when: notice.body }) : notice.title,
    tone: 'info',
    timeoutMs: 0,
    ...(first ? { action: first, actions: [snooze] } : { action: snooze }),
  });
}

export default function CalendarAlerts() {
  useEffect(
    () =>
      registerNoticeRenderer('calendar.alert', (notice) => {
        void eventOf(notice).then((event) => showAlert(notice, event));
      }),
    [],
  );
  return null;
}
