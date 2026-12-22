// The month: six weeks of days. Events of a day or more are bars across the
// days; the rest are listed in their day with "+N more" when they don't fit.
// Press and drag across days to create; drag an event to another day to move it.
// With the Planner on, each day lists its to-dos first (drag one to re-date it).
import { useMemo, useRef, useState } from 'preact/hooks';
import type { TargetedPointerEvent } from 'preact';
import { useContextMenu } from '@kit/menu';
import { Popover, pointAnchor } from '@kit/popover';
import { addDays, dayOfWeek, formatter, sameDate, toInstant } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { t } from '@shell';
import { blockLabel, blockProps, BlockIcons, blockTitle, useHoverPreview } from './Block';
import { canMove, useCal } from './context';
import { shortTime } from './format';
import { placeBars } from './model/layout';
import type { Occurrence } from './model/occurrences';
import { byDay, isLong, isoKey } from './model/occurrences';
import { isoWeek } from './model/time';
import type { Todo } from './model/todos';
import { TodoChip, useTodoDrag, useTodoMenu } from './Todo';

const ROWS_DESKTOP = 4;
const ROWS_PHONE = 3;

interface Press {
  readonly kind: 'create' | 'move';
  readonly from: number;
  readonly to: number;
  readonly moved: boolean;
  readonly key?: string;
}

