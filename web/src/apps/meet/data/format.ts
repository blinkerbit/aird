// Small pure helpers: where a meeting's link points, where it is (in a call,
// upcoming, ready, past), how long it has left, and its short name (//name in chat).
import { formatInstant } from '@lib/time';
import { t } from '@shell';
import type { Meeting, MeetingStatus } from './api';

const HOUR_MS = 3_600_000;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'] as const;

/**
 * The address people share. The hosting's own domains (*.provider.test)
 * hand out the public one instead, as the old Meet page did.
 */
export function siteOrigin(place: Pick<Location, 'hostname' | 'origin'> = globalThis.location): string {
  return place.hostname.toLowerCase().endsWith('.provider.test') ? 'https://example.net' : place.origin;
}

/** The meeting's join link, absolute. */
export function meetingLink(meeting: Pick<Meeting, 'joinPath' | 'slug'>, origin: string = siteOrigin()): string {
  const path = meeting.joinPath || '/meet/' + encodeURIComponent(meeting.slug);
  return origin + path;
}

/** The hub with this meeting open. */
export function meetingHref(id: string): string {
  return `/meet?id=${encodeURIComponent(id)}`;
}

/** Milliseconds since the epoch, or null. Python writes microseconds; keep three digits. */
export function parseInstant(iso: string): number | null {
  if (!iso) return null;
  const at = Date.parse(iso.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isNaN(at) ? null : at;
}

export type { MeetingStatus } from './api';

type StatusFields = Pick<Meeting, 'state' | 'live' | 'endedAt' | 'expiresAt' | 'noExpiry' | 'inCall' | 'kind' | 'startsAt'>;

/** Worked out as the server would, for servers that don't send `state`. */
function guessedStatus(meeting: StatusFields, now: number): MeetingStatus {
  if (meeting.endedAt || !meeting.live) return 'past';
  if (meeting.inCall) return 'in_call';
  const start = parseInstant(meeting.startsAt);
  return meeting.kind !== 'now' && start !== null && start > now ? 'upcoming' : 'ready';
}

/**
 * The server's state, kept true as time moves on after it answered: a link
 * past its end no longer works, and an upcoming meeting whose start has come
 * is ready. A running call stays so until the server says otherwise.
 */
export function meetingStatus(meeting: StatusFields, now: number = Date.now()): MeetingStatus {
  const status = meeting.state ?? guessedStatus(meeting, now);
  if (status === 'past' || status === 'in_call') return status;
  const end = parseInstant(meeting.expiresAt);
  if (!meeting.noExpiry && end !== null && end <= now) return 'past';
  const start = parseInstant(meeting.startsAt);
  if (status === 'upcoming' && start !== null && start <= now) return 'ready';
  return status;
}

/** "about 5 h left", "less than an hour left"; empty when the end isn't known or has passed. */
export function timeLeft(expiresAt: string, now: number = Date.now()): string {
  const end = parseInstant(expiresAt);
  if (end === null || end <= now) return '';
  const hours = Math.round((end - now) / HOUR_MS);
  return hours < 1 ? t('meet.leftSoon') : t('meet.leftHours', { count: hours });
}

/** A moment as "Thu 11 Dec, 14:30" in the person's locale. */
export function formatWhen(ms: number): string {
  return formatInstant(ms, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

/** A clock time as "14:30" in the person's locale. */
function formatClock(ms: number): string {
  return formatInstant(ms, { hour: 'numeric', minute: '2-digit' });
}

type LineFields = StatusFields & Pick<Meeting, 'peopleInCall'>;

function pastLine(meeting: LineFields): string {
  const ended = parseInstant(meeting.endedAt);
  if (ended !== null) return t('meet.endedAt', { when: formatWhen(ended) });
  const end = parseInstant(meeting.expiresAt);
  return end === null ? t('meet.status.past') : t('meet.expiredAt', { when: formatWhen(end) });
}

function readyLine(meeting: LineFields, now: number): string {
  if (meeting.noExpiry) return t('meet.whileEvent');
  const end = parseInstant(meeting.expiresAt);
  if (end === null) return t('meet.status.ready');
  return t('meet.until', { when: formatWhen(end), left: timeLeft(meeting.expiresAt, now) });
}

function upcomingLine(meeting: LineFields): string {
  const start = parseInstant(meeting.startsAt);
  const starts = start === null ? t('meet.status.upcoming') : t('meet.startsAt', { when: formatWhen(start) });
  return meeting.noExpiry ? `${starts} · ${t('meet.whileEvent')}` : starts;
}

/**
 * One line on where the meeting is: "In a call now · 3 people", "Starts Mon
 * 22 Dec, 09:30", "Link works until Thu 11 Dec, 14:30 · about 5 h left",
 * "Expired …".
 */
export function whenLine(meeting: LineFields, now: number = Date.now()): string {
  switch (meetingStatus(meeting, now)) {
    case 'in_call':
      return t('meet.inCallNow', { count: meeting.peopleInCall });
    case 'upcoming':
      return upcomingLine(meeting);
    case 'past':
      return pastLine(meeting);
    default:
      return readyLine(meeting, now);
  }
}

/** A scheduled or booked meeting's time: "Mon 22 Dec, 09:30 – 10:00"; empty when not known. */
export function scheduleLine(meeting: Pick<Meeting, 'startsAt' | 'endsAt'>): string {
  const start = parseInstant(meeting.startsAt);
  if (start === null) return '';
  const end = parseInstant(meeting.endsAt);
  if (end === null || end <= start) return formatWhen(start);
  const sameDay = new Date(start).toDateString() === new Date(end).toDateString();
  return `${formatWhen(start)} – ${sameDay ? formatClock(end) : formatWhen(end)}`;
}

function trimDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '-') start += 1;
  while (end > start && value[end - 1] === '-') end -= 1;
  return value.slice(start, end);
}

function dashed(value: string): string {
  return trimDashes(value.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
}

/** A short name as the server keeps it: a-z, 0-9 and dashes, at most 40 characters. */
export function cleanSlug(raw: string): string {
  return dashed(raw).slice(0, 40);
}

/** The short name a title suggests, like team-sync-dec10 (the server adds a random ending). */
export function suggestSlug(title: string, now: Date = new Date()): string {
  const base = dashed(title).slice(0, 28) || 'item';
  return `${base}-${MONTHS[now.getMonth()] ?? ''}${now.getDate()}`;
}
