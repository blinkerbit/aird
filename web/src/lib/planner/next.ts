// Where a repeating task went when it was ticked: the server moves it to its
// next date and opens it again (docs/planner-api.md §3), and the toast says
// when that is. No strings of its own: each section words the message.
import type { PlainDate } from '@lib/time';
import { formatDate, formatLocale, formatTime, localTimeZone, plainDate, todayIn, zonedParts } from '@lib/time';

interface Due {
  readonly done: boolean;
  readonly dueAt?: string | null;
  readonly dueDate?: string | null;
  readonly repeat?: string | null;
}

/** Whether a tick made the task roll on: it repeats, was ticked done, and came back open. */
export function rolledOn(ticked: boolean, after: Due): boolean {
  return ticked && !after.done && Boolean(after.repeat) && Boolean(after.dueAt || after.dueDate);
}

/** "Mon 4 Jan, 9:00" (times as the app shows them), or the day alone for a day-only task ('' without a due date). */
export function nextDueText(task: Pick<Due, 'dueAt' | 'dueDate'>, zone = localTimeZone(), locale = formatLocale(), now = Date.now()): string {
  const year = todayIn(zone, now).year;
  const dayText = (date: PlainDate) => formatDate(date, { weekday: 'short', day: 'numeric', month: 'short', ...(date.year === year ? {} : { year: 'numeric' }) }, locale);
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(task.dueDate ?? '');
  if (day) return dayText(plainDate(Number(day[1]), Number(day[2]), Number(day[3])));
  const at = task.dueAt ? Date.parse(task.dueAt) : Number.NaN;
  if (!Number.isFinite(at)) return '';
  const parts = zonedParts(at, zone);
  return `${dayText(parts.date)}, ${formatTime(parts.time, locale)}`;
}
