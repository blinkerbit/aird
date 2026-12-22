// The agenda: the coming days as a list, one heading per day with events.
// The tasks view lists Aird list items; with the Planner on, its to-dos.
import { useMemo } from 'preact/hooks';
import { Button } from '@kit/button';
import { EmptyState } from '@kit/states';
import { useContextMenu } from '@kit/menu';
import { daysBetween, formatter, relativeDay, sameDate } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { t } from '@shell';
import { blockLabel, blockProps, BlockIcons, blockTitle } from './Block';
import { useCal } from './context';
import { timeRange } from './format';
import { placeName } from './model/links';
import type { Occurrence } from './model/occurrences';
import { byDay, isLong, isoKey } from './model/occurrences';
import { TodoAgenda } from './Todo';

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
  if (tasks && cal.todos) {
    return (
      <div class="cal-agenda">
        <TodoAgenda days={days} empty={<EmptyState icon="list-checks" title={t('calendar.todo.emptyTitle')} body={t('calendar.todo.emptyBody')} />} />
        <div class="flex justify-center p-4">
          <Button variant="ghost" icon="chevron-down" onClick={onMore}>
            {t('calendar.agenda.more')}
          </Button>
        </div>
      </div>
    );
  }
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
  const info = cal.calendars.get(`${occurrence.account}/${occurrence.calendarId}`);
  const when = isLong(occurrence) ? t('calendar.allDay') : timeRange(occurrence.start, occurrence.end, cal.zone, cal.locale);
  const title = blockTitle(occurrence);
  const where = [placeName(occurrence.event), info?.shared ? info.name : null].filter(Boolean).join(' · ');
  const badge = occurrence.myStatus === 'needs-action' ? t('calendar.answer.mineNone') : null;
  return (
    <button
      type="button"
      {...blockProps(occurrence)}
      data-row=""
      aria-label={blockLabel(occurrence, cal.zone, cal.locale, [when, title, where, badge])}
      onClick={(event) => cal.open(occurrence, event.currentTarget)}
      onContextMenu={onMenu}
    >
      {/* The spaces between the spans (flex drops them) keep the words apart for assistive tech. */}
      <span class="cal-agenda-time">{when}</span>{' '}
      <span class="cal-dot" aria-hidden="true" />
      <span class="flex min-w-0 flex-1 flex-col items-start">
        <span class="cal-ev-title">
          {title}
          <BlockIcons occurrence={occurrence} />
        </span>{' '}
        {where ? <span class="text-fg-muted truncate text-sm">{where}</span> : null}
      </span>{' '}
      {badge ? <span class="cal-badge">{badge}</span> : null}
    </button>
  );
}
