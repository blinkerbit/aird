// My tasks in order (docs/planner-api.md §6): overdue, today, each coming day,
// and no date; the filters (list, tag, priority) on top of the scope the
// server answers for; and the change that moves a task to another day.
import type { TaskItem, TaskListInfo, TaskPriority } from '@lib/planner/types';
import type { PlainDate } from '@lib/time';
import { addDays, compareDates, daysBetween, fromISODate, toInstant, toISODate, zonedParts } from '@lib/time';

/** A task as My tasks shows it: its words opened (encrypted lists), with its list. */
export interface MyTask extends TaskItem {
  readonly list: TaskListInfo | null;
}

export type GroupKey = 'overdue' | 'none' | `day:${string}`;

export interface TaskGroup {
  readonly key: GroupKey;
  /** The day of a day group, else null. */
  readonly day: PlainDate | null;
  readonly tasks: readonly MyTask[];
}

/** Days always shown from today, even empty, so a task can be moved onto them. */
export const WEEK_DAYS = 7;

export function dueDayOf(task: Pick<TaskItem, 'dueAt' | 'dueDate'>, zone: string): PlainDate | null {
  if (task.dueDate) return fromISODate(task.dueDate);
  if (!task.dueAt) return null;
  const at = Date.parse(task.dueAt);
  return Number.isFinite(at) ? zonedParts(at, zone).date : null;
}

const RANK: Readonly<Record<TaskPriority, number>> = { urgent: 0, high: 1, normal: 2, none: 3, low: 4 };

/** Within a group: open first, then by due time, priority and words. */
function inOrder(a: MyTask, b: MyTask): number {
  if (a.done !== b.done) return a.done ? 1 : -1;
  const due = (a.dueAt ?? '').localeCompare(b.dueAt ?? '');
  if (due) return due;
  return RANK[a.priority] - RANK[b.priority] || a.text.localeCompare(b.text);
}

/** Overdue (open tasks only), today and the next days (always), each later day with tasks, then no date. */
export function groupTasks(tasks: readonly MyTask[], today: PlainDate, zone: string): TaskGroup[] {
  const overdue: MyTask[] = [];
  const none: MyTask[] = [];
  const days = new Map<string, MyTask[]>();
  for (let step = 0; step < WEEK_DAYS; step++) days.set(toISODate(addDays(today, step)), []);
  for (const task of tasks) {
    const day = dueDayOf(task, zone);
    if (!day) none.push(task);
    else if (compareDates(day, today) < 0) {
      // A finished task from before today isn't overdue: it shows on its day only while finished ones show.
      if (!task.done) overdue.push(task);
    } else {
      const key = toISODate(day);
      days.set(key, [...(days.get(key) ?? []), task]);
    }
  }
  const groups: TaskGroup[] = [];
  if (overdue.length) groups.push({ key: 'overdue', day: null, tasks: overdue.toSorted(inOrder) });
  for (const [iso, list] of [...days].toSorted(([a], [b]) => a.localeCompare(b))) {
    groups.push({ key: `day:${iso}`, day: fromISODate(iso), tasks: list.toSorted(inOrder) });
  }
  groups.push({ key: 'none', day: null, tasks: none.toSorted(inOrder) });
  return groups;
}

export interface TaskFilter {
  readonly listIds: readonly string[];
  readonly labels: readonly string[];
  readonly priority: readonly TaskPriority[];
}

export const NO_FILTER: TaskFilter = { listIds: [], labels: [], priority: [] };

export function filterTasks(tasks: readonly MyTask[], filter: TaskFilter): MyTask[] {
  return tasks.filter(
    (task) =>
      (!filter.listIds.length || filter.listIds.includes(task.listId)) &&
      (!filter.labels.length || task.labels.some((label) => filter.labels.includes(label))) &&
      (!filter.priority.length || filter.priority.includes(task.priority)),
  );
}

export function isFiltered(filter: TaskFilter): boolean {
  return filter.listIds.length > 0 || filter.labels.length > 0 || filter.priority.length > 0;
}

/**
 * The change that moves a task to `day` (null: no date). A task with a time
 * keeps it; one with a day only (or none before) stays a day-only task.
 * Both fields go together: dueAt alone clears dueDate.
 */
export function moveTo(task: Pick<TaskItem, 'dueAt' | 'dueDate'>, day: PlainDate | null, zone: string): { readonly dueAt: string | null; readonly dueDate: string | null } {
  if (!day) return { dueAt: null, dueDate: null };
  const at = task.dueAt ? Date.parse(task.dueAt) : NaN;
  if (task.dueDate || !Number.isFinite(at)) return { dueAt: new Date(toInstant(day, { hour: 9, minute: 0 }, zone)).toISOString(), dueDate: toISODate(day) };
  const { time } = zonedParts(at, zone);
  return { dueAt: new Date(toInstant(day, time, zone)).toISOString(), dueDate: null };
}

/** Whether a task is late: an open one whose due day is before today. */
export function isLate(task: MyTask, today: PlainDate, zone: string): boolean {
  const day = dueDayOf(task, zone);
  return !task.done && day !== null && daysBetween(today, day) < 0;
}
