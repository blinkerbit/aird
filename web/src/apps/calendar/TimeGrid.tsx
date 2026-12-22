// Day, 3-day, work-week and week views: an all-day lane (and, with the
// Planner on, a row of to-dos under it), then 24 hours of columns. Events that overlap sit side by side; a line marks now; chips say
// how many events are above or below what's in view. Press and drag on empty
// time to create (15-minute steps); drag an event to move it, or its bottom
// edge to change its length.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { TargetedPointerEvent } from 'preact';
import { useContextMenu } from '@kit/menu';
import { pointAnchor } from '@kit/popover';
import { addDays, compareDates, dayOfWeek, formatter, minutesOf, sameDate, toInstant, zonedParts } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { t } from '@shell';
import { blockLabel, blockProps, BlockIcons, blockTitle, useHoverPreview } from './Block';
import { canMove, useCal } from './context';
import type { Slot } from './context';
import { shortTime, timeRange } from './format';
import { placeBars, placeColumns, snapMinutes } from './model/layout';
import type { Occurrence } from './model/occurrences';
import { isLong } from './model/occurrences';
import { isoWeek, MINUTE_MS, offsetLabel } from './model/time';
import { defaultDuration } from './prefs';
import { TodoLane } from './Todo';

const ALL_DAY_LANES = 3;
const DRAG_THRESHOLD_PX = 4;

interface Segment {
  readonly occurrence: Occurrence;
  /** Minutes from midnight, wall clock in the display zone. */
  readonly startMin: number;
  readonly endMin: number;
  readonly startsBefore: boolean;
  readonly endsAfter: boolean;
}

function wallMinutes(ms: number, zone: string): number {
  return minutesOf(zonedParts(ms, zone).time);
}

/** The timed part of each occurrence on a day, in wall-clock minutes. */
function segmentsOf(occurrences: readonly Occurrence[], day: PlainDate, zone: string): Segment[] {
  const from = toInstant(day, { hour: 0, minute: 0 }, zone);
  const to = toInstant(addDays(day, 1), { hour: 0, minute: 0 }, zone);
  const out: Segment[] = [];
  for (const occurrence of occurrences) {
    if (isLong(occurrence)) continue;
    const end = Math.max(occurrence.end, occurrence.start + 15 * MINUTE_MS);
    if (occurrence.start >= to || end <= from) continue;
    const startsBefore = occurrence.start < from;
    const endsAfter = end > to;
    const startMin = startsBefore ? 0 : wallMinutes(occurrence.start, zone);
    const endMin = endsAfter ? 1440 : Math.max(startMin + 15, wallMinutes(end, zone) || 1440);
    out.push({ occurrence, startMin, endMin, startsBefore, endsAfter });
  }
  return out;
}

interface Drag {
  readonly kind: 'create' | 'move' | 'resize';
  readonly key?: string;
  /** Day index where it started and where the pointer is now. */
  readonly fromDay: number;
  readonly toDay: number;
  /** Minutes at press and now (snapped). */
  readonly fromMin: number;
  readonly toMin: number;
  readonly moved: boolean;
}

