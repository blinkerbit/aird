// How a Planner to-do looks on the calendar (docs/planner-release.md §D): a
// tick box (hollow while open, filled once done), its time if it has one, its
// title, and the person who has it; a red edge when it is overdue. It is never
// a block of time. The box ticks it in place; the rest opens its menu (Open
// task, Block time, move it); with a mouse it can be dragged to another day.
// The day and week grids show to-dos in a row under the all-day lane.
import { useRef, useState } from 'preact/hooks';
import type { ComponentChildren, TargetedMouseEvent, TargetedPointerEvent } from 'preact';
import { Avatar } from '@kit/avatar';
import { Icon } from '@kit/icons';
import { useContextMenu } from '@kit/menu';
import { pulse } from '@kit/motion';
import { formatter, sameDate } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { t } from '@lib/i18n';
import { useCal } from './context';
import { shortTime } from './format';
import { isoKey } from './model/occurrences';
import type { Todo } from './model/todos';

/** To-dos a day shows in the grid's to-do row before "+N more". */
const LANE_TODOS = 3;
const DRAG_THRESHOLD_PX = 5;

type At = HTMLElement | { readonly x: number; readonly y: number };

/** What a to-do is called: what it shows, then its day, its list, its state and who has it. */
export function todoLabel(todo: Todo, zone: string, locale: string): string {
  const day = formatter(locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(Date.UTC(todo.dueDay.year, todo.dueDay.month - 1, todo.dueDay.day, 12));
  // It starts with what the chip shows (its time, then its title), so voice control finds it by what people see.
  const time = todo.time === null ? '' : shortTime(todo.time, zone, locale);
  const parts = [time, todo.title, t('calendar.todo.due', { when: day }), todo.listName];
  if (todo.overdue) parts.push(t('calendar.todo.overdue'));
  if (todo.done) parts.push(t('calendar.todo.done'));
  if (todo.assignees.length) parts.push(t('calendar.todo.assigned', { names: todo.assignees.join(', ') }));
  return parts.filter(Boolean).join(', ');
}

/** Only a viewer of a list may not tick or move its tasks (docs/planner-api.md §3). */
export function mayChange(todo: Todo): boolean {
  return todo.list?.role !== 'viewer';
}

export interface TodoChipProps {
  readonly todo: Todo;
  /** 'lane': the grid's to-do row; 'item': a month cell or the day popover; 'row': the agenda. */
  readonly variant: 'lane' | 'item' | 'row';
  readonly dragging?: boolean;
  readonly onPointerDown?: (event: TargetedPointerEvent<HTMLElement>) => void;
  readonly onMenu: (todo: Todo, at: At) => void;
  /** A drag just ended on it: its click isn't a click. */
  readonly suppressClick?: () => boolean;
}

export function TodoChip({ todo, variant, dragging, onPointerDown, onMenu, suppressClick }: Readonly<TodoChipProps>) {
  const cal = useCal();
  const todos = cal.todos ?? null;
  const box = useRef<HTMLButtonElement>(null);
  const [failed, setFailed] = useState(false);
  const busy = todos?.busy.has(todo.key) ?? false;
  const changeable = mayChange(todo) && todos !== null;

  const tick = async (event: TargetedMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!todos || busy || !changeable) return;
    try {
      await todos.tick(todo);
      pulse(box.current, 'success');
    } catch {
      setFailed(true);
      pulse(box.current, 'error');
      setTimeout(() => setFailed(false), 1600);
    }
  };

  return (
    <div
      class="cal-todo"
      data-variant={variant}
      data-done={todo.done ? '' : undefined}
      data-overdue={todo.overdue ? '' : undefined}
      data-busy={busy ? '' : undefined}
      data-failed={failed ? '' : undefined}
      data-dragging={dragging ? '' : undefined}
      data-sealed={todo.sealed ? '' : undefined}
    >
      <button
        ref={box}
        type="button"
        role="checkbox"
        class="cal-todo-box"
        aria-checked={todo.done}
        aria-busy={busy ? 'true' : undefined}
        aria-label={t(todo.done ? 'calendar.todo.markOpen' : 'calendar.todo.markDone', { title: todo.title })}
        disabled={!changeable}
        onClick={(event) => void tick(event)}
      >
        <span class="cal-todo-mark" aria-hidden="true">
          {todo.done ? <Icon name="check" size={10} /> : null}
        </span>
      </button>
      <button
        type="button"
        class="cal-todo-main"
        aria-label={todoLabel(todo, cal.zone, cal.locale)}
        aria-haspopup="menu"
        onPointerDown={onPointerDown}
        onClick={(event) => {
          if (suppressClick?.()) return;
          onMenu(todo, event.currentTarget);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onMenu(todo, { x: event.clientX, y: event.clientY });
        }}
      >
        <TodoFace todo={todo} variant={variant} />
      </button>
    </div>
  );
}

