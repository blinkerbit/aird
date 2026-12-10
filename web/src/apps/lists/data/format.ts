// How Lists shows times and progress.
import { daysBetween, formatInstant, localTimeZone, relativeDay, todayIn, zonedParts } from '@lib/time';
import { t } from '@shell';

/** Milliseconds of an ISO time, or null. */
export function ms(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : null;
}

/** "today 09:30", "tomorrow", "Fri 12 Dec 18:00": short, for a chip. */
export function whenLabel(iso: string | null, now = Date.now(), zone = localTimeZone()): string {
  const at = ms(iso);
  if (at === null) return '';
  const { date, time } = zonedParts(at, zone);
  const today = todayIn(zone, now);
  const days = daysBetween(today, date);
  const day = Math.abs(days) <= 1 ? relativeDay(date, today) : formatInstant(at, { weekday: 'short', day: 'numeric', month: 'short', ...(Math.abs(days) > 300 ? { year: 'numeric' } : {}) }, zone);
  const midnight = time.hour === 0 && time.minute === 0;
  return midnight ? day : `${day} ${formatInstant(at, { hour: 'numeric', minute: '2-digit' }, zone)}`;
}

/** A full date and time, for tooltips and screen readers. */
export function fullWhen(iso: string | null, zone = localTimeZone()): string {
  const at = ms(iso);
  return at === null ? '' : formatInstant(at, { dateStyle: 'full', timeStyle: 'short' }, zone);
}

export function isOverdue(iso: string | null, done: boolean, now = Date.now()): boolean {
  const at = ms(iso);
  return !done && at !== null && at < now;
}

/** "3 of 7 done", or the item count for lists without checkboxes. */
export function progressLabel(progress: { readonly done: number; readonly total: number }, items: number): string {
  if (progress.total > 0) return t('lists.progress', { done: progress.done, total: progress.total });
  return items ? t('lists.itemCount', { count: items }) : t('lists.empty.short');
}
