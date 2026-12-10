// The year: twelve small months. Days with events are shaded by how busy they
// are; a day opens its day view, a month name its month view.
import { useMemo } from 'preact/hooks';
import { dayOfWeek, formatter, monthGrid, plainDate, sameDate } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { t } from '@shell';
import { useCal } from './context';
import type { Occurrence } from './model/occurrences';
import { byDay, isoKey } from './model/occurrences';

function level(count: number): number {
  if (count === 0) return 0;
  if (count <= 1) return 1;
  if (count <= 3) return 2;
  return 3;
}

export function YearView({ days, occurrences }: Readonly<{ days: readonly PlainDate[]; occurrences: readonly Occurrence[] }>) {
  const cal = useCal();
  const counts = useMemo(() => byDay(occurrences, days, cal.zone), [occurrences, days, cal.zone]);
  const year = cal.anchor.year;
  const monthName = formatter(cal.locale, { month: 'long', timeZone: 'UTC' });
  const dayName = formatter(cal.locale, { weekday: 'narrow', timeZone: 'UTC' });
  const longDay = formatter(cal.locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  return (
    <div class="cal-year">
      {Array.from({ length: 12 }, (_, index) => index + 1).map((month) => {
        const weeks = monthGrid(year, month, cal.weekStart);
        return (
          <section key={month} class="cal-year-month" aria-label={monthName.format(Date.UTC(year, month - 1, 15))}>
            <button type="button" class="cal-year-title" onClick={() => cal.goto(plainDate(year, month, 1), 'month')}>
              {monthName.format(Date.UTC(year, month - 1, 15))}
            </button>
            <table class="cal-year-grid" role="grid">
              <thead>
                <tr>
                  {(weeks[0] ?? []).map((day) => (
                    <th key={dayOfWeek(day)} scope="col" abbr={formatter(cal.locale, { weekday: 'long', timeZone: 'UTC' }).format(Date.UTC(day.year, day.month - 1, day.day, 12))}>
                      {dayName.format(Date.UTC(day.year, day.month - 1, day.day, 12))}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {weeks.map((week) => (
                  <tr key={isoKey(week[0]!)}>
                    {week.map((day) => {
                      if (day.month !== month) return <td key={isoKey(day)} aria-hidden="true" />;
                      const count = counts.get(isoKey(day))?.length ?? 0;
                      const isToday = sameDate(day, cal.today);
                      return (
                        <td key={isoKey(day)}>
                          <button
                            type="button"
                            class="cal-year-day"
                            data-level={level(count)}
                            data-today={isToday ? '' : undefined}
                            aria-current={isToday ? 'date' : undefined}
                            aria-label={count ? t('calendar.dayWithEvents', { day: longDay.format(Date.UTC(day.year, day.month - 1, day.day, 12)), n: count }) : longDay.format(Date.UTC(day.year, day.month - 1, day.day, 12))}
                            onClick={() => cal.goto(day, 'day')}
                          >
                            {day.day}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        );
      })}
    </div>
  );
}
