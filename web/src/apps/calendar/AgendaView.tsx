// The agenda: the coming days as a list, one heading per day with events.
import { useMemo } from 'preact/hooks';
import { Button } from '@kit/button';
import { EmptyState } from '@kit/states';
import { useContextMenu } from '@kit/menu';
import { daysBetween, formatter, relativeDay, sameDate } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { t } from '@shell';
import { blockLabel, blockProps, BlockIcons } from './Block';
import { useCal } from './context';
import { timeRange } from './format';
import { placeName } from './model/links';
import type { Occurrence } from './model/occurrences';
import { byDay, isLong, isoKey } from './model/occurrences';

export function AgendaView({ days, occurrences, onMore, tasks = false }: Readonly<{ days: readonly PlainDate[]; occurrences: readonly Occurrence[]; onMore: () => void; tasks?: boolean }>) {
  const cal = useCal();
  const menu = useContextMenu();
  const perDay = useMemo(() => byDay(occurrences, days, cal.zone), [occurrences, days, cal.zone]);
  const heading = formatter(cal.locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  const withEvents = days.filter((day) => (perDay.get(isoKey(day)) ?? []).length > 0);
  const empty = tasks ? (
    <EmptyState icon="list-checks" title={t('calendar.tasks.emptyTitle')} body={t('calendar.tasks.emptyBody')} />
  ) : (
    <EmptyState icon="calendar" title={t('calendar.agenda.emptyTitle')} body={t('calendar.agenda.emptyBody')} />
  );
  return (
    <div class="cal-agenda">
      {withEvents.length === 0 ? (
        empty
      ) : (
        withEvents.map((day) => {
          const list = perDay.get(isoKey(day)) ?? [];
          const isToday = sameDate(day, cal.today);
          return (
            <section key={isoKey(day)} class="cal-agenda-day" aria-labelledby={`agenda-${isoKey(day)}`} data-today={isToday ? '' : undefined}>
              <h2 id={`agenda-${isoKey(day)}`} class="cal-agenda-heading">
                <button type="button" class="cal-link-btn" onClick={() => cal.goto(day, 'day')}>
                  {heading.format(Date.UTC(day.year, day.month - 1, day.day, 12))}
                </button>
                {Math.abs(daysBetween(cal.today, day)) <= 1 ? <span class="text-fg-muted text-sm font-normal">{relativeDay(day, cal.today, cal.locale)}</span> : null}
              </h2>
              <ul class="cal-agenda-list">
                {list.map((occurrence) => (
                  <li key={occurrence.key}>
                    <AgendaRow
                      occurrence={occurrence}
                      onMenu={(event) => {
                        event.preventDefault();
                        menu.openAt({ x: event.clientX, y: event.clientY }, cal.menuFor(occurrence), occurrence.event.title ?? '');
                      }}
                    />
                  </li>
                ))}
              </ul>
            </section>
          );
        })
      )}
      <div class="flex justify-center p-4">
        <Button variant="ghost" icon="chevron-down" onClick={onMore}>
          {t('calendar.agenda.more')}
        </Button>
      </div>
      {menu.element}
    </div>
  );
}

function AgendaRow({ occurrence, onMenu }: Readonly<{ occurrence: Occurrence; onMenu: (event: MouseEvent) => void }>) {
  const cal = useCal();
  const place = placeName(occurrence.event);
  const info = cal.calendars.get(`${occurrence.account}/${occurrence.calendarId}`);
  return (
    <button
      type="button"
      {...blockProps(occurrence)}
      data-row=""
      aria-label={blockLabel(occurrence, cal.zone, cal.locale)}
      onClick={(event) => cal.open(occurrence, event.currentTarget)}
      onContextMenu={onMenu}
    >
      <span class="cal-agenda-time">{isLong(occurrence) ? t('calendar.allDay') : timeRange(occurrence.start, occurrence.end, cal.zone, cal.locale)}</span>
      <span class="cal-dot" aria-hidden="true" />
      <span class="flex min-w-0 flex-1 flex-col items-start">
        <span class="cal-ev-title">
          {occurrence.event.title || t('calendar.untitled')}
          <BlockIcons occurrence={occurrence} />
        </span>
        {place || info ? <span class="text-fg-muted truncate text-sm">{[place, info?.shared ? info.name : null].filter(Boolean).join(' · ')}</span> : null}
      </span>
      {occurrence.myStatus === 'needs-action' ? <span class="cal-badge">{t('calendar.answer.none')}</span> : null}
    </button>
  );
}