export function TimeGrid({ days, occurrences }: Readonly<{ days: readonly PlainDate[]; occurrences: readonly Occurrence[] }>) {
  const cal = useCal();
  const scroller = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState({ top: 0, bottom: 1440 });
  const [drag, setDrag] = useState<Drag | null>(null);
  const [allDayOpen, setAllDayOpen] = useState(false);
  const preview = useHoverPreview();
  const menu = useContextMenu();

  const long = useMemo(() => occurrences.filter(isLong), [occurrences]);
  const bars = useMemo(() => placeBars(long, days, cal.zone), [long, days, cal.zone]);
  const lanes = bars.reduce((most, bar) => Math.max(most, bar.lane + 1), 0);
  const shownLanes = allDayOpen ? lanes : Math.min(lanes, ALL_DAY_LANES);
  const hiddenBars = bars.filter((bar) => bar.lane >= shownLanes);
  const segments = useMemo(() => days.map((day) => placeColumns(segmentsOf(occurrences, day, cal.zone).map((segment) => ({ ...segment, start: segment.startMin, end: segment.endMin })), 30)), [occurrences, days, cal.zone]);

  // Scroll to the start of the working day (or the first event, if earlier) when the range changes.
  const firstKey = days[0] ? `${days[0].year}-${days[0].month}-${days[0].day}-${days.length}` : '';
  useLayoutEffect(() => {
    const el = scroller.current;
    const grid = body.current;
    if (!el || !grid) return;
    const earliest = Math.min(...segments.flat().map((placed) => placed.item.startMin), 24 * 60);
    const hour = Math.max(0, Math.min(cal.size === 'phone' ? 7 : 8, Math.floor(earliest / 60)));
    el.scrollTop = (grid.offsetHeight * hour) / 24 - 4;
    measure();
  }, [firstKey]);

  // Measure again when the grid's box changes size (window, side column, phone rotation).
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const watcher = new ResizeObserver(() => measure());
    watcher.observe(el);
    return () => watcher.disconnect();
  }, []);

  /** The minutes showing between the sticky day heads (and all-day lane) and the bottom edge. */
  function measure() {
    const el = scroller.current;
    const grid = body.current;
    if (!el || !grid || !grid.offsetHeight) return;
    const perMin = grid.offsetHeight / 1440;
    const gridTop = grid.getBoundingClientRect().top;
    const box = el.getBoundingClientRect();
    const covered = el.querySelector<HTMLElement>('.cal-tg-allday')?.getBoundingClientRect().bottom ?? box.top;
    const top = Math.max(0, (Math.max(covered, box.top) - gridTop) / perMin);
    const bottom = Math.min(1440, (box.bottom - gridTop) / perMin);
    setVisible((now) => (Math.abs(now.top - top) < 1 && Math.abs(now.bottom - bottom) < 1 ? now : { top, bottom }));
  }

  function minuteAt(clientY: number): number {
    const grid = body.current;
    if (!grid) return 0;
    const box = grid.getBoundingClientRect();
    return Math.max(0, Math.min(1440, ((clientY - box.top) / box.height) * 1440));
  }

  function dayAt(clientX: number): number {
    const grid = body.current;
    if (!grid) return 0;
    const columns = [...grid.querySelectorAll<HTMLElement>('.cal-col')];
    const index = columns.findIndex((col) => {
      const box = col.getBoundingClientRect();
      return clientX >= box.left && clientX < box.right;
    });
    if (index >= 0) return index;
    const first = columns[0]?.getBoundingClientRect();
    return first && clientX < first.left ? 0 : Math.max(0, columns.length - 1);
  }

  function slotOf(day: number, a: number, b: number): Slot {
    const date = days[day] ?? days[0]!;
    const from = Math.min(a, b);
    const to = Math.max(a, b);
    const start = toInstant(date, { hour: Math.floor(from / 60), minute: from % 60 }, cal.zone);
    const end = to >= 1440 ? toInstant(addDays(date, 1), { hour: 0, minute: 0 }, cal.zone) : toInstant(date, { hour: Math.floor(to / 60), minute: to % 60 }, cal.zone);
    return { start, end, allDay: false };
  }

  const dragRef = useRef<Drag | null>(null);
  const suppressClick = useRef(false);

  function update(next: Drag | null) {
    dragRef.current = next;
    setDrag(next);
  }

  /** Follow the pointer from a press until it's released (window listeners, so nothing steals the click). */
  function follow(event: PointerEvent, kind: Drag['kind'], occurrence?: Occurrence) {
    const x = event.clientX;
    const y = event.clientY;
    const minute = kind === 'create' ? Math.floor(minuteAt(y) / 15) * 15 : snapMinutes(minuteAt(y));
    const day = dayAt(x);
    update({ kind, key: occurrence?.key, fromDay: day, toDay: day, fromMin: minute, toMin: minute, moved: false });
    const onMoveAt = (moveEvent: PointerEvent) => {
      const current = dragRef.current;
      if (!current) return;
      const far = Math.abs(moveEvent.clientX - x) > DRAG_THRESHOLD_PX || Math.abs(moveEvent.clientY - y) > DRAG_THRESHOLD_PX;
      if (!far && !current.moved) return;
      const nextMin = kind === 'create' ? Math.floor(minuteAt(moveEvent.clientY) / 15) * 15 : snapMinutes(minuteAt(moveEvent.clientY));
      const nextDay = kind === 'resize' ? current.fromDay : dayAt(moveEvent.clientX);
      if (nextMin !== current.toMin || nextDay !== current.toDay || !current.moved) update({ ...current, toMin: nextMin, toDay: nextDay, moved: true });
    };
    const stop = () => {
      globalThis.removeEventListener('pointermove', onMoveAt);
      globalThis.removeEventListener('pointerup', onUpAt);
      globalThis.removeEventListener('pointercancel', onCancel);
    };
    const onCancel = () => {
      stop();
      update(null);
    };
    const onUpAt = (upEvent: PointerEvent) => {
      stop();
      const done = dragRef.current;
      update(null);
      if (done) finish(done, upEvent, occurrence);
    };
    globalThis.addEventListener('pointermove', onMoveAt);
    globalThis.addEventListener('pointerup', onUpAt);
    globalThis.addEventListener('pointercancel', onCancel);
  }

  function finish(done: Drag, event: PointerEvent, occurrence?: Occurrence) {
    const anchor = pointAnchor(event.clientX, event.clientY);
    if (done.kind === 'create') {
      if (!done.moved) {
        cal.create(slotOf(done.fromDay, done.fromMin, Math.min(1440, done.fromMin + defaultDuration())), anchor);
        return;
      }
      const forward = done.toDay > done.fromDay || (done.toDay === done.fromDay && done.toMin >= done.fromMin);
      const first = Math.min(done.fromDay, done.toDay);
      const last = Math.max(done.fromDay, done.toDay);
      const lo = forward ? done.fromMin : done.toMin;
      const hi = Math.min(1440, (forward ? done.toMin : done.fromMin) + 15);
      cal.create({ start: slotOf(first, lo, lo).start, end: slotOf(last, hi, hi).end, allDay: false }, anchor);
      return;
    }
    if (!occurrence || !done.moved) return; // a plain click: the block's onClick opens it
    suppressClick.current = true;
    setTimeout(() => {
      suppressClick.current = false;
    }, 0);
    const minutes = done.kind === 'move' ? (done.toDay - done.fromDay) * 1440 + (done.toMin - done.fromMin) : 0;
    const grow = done.kind === 'resize' ? done.toMin - done.fromMin : 0;
    if (minutes || grow) void cal.move(occurrence, minutes, grow).catch(() => undefined);
  }

  function onBodyDown(event: TargetedPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || (event.target as HTMLElement).closest('.cal-ev, button')) return;
    preview.hide();
    follow(event, 'create');
  }

  function onEventDown(event: TargetedPointerEvent<HTMLElement>, occurrence: Occurrence, kind: 'move' | 'resize') {
    if (event.button !== 0 || event.pointerType !== 'mouse') return;
    const info = cal.calendars.get(`${occurrence.account}/${occurrence.calendarId}`);
    if (!canMove(occurrence, info, cal.mine)) return;
    if (kind === 'resize') event.stopPropagation();
    preview.hide();
    follow(event, kind, occurrence);
  }

  function openBlock(occurrence: Occurrence, el: HTMLElement) {
    if (suppressClick.current) return;
    cal.open(occurrence, el);
  }

  const today = cal.today;
  const nowMin = wallMinutes(cal.now, cal.zone);
  const hourFormat = formatter(cal.locale, { hour: 'numeric', timeZone: 'UTC' });
  const firstDay = days[0] ?? today;
  const second = cal.secondZone;
  const style = { '--cal-days': String(days.length) } as Record<string, string>;

  return (
    <div class="cal-tg" data-days={days.length} data-second={second ? '' : undefined} style={style}>
      <div
        ref={scroller}
        class="cal-tg-scroll"
        onScroll={() => {
          preview.hide();
          measure();
        }}
      >
        <div class="cal-tg-head">
          <div class="cal-tg-corner">
            {cal.weekNumbers ? <span class="cal-weekno">{t('calendar.weekShort', { n: isoWeek(firstDay) })}</span> : null}
            {second ? (
              <span class="cal-tg-zones" aria-hidden="true">
                <span>{offsetLabel(second)}</span>
                <span>{offsetLabel(cal.zone)}</span>
              </span>
            ) : null}
          </div>
          {days.map((day) => {
            const isToday = sameDate(day, today);
            const weekend = !cal.workDays.includes(dayOfWeek(day));
            return (
              <button
                key={`${day.month}-${day.day}`}
                type="button"
                class="cal-tg-dayhead"
                data-today={isToday ? '' : undefined}
                data-weekend={weekend ? '' : undefined}
                aria-current={isToday ? 'date' : undefined}
                onClick={() => cal.goto(day, 'day')}
              >
                <span class="cal-tg-dow">{formatter(cal.locale, { weekday: 'short', timeZone: 'UTC' }).format(Date.UTC(day.year, day.month - 1, day.day, 12))}</span>
                <span class="cal-tg-dom">{day.day}</span>
              </button>
            );
          })}
        </div>
        <div class="cal-tg-allday" role="group" aria-label={t('calendar.allDay')}>
          <div class="cal-tg-allday-label">
            <span>{t('calendar.allDay')}</span>
            {lanes > ALL_DAY_LANES ? (
              <button type="button" class="cal-link-btn" aria-expanded={allDayOpen} onClick={() => setAllDayOpen(!allDayOpen)}>
                {allDayOpen ? t('calendar.less') : t('calendar.moreCount', { n: hiddenBars.length })}
              </button>
            ) : null}
          </div>
          <div class="cal-tg-allday-grid" style={{ gridTemplateRows: `repeat(${Math.max(1, shownLanes)}, var(--cal-bar))` }}>
            {days.map((day, index) => (
              <button
                key={`slot-${day.month}-${day.day}`}
                type="button"
                class="cal-allday-slot"
                style={{ gridColumn: `${index + 1}`, gridRow: `1 / span ${Math.max(1, shownLanes)}` }}
                aria-label={t('calendar.newAllDayOn', { day: formatter(cal.locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(Date.UTC(day.year, day.month - 1, day.day, 12)) })}
                onClick={(event) => {
                  const start = toInstant(day, { hour: 0, minute: 0 }, cal.zone);
                  cal.create({ start, end: toInstant(addDays(day, 1), { hour: 0, minute: 0 }, cal.zone), allDay: true }, event.currentTarget);
                }}
              />
            ))}
            {bars
              .filter((bar) => bar.lane < shownLanes)
              .map((bar) => (
                <button
                  key={bar.occurrence.key}
                  type="button"
                  {...blockProps(bar.occurrence)}
                  data-bar=""
                  data-cont-before={bar.continuesBefore ? '' : undefined}
                  data-cont-after={bar.continuesAfter ? '' : undefined}
                  style={{ gridColumn: `${bar.from + 1} / ${bar.to + 2}`, gridRow: `${bar.lane + 1}` }}
                  aria-label={blockLabel(bar.occurrence, cal.zone, cal.locale)}
                  {...preview.bind(bar.occurrence)}
                  onClick={(event) => cal.open(bar.occurrence, event.currentTarget)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    menu.openAt({ x: event.clientX, y: event.clientY }, cal.menuFor(bar.occurrence), bar.occurrence.event.title ?? '');
                  }}
                >
                  <span class="cal-ev-title">{blockTitle(bar.occurrence)}</span>
                  <BlockIcons occurrence={bar.occurrence} />
                </button>
              ))}
          </div>
          {/* The Planner's to-dos: a row of their own, never a block of time. */}
          {cal.todos ? <TodoLane days={days} /> : null}
        </div>
        <div
          ref={body}
          class="cal-tg-body"
          onPointerDown={onBodyDown}
          onDblClick={(event) => {
            if ((event.target as HTMLElement).closest('.cal-ev, button')) return;
            const minute = Math.floor(minuteAt(event.clientY) / 15) * 15;
            cal.create(slotOf(dayAt(event.clientX), minute, Math.min(1440, minute + defaultDuration())), null, true);
          }}
          onContextMenu={(event) => {
            if ((event.target as HTMLElement).closest('.cal-ev')) return;
            event.preventDefault();
            const minute = Math.floor(minuteAt(event.clientY) / 15) * 15;
            const slot = slotOf(dayAt(event.clientX), minute, Math.min(1440, minute + defaultDuration()));
            menu.openAt({ x: event.clientX, y: event.clientY }, cal.slotMenu(slot), t('calendar.newEvent'));
          }}
        >
          <div class="cal-tg-gutter" aria-hidden="true">
            {Array.from({ length: 23 }, (_, index) => index + 1).map((hour) => (
              <span key={hour} class="cal-tg-hour" style={{ top: `${(hour / 24) * 100}%` }}>
                {hourFormat.format(Date.UTC(2001, 0, 1, hour))}
              </span>
            ))}
          </div>
          {second ? (
            <div class="cal-tg-gutter cal-tg-gutter2" aria-hidden="true">
              {Array.from({ length: 23 }, (_, index) => index + 1).map((hour) => (
                <span key={hour} class="cal-tg-hour" style={{ top: `${(hour / 24) * 100}%` }}>
                  {shortTime(toInstant(firstDay, { hour, minute: 0 }, cal.zone), second, cal.locale)}
                </span>
              ))}
            </div>
          ) : null}
          {days.map((day, dayIndex) => {
            const placed = segments[dayIndex] ?? [];
            const isToday = sameDate(day, today);
            const above = placed.filter((item) => item.item.endMin <= visible.top + 1);
            const below = placed.filter((item) => item.item.startMin >= visible.bottom - 1);
            const weekend = !cal.workDays.includes(dayOfWeek(day));
            return (
              <div key={`col-${day.month}-${day.day}`} class="cal-col" data-today={isToday ? '' : undefined} data-weekend={weekend ? '' : undefined} data-past={compareDates(day, today) < 0 ? '' : undefined}>
                {above.length ? (
                  <button
                    type="button"
                    class="cal-more-chip cal-more-up"
                    style={{ top: `calc(${(visible.top / 1440) * 100}% + 4px)` }}
                    onClick={() => scrollToMinute(scroller.current, body.current, Math.min(...above.map((item) => item.item.startMin)))}
                  >
                    {t('calendar.earlier', { n: above.length })}
                  </button>
                ) : null}
                {placed.map(({ item, column, columns, span }) => {
                  const occurrence = item.occurrence;
                  const dragging = drag?.key === occurrence.key && drag.moved ? drag : null;
                  const info = cal.calendars.get(`${occurrence.account}/${occurrence.calendarId}`);
                  const movable = canMove(occurrence, info, cal.mine);
                  const style = {
                    top: `${(item.startMin / 1440) * 100}%`,
                    height: `${((item.endMin - item.startMin) / 1440) * 100}%`,
                    insetInlineStart: `calc(${(column / columns) * 100}% + 1px)`,
                    width: `calc(${(span / columns) * 100}% - 3px)`,
                  };
                  const short = item.endMin - item.startMin <= 30;
                  const title = blockTitle(occurrence);
                  const range = short ? null : timeRange(occurrence.start, occurrence.end, cal.zone, cal.locale);
                  return (
                    <button
                      key={occurrence.key}
                      type="button"
                      {...blockProps(occurrence)}
                      data-short={short ? '' : undefined}
                      data-ghost={dragging ? '' : undefined}
                      data-cont-before={item.startsBefore ? '' : undefined}
                      data-cont-after={item.endsAfter ? '' : undefined}
                      style={style}
                      aria-label={blockLabel(occurrence, cal.zone, cal.locale, [title, range])}
                      {...preview.bind(occurrence)}
                      onPointerDown={(event) => onEventDown(event, occurrence, 'move')}
                      onClick={(event) => openBlock(occurrence, event.currentTarget)}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        menu.openAt({ x: event.clientX, y: event.clientY }, cal.menuFor(occurrence), occurrence.event.title ?? '');
                      }}
                    >
                      <span class="cal-ev-title">
                        {title}
                        <BlockIcons occurrence={occurrence} />
                      </span>{' '}
                      {range === null ? null : <span class="cal-ev-time">{range}</span>}
                      {movable && !short ? (
                        <span class="cal-ev-resize" aria-hidden="true" onPointerDown={(event) => onEventDown(event, occurrence, 'resize')} />
                      ) : null}
                    </button>
                  );
                })}
                {drag && drag.moved && drag.kind !== 'create' && drag.toDay === dayIndex ? <DragGhost drag={drag} occurrences={occurrences} /> : null}
                {drag && drag.kind === 'create' && drag.moved && dayIndex >= Math.min(drag.fromDay, drag.toDay) && dayIndex <= Math.max(drag.fromDay, drag.toDay) ? (
                  <CreateGhost drag={drag} dayIndex={dayIndex} />
                ) : null}
                {isToday ? (
                  <div class="cal-now" style={{ top: `${(nowMin / 1440) * 100}%` }} role="presentation">
                    <span class="sr-only">{t('calendar.now')}</span>
                  </div>
                ) : null}
                {below.length ? (
                  <button
                    type="button"
                    class="cal-more-chip cal-more-down"
                    style={{ top: `calc(${(visible.bottom / 1440) * 100}% - 1.75rem)` }}
                    onClick={() => scrollToMinute(scroller.current, body.current, Math.min(...below.map((item) => item.item.startMin)))}
                  >
                    {t('calendar.later', { n: below.length })}
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
      {preview.element}
      {menu.element}
    </div>
  );
}

function scrollToMinute(scroller: HTMLElement | null, grid: HTMLElement | null, minute: number): void {
  if (!scroller || !grid) return;
  const top = grid.offsetTop + (grid.offsetHeight * minute) / 1440 - scroller.clientHeight / 4;
  scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
}

function DragGhost({ drag, occurrences }: Readonly<{ drag: Drag; occurrences: readonly Occurrence[] }>) {
  const cal = useCal();
  const occurrence = occurrences.find((item) => item.key === drag.key);
  if (!occurrence) return null;
  const startMin = wallMinutes(occurrence.start, cal.zone);
  const length = Math.max(15, Math.round((occurrence.end - occurrence.start) / MINUTE_MS));
  const delta = drag.toMin - drag.fromMin;
  const from = drag.kind === 'move' ? startMin + delta : startMin;
  const to = drag.kind === 'move' ? from + length : Math.max(startMin + 15, startMin + length + delta);
  const clampedFrom = Math.max(0, Math.min(1425, from));
  const clampedTo = Math.max(clampedFrom + 15, Math.min(1440, to));
  const label = `${String(Math.floor(clampedFrom / 60)).padStart(2, '0')}:${String(clampedFrom % 60).padStart(2, '0')} – ${String(Math.floor(clampedTo / 60) % 24).padStart(2, '0')}:${String(clampedTo % 60).padStart(2, '0')}`;
  return (
    <div {...blockProps(occurrence)} data-drag="" style={{ top: `${(clampedFrom / 1440) * 100}%`, height: `${((clampedTo - clampedFrom) / 1440) * 100}%`, insetInlineStart: '1px', width: 'calc(100% - 3px)' }} aria-hidden="true">
      <span class="cal-ev-title">{blockTitle(occurrence)}</span>
      <span class="cal-ev-time">{label}</span>
    </div>
  );
}

function CreateGhost({ drag, dayIndex }: Readonly<{ drag: Drag; dayIndex: number }>) {
  const forward = drag.toDay > drag.fromDay || (drag.toDay === drag.fromDay && drag.toMin >= drag.fromMin);
  const first = Math.min(drag.fromDay, drag.toDay);
  const last = Math.max(drag.fromDay, drag.toDay);
  const lo = forward ? drag.fromMin : drag.toMin;
  const hi = (forward ? drag.toMin : drag.fromMin) + 15;
  const top = dayIndex === first ? lo : 0;
  const bottom = dayIndex === last ? Math.min(1440, hi) : 1440;
  return <div class="cal-create-ghost" style={{ top: `${(top / 1440) * 100}%`, height: `${((bottom - top) / 1440) * 100}%` }} aria-hidden="true" />;
}