/** What the chip shows: its time, title, list (in the agenda) and who has it. */
function TodoFace({ todo, variant }: Readonly<{ todo: Todo; variant: TodoChipProps['variant'] }>) {
  const cal = useCal();
  const assignee = todo.assignees[0];
  const more = todo.assignees.length - 1;
  return (
    <>
      {todo.time === null ? null : <span class="cal-todo-time">{shortTime(todo.time, cal.zone, cal.locale)}</span>}{' '}
      <span class="cal-todo-title">{todo.title}</span>{' '}
      {variant === 'row' && todo.listName ? <span class="cal-todo-list">{todo.listName}</span> : null}
      {assignee ? (
        <span class="cal-todo-who" aria-hidden="true">
          <Avatar person={{ username: assignee, name: assignee, avatarUrl: `/api/avatar/${encodeURIComponent(assignee)}` }} size={variant === 'row' ? 20 : 16} label="" />
          {more > 0 ? <span class="cal-todo-more">+{more}</span> : null}
        </span>
      ) : null}
    </>
  );
}

export interface TodoDrag {
  readonly key: string;
  readonly from: number;
  readonly target: number;
  readonly moved: boolean;
}

/**
 * Drag a to-do to another day with a mouse (phones and keyboards use its menu).
 * `targetAt` says which day index a point is over; `onDrop` gets the to-do and
 * the day index it was let go on.
 */
