// How Polls shows deadlines.
import { daysBetween, formatInstant, localTimeZone, relativeDay, todayIn, zonedParts } from '@lib/time';
import { ms } from './model';

/** "today 17:00", "tomorrow", "Fri 12 Dec 18:00": short, for a chip. */
export function whenLabel(iso: string | null, now = Date.now(), zone = localTimeZone()): string {
  const at = ms(iso);
  if (at === null) return '';
  const { date } = zonedParts(at, zone);
  const today = todayIn(zone, now);
  const days = daysBetween(today, date);
  const day = Math.abs(days) <= 1 ? relativeDay(date, today) : formatInstant(at, { weekday: 'short', day: 'numeric', month: 'short', ...(Math.abs(days) > 300 ? { year: 'numeric' } : {}) }, zone);
  return `${day} ${formatInstant(at, { hour: 'numeric', minute: '2-digit' }, zone)}`;
}

/** A full date and time, for tooltips and screen readers. */
export function fullWhen(iso: string | null, zone = localTimeZone()): string {
  const at = ms(iso);
  return at === null ? '' : formatInstant(at, { dateStyle: 'full', timeStyle: 'short' }, zone);
}