export function MonthView({ days, occurrences }: Readonly<{ days: readonly PlainDate[]; occurrences: readonly Occurrence[] }>) {
  const cal = useCal();
  const preview = useHoverPreview();
  const menu = useContextMenu();
  const [more, setMore] = useState<{ day: PlainDate; el: HTMLElement } | null>(null);
  const [press, setPress] = useState<Press | null>(null);
  const pressRef = useRef<Press | null>(null);
  const suppressClick = useRef(false);
  const weeks = useMemo(() => Array.from({ length: Math.ceil(days.length / 7) }, (_, index) => days.slice(index * 7, index * 7 + 7)), [days]);
  const perDay = useMemo(() => byDay(occurrences, days, cal.zone), [occurrences, days, cal.zone]);
  const rows = cal.size === 'phone' ? ROWS_PHONE : ROWS_DESKTOP;
  const month = cal.anchor.month;
  const dayLabel = formatter(cal.locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  // The 1st shows "Dec 1", so its name says "Tuesday, Dec 1" (the name holds what it shows).
  const monthDay = formatter(cal.locale, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const firstDayLabel = formatter(cal.locale, { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const firstOfMonth = (day: PlainDate) => day.day === 1 && day.month === month;
  const weekdayShort = formatter(cal.locale, { weekday: cal.size === 'phone' ? 'narrow' : 'short', timeZone: 'UTC' });
  const todoMenu = useTodoMenu();
  const todoDrag = useTodoDrag(
    (x, y) => cellAt(x, y),
    (todo, cell) => {
      const day = days[cell];
      if (day && cal.todos && !sameDate(day, todo.day)) void cal.todos.moveTo(todo, day).catch(() => undefined);
    },
  );
  const todosOn = (day: PlainDate): readonly Todo[] => cal.todos?.byDay.get(isoKey(day)) ?? [];

  function update(next: Press | null) {
    pressRef.current = next;
    setPress(next);
  }

  function cellAt(x: number, y: number): number | null {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-cell]');
    return el ? Number(el.dataset.cell) : null;
  }

  function follow(event: PointerEvent, kind: Press['kind'], start: number, occurrence?: Occurrence) {
    const x = event.clientX;
    const y = event.clientY;
    update({ kind, from: start, to: start, moved: false, key: occurrence?.key });
    const onMove = (moveEvent: PointerEvent) => {
      const current = pressRef.current;
      if (!current) return;
      if (!current.moved && Math.abs(moveEvent.clientX - x) < 5 && Math.abs(moveEvent.clientY - y) < 5) return;
      const cell = cellAt(moveEvent.clientX, moveEvent.clientY);
      if (cell !== null && (cell !== current.to || !current.moved)) update({ ...current, to: cell, moved: true });
    };
    const stop = () => {
      globalThis.removeEventListener('pointermove', onMove);
      globalThis.removeEventListener('pointerup', onUp);
      globalThis.removeEventListener('pointercancel', onCancel);
    };
    const onCancel = () => {
      stop();
      update(null);
    };
    const onUp = (upEvent: PointerEvent) => {
      stop();
      const done = pressRef.current;
      update(null);
      if (!done) return;
      if (done.kind === 'create') {
        const first = days[Math.min(done.from, done.to)];
        const last = days[Math.max(done.from, done.to)];
        if (!first || !last) return;
        cal.create(
          { start: toInstant(first, { hour: 0, minute: 0 }, cal.zone), end: toInstant(addDays(last, 1), { hour: 0, minute: 0 }, cal.zone), allDay: true },
          pointAnchor(upEvent.clientX, upEvent.clientY),
        );
        return;
      }
      if (!done.moved || !occurrence) return;
      suppressClick.current = true;
      setTimeout(() => {
        suppressClick.current = false;
      }, 0);
      const delta = done.to - done.from;
      if (delta) void cal.move(occurrence, delta * 1440, 0).catch(() => undefined);
    };
    globalThis.addEventListener('pointermove', onMove);
    globalThis.addEventListener('pointerup', onUp);
    globalThis.addEventListener('pointercancel', onCancel);
  }

  function itemDown(event: TargetedPointerEvent<HTMLElement>, occurrence: Occurrence, cell: number) {
    if (event.button !== 0 || event.pointerType !== 'mouse') return;
    if (!canMove(occurrence, cal.calendars.get(`${occurrence.account}/${occurrence.calendarId}`), cal.mine)) return;
    event.stopPropagation();
    preview.hide();
    follow(event, 'move', cell, occurrence);
  }

  function openItem(occurrence: Occurrence, el: HTMLElement) {
    if (suppressClick.current) return;
    cal.open(occurrence, el);
  }

  function itemMenu(event: MouseEvent, occurrence: Occurrence) {
    event.preventDefault();
    event.stopPropagation();
    menu.openAt({ x: event.clientX, y: event.clientY }, cal.menuFor(occurrence), occurrence.event.title ?? '');
  }

  const selected = press?.kind === 'create' && press.moved ? { lo: Math.min(press.from, press.to), hi: Math.max(press.from, press.to) } : null;
  const dropAt = press?.kind === 'move' && press.moved ? press.to : null;

  return (
    <div class="cal-month" data-weeknos={cal.weekNumbers ? '' : undefined}>
      <div class="cal-month-head" aria-hidden="true">
        {cal.weekNumbers ? <span class="cal-weekno-head" /> : null}
        {(weeks[0] ?? []).map((day) => (
          <span key={dayOfWeek(day)} class="cal-month-dow">
            {weekdayShort.format(Date.UTC(day.year, day.month - 1, day.day, 12))}
          </span>
        ))}
      </div>
      {/* A group, not a grid: there is no arrow-key grid navigation. Every
          day's button and every event's name says its date. */}
      <div class="cal-month-body" role="group" aria-label={t('calendar.view.month')}>
        {weeks.map((week, weekIndex) => {
          const longOnes = week.flatMap((day) => (perDay.get(isoKey(day)) ?? []).filter(isLong));
          const unique = [...new Map(longOnes.map((item) => [item.key, item])).values()];
          const bars = placeBars(unique, week, cal.zone);
          const laneCount = bars.reduce((most, bar) => Math.max(most, bar.lane + 1), 0);
          const shownLanes = Math.min(laneCount, rows - 1);
          return (
            <div key={isoKey(week[0]!)} class="cal-month-week" style={{ '--cal-lanes': String(shownLanes) }}>
              {cal.weekNumbers ? (
                <span class="cal-weekno">
                  {t('calendar.weekShort', { n: isoWeek(week[0]!) })}
                </span>
              ) : null}
              <div class="cal-month-cells">
                {week.map((day, dayIndex) => {
                  const cell = weekIndex * 7 + dayIndex;
                  const list = perDay.get(isoKey(day)) ?? [];
                  const timed = list.filter((item) => !isLong(item));
                  const todos = todosOn(day);
                  const hiddenBars = bars.filter((bar) => bar.lane >= shownLanes && dayIndex >= bar.from && dayIndex <= bar.to).length;
                  const laneRowsUsed = shownLanes;
                  const room = Math.max(0, rows - laneRowsUsed);
                  const fits = todos.length + timed.length + hiddenBars <= room;
                  // When they don't all fit, the last line says "+N more".
                  const lines = fits ? room : Math.max(0, room - 1);
                  const shownTodos = todos.slice(0, lines);
                  const shownTimed = timed.slice(0, Math.max(0, lines - shownTodos.length));
                  const hidden = todos.length - shownTodos.length + timed.length - shownTimed.length + hiddenBars;
                  const isToday = sameDate(day, cal.today);
                  const outside = day.month !== month;
                  const inSelection = selected && cell >= selected.lo && cell <= selected.hi;
                  return (
                    <div
                      key={isoKey(day)}
                      class="cal-month-cell"
                      data-cell={cell}
                      data-today={isToday ? '' : undefined}
                      data-outside={outside ? '' : undefined}
                      data-weekend={cal.workDays.includes(dayOfWeek(day)) ? undefined : ''}
                      data-selected={inSelection ? '' : undefined}
                      data-drop={dropAt === cell || (todoDrag.drag?.moved && todoDrag.drag.target === cell) ? '' : undefined}
                      onPointerDown={(event) => {
                        if (event.button !== 0 || (event.target as HTMLElement).closest('button')) return;
                        preview.hide();
                        follow(event, 'create', cell);
                      }}
                      onContextMenu={(event) => {
                        if ((event.target as HTMLElement).closest('.cal-ev')) return;
                        event.preventDefault();
                        menu.openAt(
                          { x: event.clientX, y: event.clientY },
                          cal.slotMenu({ start: toInstant(day, { hour: 0, minute: 0 }, cal.zone), end: toInstant(addDays(day, 1), { hour: 0, minute: 0 }, cal.zone), allDay: true }),
                          t('calendar.newEvent'),
                        );
                      }}
                    >
                      <button
                        type="button"
                        class="cal-month-date"
                        aria-label={(firstOfMonth(day) ? firstDayLabel : dayLabel).format(Date.UTC(day.year, day.month - 1, day.day, 12))}
                        aria-current={isToday ? 'date' : undefined}
                        onClick={() => cal.goto(day, 'day')}
                      >
                        {firstOfMonth(day) ? monthDay.format(Date.UTC(day.year, day.month - 1, 1, 12)) : day.day}
                      </button>
                      <div class="cal-month-items" style={{ paddingTop: `calc(${shownLanes} * var(--cal-bar-step))` }}>
                        {shownTodos.map((todo) => (
                          <TodoChip
                            key={todo.key}
                            todo={todo}
                            variant="item"
                            dragging={todoDrag.drag?.moved === true && todoDrag.drag.key === todo.key}
                            onPointerDown={(event) => todoDrag.down(event, todo, cell)}
                            onMenu={todoMenu.open}
                            suppressClick={todoDrag.suppressed}
                          />
                        ))}
                        {shownTimed.map((occurrence) => {
                          const when = shortTime(occurrence.start, cal.zone, cal.locale);
                          const title = blockTitle(occurrence);
                          return (
                            <button
                              key={occurrence.key}
                              type="button"
                              {...blockProps(occurrence)}
                              data-item=""
                              aria-label={blockLabel(occurrence, cal.zone, cal.locale, [when, title])}
                              {...preview.bind(occurrence)}
                              onPointerDown={(event) => itemDown(event, occurrence, cell)}
                              onClick={(event) => openItem(occurrence, event.currentTarget)}
                              onContextMenu={(event) => itemMenu(event, occurrence)}
                            >
                              <span class="cal-dot" aria-hidden="true" />
                              {/* The spaces between the spans (flex drops them) keep the words apart for assistive tech. */}
                              <span class="cal-ev-when">{when}</span>{' '}
                              <span class="cal-ev-title">{title}</span>
                            </button>
                          );
                        })}
                        {hidden > 0 ? (
                          <button type="button" class="cal-more-link" onClick={(event) => setMore({ day, el: event.currentTarget })}>
                            {t('calendar.moreCount', { n: hidden })}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div class="cal-month-bars" aria-hidden="false">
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
                      onPointerDown={(event) => itemDown(event, bar.occurrence, weekIndex * 7 + bar.from)}
                      onClick={(event) => openItem(bar.occurrence, event.currentTarget)}
                      onContextMenu={(event) => itemMenu(event, bar.occurrence)}
                    >
                      <span class="cal-ev-title">{blockTitle(bar.occurrence)}</span>
                      <BlockIcons occurrence={bar.occurrence} />
                    </button>
                  ))}
              </div>
            </div>
          );
        })}
      </div>
      {more ? (
        <DayPopover
          day={more.day}
          anchor={more.el}
          list={perDay.get(isoKey(more.day)) ?? []}
          todos={todosOn(more.day)}
          onTodoMenu={todoMenu.open}
          onClose={() => setMore(null)}
          onOpen={(occurrence, el) => {
            setMore(null);
            cal.open(occurrence, el);
          }}
        />
      ) : null}
      {preview.element}
      {menu.element}
      {todoMenu.element}
    </div>
  );
}

/** Every event (and to-do) of a day, from "+N more". */
export function DayPopover({
  day,
  anchor,
  list,
  todos = [],
  onTodoMenu,
  onClose,
  onOpen,
}: Readonly<{
  day: PlainDate;
  anchor: HTMLElement;
  list: readonly Occurrence[];
  todos?: readonly Todo[];
  onTodoMenu?: (todo: Todo, at: HTMLElement | { x: number; y: number }) => void;
  onClose: () => void;
  onOpen: (occurrence: Occurrence, el: HTMLElement) => void;
}>) {
  const cal = useCal();
  const title = formatter(cal.locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(Date.UTC(day.year, day.month - 1, day.day, 12));
  return (
    <Popover anchor={anchor} open onClose={onClose} role="dialog" label={title} focus placement="bottom" class="cal-day-popover">
      <div class="flex flex-col gap-1 p-2">
        <button type="button" class="cal-day-popover-title" onClick={() => cal.goto(day, 'day')}>
          {title}
        </button>
        {list.length === 0 && todos.length === 0 ? <p class="text-fg-muted p-2 text-sm">{t('calendar.noEventsDay')}</p> : null}
        {onTodoMenu ? todos.map((todo) => <TodoChip key={todo.key} todo={todo} variant="item" onMenu={onTodoMenu} />) : null}
        {list.map((occurrence) => {
          const when = isLong(occurrence) ? t('calendar.allDay') : shortTime(occurrence.start, cal.zone, cal.locale);
          const title = blockTitle(occurrence);
          return (
            <button key={occurrence.key} type="button" {...blockProps(occurrence)} data-item="" aria-label={blockLabel(occurrence, cal.zone, cal.locale, [when, title])} onClick={(event) => onOpen(occurrence, event.currentTarget)}>
              <span class="cal-dot" aria-hidden="true" />
              <span class="cal-ev-when">{when}</span>{' '}
              <span class="cal-ev-title">{title}</span>
            </button>
          );
        })}
      </div>
    </Popover>
  );
}
