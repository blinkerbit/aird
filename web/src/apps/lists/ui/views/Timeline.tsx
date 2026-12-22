// Planner: a list's tasks on a timeline, a bar from each one's start to its
// due day (a task with one of them is one day long), with lines from each
// task it waits on. A bar opens the task's details. Tasks without a day are
// counted under it.
import { useMemo } from 'preact/hooks';
import type { PlainDate } from '@lib/time';
import { addDays, compareDates, daysBetween, formatDate, formatLocale, fromISODate, localTimeZone, zonedParts } from '@lib/time';
import { t } from '@shell';
import { ms } from '../../data/format';
import type { ItemRecord } from '../../data/model';
import type { ViewProps } from './Board';
import { tasksOf } from './Board';

const DAY_PX = 28;
const ROW_PX = 32;
const PAD_DAYS = 2;
const MAX_DAYS = 120;

function dayOf(iso: string | null, zone: string): PlainDate | null {
  const at = ms(iso);
  return at === null ? null : zonedParts(at, zone).date;
}

export interface Bar {
  readonly item: ItemRecord;
  readonly from: PlainDate;
  readonly to: PlainDate;
}

/** The bars of the tasks that have a day, and the days they span (today included). */
export function timelineOf(items: readonly ItemRecord[], today: PlainDate, zone = localTimeZone()): { readonly bars: readonly Bar[]; readonly start: PlainDate; readonly days: number; readonly undated: number } {
  const bars: Bar[] = [];
  let undated = 0;
  for (const item of tasksOf(items)) {
    const due = item.dueDate ? fromISODate(item.dueDate) : dayOf(item.dueAt, zone);
    const begin = dayOf(item.startAt, zone);
    const from = begin ?? due;
    const to = due ?? begin;
    if (!from || !to) {
      undated += 1;
      continue;
    }
    bars.push(compareDates(from, to) <= 0 ? { item, from, to } : { item, from: to, to: from });
  }
  bars.sort((a, b) => compareDates(a.from, b.from) || compareDates(a.to, b.to));
  let first = today;
  let last = today;
  for (const bar of bars) {
    if (compareDates(bar.from, first) < 0) first = bar.from;
    if (compareDates(bar.to, last) > 0) last = bar.to;
  }
  const start = addDays(first, -PAD_DAYS);
  return { bars, start, days: Math.min(MAX_DAYS, daysBetween(start, last) + 1 + PAD_DAYS), undated };
}

export function Timeline({ items, onDetails }: Readonly<ViewProps>) {
  const zone = localTimeZone();
  const today = zonedParts(Date.now(), zone).date;
  const { bars, start, days, undated } = useMemo(() => timelineOf(items, today, zone), [items, today.year, today.month, today.day]);
  const locale = formatLocale();
  if (!bars.length) return <p class="lists-quiet">{t(undated ? 'lists.timeline.noDates' : 'lists.board.empty')}</p>;
  const x = (date: PlainDate) => Math.max(0, Math.min(days, daysBetween(start, date))) * DAY_PX;
  const row = new Map(bars.map((bar, index) => [bar.item.id, index]));
  const lines = bars.flatMap((bar, index) =>
    bar.item.blockedBy.flatMap((id) => {
      const at = row.get(id);
      const before = at === undefined ? undefined : bars[at];
      if (at === undefined || !before) return [];
      const x1 = x(before.to) + DAY_PX;
      const y1 = at * ROW_PX + ROW_PX / 2;
      const x2 = x(bar.from);
      const y2 = index * ROW_PX + ROW_PX / 2;
      const bend = Math.max(x1 + 8, x2 - 8);
      return [{ key: `${id}>${bar.item.id}`, d: `M${x1},${y1} H${bend} V${y2} H${x2}`, late: compareDates(before.to, bar.from) >= 0 }];
    }),
  );
  const width = days * DAY_PX;
  const height = bars.length * ROW_PX;
  const todayAt = daysBetween(start, today);
  return (
    <div class="lists-timeline" role="region" aria-label={t('lists.view.timeline')}>
      <ul class="lists-timeline-names">
        <li class="lists-timeline-corner" aria-hidden="true" />
        {bars.map((bar) => (
          <li key={bar.item.id} class="lists-timeline-name" data-done={bar.item.done ? '' : undefined}>
            {bar.item.text || t('lists.item.empty')}
          </li>
        ))}
      </ul>
      <div class="lists-timeline-scroll">
        <div class="lists-timeline-days" style={{ width: `${width}px` }} aria-hidden="true">
          {Array.from({ length: days }, (_, index) => {
            const date = addDays(start, index);
            return (
              <span key={index} class="lists-timeline-day" data-today={index === todayAt ? '' : undefined} data-first={date.day === 1 ? '' : undefined}>
                <span class="lists-timeline-month">{date.day === 1 || index === 0 ? formatDate(date, { month: 'short' }, locale) : ''}</span>
                <span>{date.day}</span>
              </span>
            );
          })}
        </div>
        <div class="lists-timeline-rows" style={{ width: `${width}px`, height: `${height}px` }}>
          <span class="lists-timeline-now" style={{ left: `${x(today)}px` }} aria-hidden="true" />
          <svg class="lists-timeline-links" width={width} height={height} aria-hidden="true">
            {lines.map((line) => (
              <path key={line.key} d={line.d} data-late={line.late ? '' : undefined} />
            ))}
          </svg>
          {bars.map((bar, index) => (
            <button
              key={bar.item.id}
              type="button"
              class="lists-timeline-bar"
              data-status={bar.item.status}
              data-priority={bar.item.priority}
              style={{ left: `${x(bar.from)}px`, width: `${Math.max(1, daysBetween(bar.from, bar.to) + 1) * DAY_PX - 4}px`, top: `${index * ROW_PX + 4}px` }}
              aria-label={t('lists.timeline.bar', { text: bar.item.text || t('lists.item.empty'), from: formatDate(bar.from, { day: 'numeric', month: 'short' }, locale), to: formatDate(bar.to, { day: 'numeric', month: 'short' }, locale) })}
              onClick={() => onDetails(bar.item.id)}
            >
              <span class="lists-timeline-label">{bar.item.text}</span>
            </button>
          ))}
        </div>
      </div>
      {undated ? <p class="lists-quiet lists-timeline-undated">{t('lists.timeline.undated', { count: undated })}</p> : null}
    </div>
  );
}
