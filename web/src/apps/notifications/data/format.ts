// How items read: which day group they fall in, their time, who did it, and
// the icon and mute wording for their kind.
import type { IconName } from '@contracts/ui';
import { t } from '@shell';
import { formatInstant } from '@lib/time';
import type { NotificationItem } from './api';

export type DayGroup = 'today' | 'yesterday' | 'earlier';

/** Local midnight at the start of the day `ms` falls in (DST-safe: built from the date, not by subtracting hours). */
function startOfDay(ms: number): number {
  const day = new Date(ms);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
}

function startOfYesterday(now: number): number {
  const day = new Date(now);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() - 1).getTime();
}

/** Items sort and group by their last update: a merged item moves up when it changes. */
export function dayOf(ms: number, now: number): DayGroup {
  if (ms >= startOfDay(now)) return 'today';
  return ms >= startOfYesterday(now) ? 'yesterday' : 'earlier';
}

export interface DaySection {
  readonly day: DayGroup;
  readonly items: readonly NotificationItem[];
}

/** Today, Yesterday and Earlier, each newest first; empty groups are left out. */
export function groupByDay(items: readonly NotificationItem[], now: number): DaySection[] {
  const byDay = new Map<DayGroup, NotificationItem[]>([
    ['today', []],
    ['yesterday', []],
    ['earlier', []],
  ]);
  const sorted = [...items].sort((a, b) => b.updatedAt - a.updatedAt);
  for (const item of sorted) byDay.get(dayOf(item.updatedAt, now))?.push(item);
  return [...byDay].filter(([, list]) => list.length > 0).map(([day, list]) => ({ day, items: list }));
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** "Just now", "5 min ago", "3 hours ago" today; the time yesterday; the date before that. */
export function whenText(ms: number, now: number, locale?: string): string {
  const day = dayOf(ms, now);
  if (day === 'today') {
    const ago = Math.max(0, now - ms);
    if (ago < MINUTE) return t('notifications.justNow');
    const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' });
    return ago < HOUR ? relative.format(-Math.floor(ago / MINUTE), 'minute') : relative.format(-Math.floor(ago / HOUR), 'hour');
  }
  if (day === 'yesterday') return formatInstant(ms, { hour: 'numeric', minute: '2-digit' }, undefined, locale);
  const sameYear = new Date(ms).getFullYear() === new Date(now).getFullYear();
  return formatInstant(ms, sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' }, undefined, locale);
}

/** The full date and time, for the tooltip. */
export function fullTime(ms: number, locale?: string): string {
  return formatInstant(ms, { dateStyle: 'full', timeStyle: 'short' }, undefined, locale);
}

/** "Asha", "Asha and Ravi", "Asha, Ravi and Meena", "Asha, Ravi and 4 others" (actorCount counts everyone). */
export function actorNames(item: Pick<NotificationItem, 'actors' | 'actorCount'>): string {
  const names = item.actors.map((actor) => actor.name || actor.username).filter(Boolean);
  const total = Math.max(item.actorCount, names.length);
  const [first = '', second = '', third = ''] = names;
  if (!first) return '';
  if (total === 1) return first;
  if (total === 2 && second) return t('notifications.actors.two', { a: first, b: second });
  if (total === 3 && third) return t('notifications.actors.three', { a: first, b: second, c: third });
  if (!second) return t('notifications.actors.oneMore', { a: first, count: total - 1 });
  return t('notifications.actors.more', { a: first, b: second, count: total - 2 });
}

const KIND_ICONS: Readonly<Record<string, IconName>> = {
  'list.changes': 'list-checks',
  'list.reminder': 'alarm-clock',
  mention: 'at-sign',
  'call.missed': 'phone',
  'meet.invite': 'calendar-clock',
  'meet.started': 'video',
  booking: 'calendar-days',
  share: 'share',
  'poll.votes': 'vote',
  'keys.device': 'shield',
  'keys.reset': 'shield-alert',
  // The Planner's (docs/planner-api.md §8).
  'list.assigned': 'user-plus',
  'list.taken': 'user',
  'list.status': 'circle-check',
  'list.comment': 'message',
  'list.overdue': 'circle-alert',
  'planner.digest': 'sun',
  'poll.closing': 'clock',
  'poll.remind': 'bell',
  'poll.decided': 'flag',
};

/** Kinds with a name of their own (shown on the kind's small icon); the server's title says the rest. */
const KIND_LABELS: ReadonlySet<string> = new Set([
  'list.assigned',
  'list.taken',
  'list.status',
  'list.comment',
  'list.overdue',
  'planner.digest',
  'poll.closing',
  'poll.remind',
  'poll.decided',
]);

/** "Task assigned", "Your day", "Poll decided"…, or '' for kinds without one. */
export function kindLabel(kind: string): string {
  return KIND_LABELS.has(kind) ? t(`notifications.kind.${kind}`) : '';
}

/** End-to-end encryption alerts (group `security`, docs/build-notes/e2ee-built-A.md §1.8): a new device, a reset. */
export function isSecurityKind(kind: string): boolean {
  return kind.startsWith('keys.');
}

/** The kind's icon; kinds this app doesn't know yet get the bell. */
export function kindIcon(kind: string): IconName {
  return Object.hasOwn(KIND_ICONS, kind) ? (KIND_ICONS[kind] ?? 'bell') : 'bell';
}

export type MuteTarget = 'list' | 'meeting' | 'poll' | 'chat' | 'other';

/** What "Turn off for this …" names, by the item's kind. */
export function muteTarget(kind: string): MuteTarget {
  if (kind.startsWith('list.')) return 'list';
  if (kind.startsWith('meet.')) return 'meeting';
  if (kind.startsWith('poll.')) return 'poll';
  if (kind === 'mention') return 'chat';
  return 'other';
}