export function useTodoDrag(targetAt: (x: number, y: number) => number | null, onDrop: (todo: Todo, index: number) => void) {
  const [drag, setDrag] = useState<TodoDrag | null>(null);
  const current = useRef<TodoDrag | null>(null);
  const suppress = useRef(false);
  const update = (next: TodoDrag | null) => {
    current.current = next;
    setDrag(next);
  };
  const down = (event: TargetedPointerEvent<HTMLElement>, todo: Todo, from: number) => {
    if (event.button !== 0 || event.pointerType !== 'mouse' || !mayChange(todo)) return;
    // The views' own presses (new event, swipe) stay out of it.
    event.stopPropagation();
    const x = event.clientX;
    const y = event.clientY;
    update({ key: todo.key, from, target: from, moved: false });
    const onMove = (move: PointerEvent) => {
      const now = current.current;
      if (!now) return;
      if (!now.moved && Math.abs(move.clientX - x) < DRAG_THRESHOLD_PX && Math.abs(move.clientY - y) < DRAG_THRESHOLD_PX) return;
      const target = targetAt(move.clientX, move.clientY) ?? now.target;
      if (target !== now.target || !now.moved) update({ ...now, target, moved: true });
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
    const onUp = () => {
      stop();
      const done = current.current;
      update(null);
      if (!done?.moved) return;
      suppress.current = true;
      setTimeout(() => {
        suppress.current = false;
      }, 0);
      if (done.target !== done.from) onDrop(todo, done.target);
    };
    globalThis.addEventListener('pointermove', onMove);
    globalThis.addEventListener('pointerup', onUp);
    globalThis.addEventListener('pointercancel', onCancel);
  };
  return { drag, down, suppressed: () => suppress.current };
}

/** Opens a to-do's menu from the chip, or where it was right-clicked. */
export function useTodoMenu() {
  const cal = useCal();
  const menu = useContextMenu();
  const open = (todo: Todo, at: At) => {
    const entries = cal.todoMenu?.(todo) ?? [];
    if (!entries.length) return;
    if (at instanceof HTMLElement) menu.openFrom(at, entries, todo.title);
    else menu.openAt(at, entries, todo.title);
  };
  return { open, element: menu.element };
}

/** The grid's to-do row: each day's to-dos under the all-day lane (shown when any day here has one). */
export function TodoLane({ days }: Readonly<{ days: readonly PlainDate[] }>) {
  const cal = useCal();
  const todos = cal.todos ?? null;
  const cells = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const menu = useTodoMenu();
  const drag = useTodoDrag(
    (x) => {
      const list = [...(cells.current?.querySelectorAll<HTMLElement>('.cal-todo-cell') ?? [])];
      const index = list.findIndex((cell) => {
        const box = cell.getBoundingClientRect();
        return x >= box.left && x < box.right;
      });
      return index >= 0 ? index : null;
    },
    (todo, index) => {
      const day = days[index];
      if (day && todos && !sameDate(day, todo.day)) void todos.moveTo(todo, day).catch(() => undefined);
    },
  );
  if (!todos) return null;
  const perDay = days.map((day) => todos.byDay.get(isoKey(day)) ?? []);
  const most = perDay.reduce((top, list) => Math.max(top, list.length), 0);
  if (!most) return null;
  const limit = open ? most : LANE_TODOS;
  return (
    <>
      <div class="cal-tg-allday-label cal-tg-todo-label">
        <span>{t('calendar.todo.lane')}</span>
        {most > LANE_TODOS ? (
          <button type="button" class="cal-link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? t('calendar.less') : t('calendar.todo.showAll')}
          </button>
        ) : null}
      </div>
      <div ref={cells} class="cal-tg-todo-grid" role="group" aria-label={t('calendar.todo.lane')}>
        {days.map((day, index) => {
          const list = perDay[index] ?? [];
          const shown = list.slice(0, limit);
          const hidden = list.length - shown.length;
          return (
            <div key={isoKey(day)} class="cal-todo-cell" data-today={sameDate(day, cal.today) ? '' : undefined} data-drop={drag.drag?.moved && drag.drag.target === index ? '' : undefined}>
              {shown.map((todo) => (
                <TodoChip
                  key={todo.key}
                  todo={todo}
                  variant="lane"
                  dragging={drag.drag?.moved === true && drag.drag.key === todo.key}
                  onPointerDown={(event) => drag.down(event, todo, index)}
                  onMenu={menu.open}
                  suppressClick={drag.suppressed}
                />
              ))}
              {hidden > 0 ? (
                <button type="button" class="cal-more-link" onClick={() => setOpen(true)}>
                  {t('calendar.moreCount', { n: hidden })}
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
      {menu.element}
    </>
  );
}

/** The tasks view with the Planner on: each day's to-dos, with their lists. */
export function TodoAgenda({ days, empty }: Readonly<{ days: readonly PlainDate[]; empty: ComponentChildren }>) {
  const cal = useCal();
  const todos = cal.todos ?? null;
  const menu = useTodoMenu();
  if (!todos) return null;
  const heading = formatter(cal.locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  const withTodos = days.filter((day) => (todos.byDay.get(isoKey(day)) ?? []).length > 0);
  if (!withTodos.length) return <>{todos.status === 'loading' ? null : empty}</>;
  return (
    <>
      {withTodos.map((day) => {
        const key = isoKey(day);
        const isToday = sameDate(day, cal.today);
        return (
          <section key={key} class="cal-agenda-day" aria-labelledby={`todos-${key}`} data-today={isToday ? '' : undefined}>
            <h2 id={`todos-${key}`} class="cal-agenda-heading">
              <button type="button" class="cal-link-btn" onClick={() => cal.goto(day, 'day')}>
                {heading.format(Date.UTC(day.year, day.month - 1, day.day, 12))}
              </button>
            </h2>
            <ul class="cal-agenda-list">
              {(todos.byDay.get(key) ?? []).map((todo) => (
                <li key={todo.key}>
                  <TodoChip todo={todo} variant="row" onMenu={menu.open} />
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {menu.element}
    </>
  );
}
