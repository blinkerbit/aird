// Short times for the chat list and messages, in the person's locale.
import { formatInstant } from '@lib/time';

const DAY = 24 * 60 * 60 * 1000;

function ms(iso: string): number {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? 0 : at;
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** "10:42", "Mon" or "12 Mar" for a list row. */
export function listTime(iso: string, now = Date.now()): string {
  const at = ms(iso);
  if (!at) return '';
  if (sameDay(new Date(at), new Date(now))) return formatInstant(at, { hour: 'numeric', minute: '2-digit' });
  if (now - at < 6 * DAY) return formatInstant(at, { weekday: 'short' });
  return formatInstant(at, { day: 'numeric', month: 'short' });
}

/** The time under a message. */
export function messageTime(iso: string): string {
  const at = ms(iso);
  return at ? formatInstant(at, { hour: 'numeric', minute: '2-digit' }) : '';
}

/** Full date and time, for tooltips. */
export function fullTime(iso: string): string {
  const at = ms(iso);
  return at ? formatInstant(at, { dateStyle: 'medium', timeStyle: 'short' }) : '';
}

/** A day separator label: "Today", "Yesterday" or the date. */
export function dayKey(iso: string): string {
  const d = new Date(ms(iso));
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function dayLabel(iso: string, today: string, yesterday: string, now = Date.now()): string {
  const at = ms(iso);
  if (!at) return '';
  const d = new Date(at);
  if (sameDay(d, new Date(now))) return today;
  if (sameDay(d, new Date(now - DAY))) return yesterday;
  return formatInstant(at, { weekday: 'long', day: 'numeric', month: 'long', year: d.getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' });
}

/** Within five minutes of each other: one group of bubbles. */
export function closeInTime(a: string, b: string): boolean {
  return Math.abs(ms(a) - ms(b)) < 5 * 60 * 1000;
}
