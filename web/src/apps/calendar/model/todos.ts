// Planner tasks on the calendar (docs/planner-api.md §5, §6): each task with a
// due day becomes a to-do on that day, never a block of time. Open tasks
// that are past due show on today, marked overdue. Titles on end-to-end lists
// are sealed: they read "Task" unless the person's own calendar copy of the
// task (Stalwart's "☐ <title>" entry, hidden here) says its title, or this
// device opens them (../todos.ts).
import { addDays, compareDates, fromISODate, toISODate, toInstant, zonedParts } from '@lib/time';
import type { PlainDate, PlainTime } from '@lib/time';
import type { TaskItem, TaskListInfo } from '@lib/planner/types';
import type { CalendarEvent } from './types';
import { airdCopy } from './links';
import { isoKey } from './occurrences';

export interface Todo {
  /** The task's id (its line id). */
  readonly key: string;
  readonly item: TaskItem;
  readonly list: TaskListInfo | null;
  /** What it says: its text, or "Task" when sealed and no copy names it. */
  readonly title: string;
  /** Its text is sealed (an end-to-end list) and no copy named it. */
  readonly sealed: boolean;
  /** The list's name ('' when sealed). */
  readonly listName: string;
  /** The day it shows on: its due day, or today when it is open and overdue. */
  readonly day: PlainDate;
  /** The day it is due. */
  readonly dueDay: PlainDate;
  /** Its due time (ms) when it has one; null for a day without a time. */
  readonly time: number | null;
  readonly done: boolean;
  readonly overdue: boolean;
  /** Usernames of its assignees. */
  readonly assignees: readonly string[];
}

const SEALED = /^e2e1\.\d{1,9}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/;

export function looksSealed(value: unknown): boolean {
  return typeof value === 'string' && SEALED.test(value);
}

/** The words of the first line of a task's text (Lists keeps notes on later lines). */
function firstLine(text: string): string {
  return text.split('\n')[0]?.trim() ?? '';
}

/** "☐ Call the vendor" → "Call the vendor"; Aird's stand-in title for hidden titles gives ''. */
export function copyTitle(title: string | undefined): string {
  const text = (title ?? '').replace(/^\s*[☐☑]\s*/u, '').trim();
  return text === 'Aird task' ? '' : text;
}

/** Each hidden Stalwart copy's title by the task it stands for (copy.kind === 'list'). */
export function copyTitles(events: readonly CalendarEvent[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const event of events) {
    const copy = airdCopy(event);
    if (copy?.kind !== 'list') continue;
    const title = copyTitle(event.title);
    if (title && !out.has(copy.id)) out.set(copy.id, title);
  }
  return out;
}

/** The task's due day in `zone`: its date-only day, else the day of its due time. */
export function dueDayOf(item: Pick<TaskItem, 'dueDate' | 'dueAt'>, zone: string): PlainDate | null {
  if (item.dueDate) return fromISODate(item.dueDate);
  const at = item.dueAt ? Date.parse(item.dueAt) : Number.NaN;
  return Number.isFinite(at) ? zonedParts(at, zone).date : null;
}

export interface TodoOptions {
  readonly zone: string;
  readonly today: PlainDate;
  readonly now: number;
  /** Task id → title, from the person's own calendar copies. */
  readonly titles?: ReadonlyMap<string, string>;
  readonly sealedTitle: string;
}

/** A task as a to-do, or null when it has no due day (or isn't a checkbox). */
export function todoOf(item: TaskItem, list: TaskListInfo | null, options: TodoOptions): Todo | null {
  if (item.kind !== 'checkbox') return null;
  const dueDay = dueDayOf(item, options.zone);
  if (!dueDay) return null;
  const timed = !item.dueDate && item.dueAt ? Date.parse(item.dueAt) : Number.NaN;
  const time = Number.isFinite(timed) ? timed : null;
  const done = item.done || item.status === 'done';
  const late = time !== null ? time < options.now : compareDates(dueDay, options.today) < 0;
  const overdue = !done && late;
  const day = overdue && compareDates(dueDay, options.today) < 0 ? options.today : dueDay;
  const sealedText = looksSealed(item.text);
  const fromCopy = options.titles?.get(item.id) ?? '';
  const text = sealedText ? fromCopy : firstLine(item.text);
  const listTitle = list && !looksSealed(list.title) ? list.title : '';
  return {
    key: item.id,
    item,
    list,
    title: text || options.sealedTitle,
    sealed: sealedText && !fromCopy,
    listName: listTitle,
    day,
    dueDay,
    time,
    done,
    overdue,
    assignees: item.assignees.map((person) => person.user),
  };
}

/** Overdue first, then by time (a day without a time first), then by title. */
export function compareTodos(a: Todo, b: Todo): number {
  if (a.done !== b.done) return a.done ? 1 : -1;
  if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
  if ((a.time === null) !== (b.time === null)) return a.time === null ? -1 : 1;
  return (a.time ?? 0) - (b.time ?? 0) || compareDates(a.dueDay, b.dueDay) || a.title.localeCompare(b.title);
}

export function todosOf(items: readonly TaskItem[], lists: Readonly<Record<string, TaskListInfo>>, options: TodoOptions): Todo[] {
  const out: Todo[] = [];
  for (const item of items) {
    const todo = todoOf(item, lists[item.listId] ?? null, options);
    if (todo) out.push(todo);
  }
  return out.sort(compareTodos);
}

/** To-dos by the ISO day they show on. */
export function todosByDay(list: readonly Todo[]): Map<string, Todo[]> {
  const out = new Map<string, Todo[]>();
  for (const todo of list) {
    const key = isoKey(todo.day);
    const day = out.get(key) ?? [];
    day.push(todo);
    out.set(key, day);
  }
  return out;
}

const NINE: PlainTime = { hour: 9, minute: 0 };

/**
 * The quick change that moves a task to `day` (docs/planner-api.md §6): a
 * day-only task moves its date (and its 09:00 instant with it); a task with a
 * time keeps its time of day.
 */
export function moveChange(todo: Pick<Todo, 'item' | 'time'>, day: PlainDate, zone: string): { dueDate?: string | null; dueAt: string } {
  if (todo.time === null) return { dueDate: toISODate(day), dueAt: new Date(toInstant(day, NINE, zone)).toISOString() };
  const { time } = zonedParts(todo.time, zone);
  return { dueAt: new Date(toInstant(day, time, zone)).toISOString() };
}

/** The task as it shows right after a quick change, before the server answers. */
export function withChange(item: TaskItem, change: { readonly done?: boolean; readonly dueDate?: string | null; readonly dueAt?: string | null }): TaskItem {
  const next: { -readonly [K in keyof TaskItem]: TaskItem[K] } = { ...item };
  if (change.done !== undefined) {
    next.done = change.done;
    next.status = change.done ? 'done' : 'todo';
  }
  if (change.dueAt !== undefined) next.dueAt = change.dueAt;
  if (change.dueDate !== undefined) next.dueDate = change.dueDate;
  return next;
}

/** The days a to-do menu offers to move to: today, tomorrow and the next Monday. */
export function quickDays(today: PlainDate): { today: PlainDate; tomorrow: PlainDate; nextWeek: PlainDate } {
  const weekday = new Date(Date.UTC(today.year, today.month - 1, today.day, 12)).getUTCDay();
  const toMonday = ((8 - weekday) % 7) || 7;
  return { today, tomorrow: addDays(today, 1), nextWeek: addDays(today, toMonday) };
}
