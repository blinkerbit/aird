// Small pure helpers: where a meeting's link points, whether it is live, how
// long it has left, and its short name (//name in chat).
import { formatInstant } from '@lib/time';
import { t } from '@shell';
import type { Meeting } from './api';

const HOUR_MS = 3_600_000;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'] as const;

/**
 * The address people share. The hosting's own domains (*.aiccloud.online)
 * hand out the public one instead, as the old Meet page did.
 */
export function siteOrigin(place: Pick<Location, 'hostname' | 'origin'> = globalThis.location): string {
  return place.hostname.toLowerCase().endsWith('.aiccloud.online') ? 'https://myaird.com' : place.origin;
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

export type MeetingStatus = 'live' | 'ended' | 'expired';

/** Ended by the organiser, past its 48 hours, or live. Time moves on after the server answered. */
export function meetingStatus(meeting: Pick<Meeting, 'live' | 'endedAt' | 'expiresAt'>, now: number = Date.now()): MeetingStatus {
  if (meeting.endedAt) return 'ended';
  const end = parseInstant(meeting.expiresAt);
  if (!meeting.live || (end !== null && end <= now)) return 'expired';
  return 'live';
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

/** One line on when the link works: "Until Thu 11 Dec, 14:30 · about 5 h left", "Ended …", "Expired …". */
export function whenLine(meeting: Pick<Meeting, 'live' | 'endedAt' | 'expiresAt'>, now: number = Date.now()): string {
  const status = meetingStatus(meeting, now);
  if (status === 'ended') {
    const at = parseInstant(meeting.endedAt);
    return at === null ? t('meet.status.ended') : t('meet.endedAt', { when: formatWhen(at) });
  }
  const end = parseInstant(meeting.expiresAt);
  if (status === 'expired') return end === null ? t('meet.status.expired') : t('meet.expiredAt', { when: formatWhen(end) });
  if (end === null) return t('meet.status.live');
  return t('meet.until', { when: formatWhen(end), left: timeLeft(meeting.expiresAt, now) });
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
