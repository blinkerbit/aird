// Durations and wall-clock date-times as JSCalendar writes them, and their
// conversion to instants. Days and weeks in a duration are nominal (they keep
// the wall-clock time across a clock change); hours, minutes and seconds are
// exact (RFC 8984 §1.4.6).
import { addDays, fromISODate, toInstant, toISODate, zonedParts } from '@lib/time';
import type { PlainDate, PlainTime } from '@lib/time';
import type { LocalDateTime } from './types';

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export interface Duration {
  /** Whole days (weeks count as 7), nominal. */
  readonly days: number;
  /** Hours, minutes and seconds, exact, in milliseconds. */
  readonly ms: number;
  readonly negative: boolean;
}

const DURATION_RE = /^([+-])?P([^T]*)(?:T(.+))?$/;
const DURATION_DAYS_RE = /^(?:(\d+)W)?(?:(\d+)D)?$/;
const DURATION_TIME_RE = /^(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/;

export const ZERO_DURATION: Duration = { days: 0, ms: 0, negative: false };

export function parseDuration(text: string | null | undefined): Duration {
  const match = DURATION_RE.exec((text ?? '').trim());
  const dayPart = DURATION_DAYS_RE.exec(match?.[2] ?? '');
  const timePart = DURATION_TIME_RE.exec(match?.[3] ?? '');
  if (!match || !dayPart || !timePart) return ZERO_DURATION;
  const [, sign] = match;
  const [, weeks, days] = dayPart;
  const [, hours, minutes, seconds] = timePart;
  return {
    negative: sign === '-',
    days: Number(weeks ?? 0) * 7 + Number(days ?? 0),
    ms: Number(hours ?? 0) * HOUR_MS + Number(minutes ?? 0) * MINUTE_MS + Math.round(Number(seconds ?? 0) * 1000),
  };
}

/** 'PT45M', 'P1D', 'P1DT2H', '-PT15M'. */
export function formatDuration(duration: Duration): string {
  const { days } = duration;
  let rest = Math.round(duration.ms / 1000);
  const hours = Math.floor(rest / 3600);
  rest -= hours * 3600;
  const minutes = Math.floor(rest / 60);
  const seconds = rest - minutes * 60;
  let out = `${duration.negative ? '-' : ''}P`;
  if (days) out += days % 7 === 0 && !hours && !minutes && !seconds ? `${days / 7}W` : `${days}D`;
  if (hours || minutes || seconds) {
    out += 'T';
    if (hours) out += `${hours}H`;
    if (minutes) out += `${minutes}M`;
    if (seconds) out += `${seconds}S`;
  }
  return out === 'P' || out === '-P' ? 'PT0S' : out;
}

/** A duration of whole minutes, as days when it is a multiple of a day and `nominalDays` is set. */
export function durationOfMinutes(minutes: number, nominalDays = false): string {
  const negative = minutes < 0;
  const abs = Math.abs(minutes);
  if (nominalDays && abs % 1440 === 0) return formatDuration({ days: abs / 1440, ms: 0, negative });
  return formatDuration({ days: 0, ms: abs * MINUTE_MS, negative });
}

/** Signed length in minutes, counting a day as 24 hours (for display and sorting). */
export function durationMinutes(text: string | null | undefined): number {
  const duration = parseDuration(text);
  const minutes = duration.days * 1440 + duration.ms / MINUTE_MS;
  return duration.negative ? -minutes : minutes;
}

export interface LocalParts {
  readonly date: PlainDate;
  readonly time: PlainTime;
  readonly second: number;
}

// The time is optional: some servers send an all-day start as a bare date.
const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?/;

export function parseLocal(text: string | null | undefined): LocalParts | null {
  const match = LOCAL_RE.exec(text ?? '');
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match;
  const date = fromISODate(`${y}-${mo}-${d}`);
  if (!date) return null;
  return { date, time: { hour: Number(h ?? 0), minute: Number(mi ?? 0) }, second: Number(s ?? 0) };
}

const pad = (value: number) => String(value).padStart(2, '0');

export function formatLocal(date: PlainDate, time: PlainTime = { hour: 0, minute: 0 }, second = 0): LocalDateTime {
  return `${toISODate(date)}T${pad(time.hour)}:${pad(time.minute)}:${pad(second)}`;
}

/** The wall-clock time of an instant in a zone, as a LocalDateTime. */
export function localAt(ms: number, timeZone: string): LocalDateTime {
  const parts = zonedParts(ms, timeZone);
  return formatLocal(parts.date, parts.time, parts.second);
}

/** The instant a LocalDateTime names in a zone (floating times use `fallbackZone`). */
export function instantOf(local: LocalDateTime | LocalParts, timeZone: string | null | undefined, fallbackZone: string): number {
  const parts = typeof local === 'string' ? parseLocal(local) : local;
  if (!parts) return Number.NaN;
  return toInstant(parts.date, parts.time, validZone(timeZone) ?? fallbackZone) + parts.second * 1000;
}

/** UTCDateTime 'YYYY-MM-DDTHH:MM:SSZ' for an instant. */
export function utcString(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

export function compareLocal(a: LocalDateTime, b: LocalDateTime): number {
  const x = a.slice(0, 19);
  const y = b.slice(0, 19);
  if (x === y) return 0;
  return x < y ? -1 : 1;
}

/** Add whole days to a LocalDateTime's date, keeping its time. */
export function addLocalDays(local: LocalDateTime, days: number): LocalDateTime {
  const parts = parseLocal(local);
  if (!parts) return local;
  return formatLocal(addDays(parts.date, days), parts.time, parts.second);
}

/** Add minutes to a LocalDateTime in wall-clock terms (no zone). */
export function addLocalMinutes(local: LocalDateTime, minutes: number): LocalDateTime {
  const parts = parseLocal(local);
  if (!parts) return local;
  const wall = Date.UTC(parts.date.year, parts.date.month - 1, parts.date.day, parts.time.hour, parts.time.minute, parts.second) + minutes * MINUTE_MS;
  const moved = new Date(wall);
  return formatLocal(
    { year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: moved.getUTCDate() },
    { hour: moved.getUTCHours(), minute: moved.getUTCMinutes() },
    moved.getUTCSeconds(),
  );
}

/** Minutes between two LocalDateTimes in wall-clock terms. */
export function localMinutesBetween(from: LocalDateTime, to: LocalDateTime): number {
  const a = parseLocal(from);
  const b = parseLocal(to);
  if (!a || !b) return 0;
  const wall = (p: LocalParts) => Date.UTC(p.date.year, p.date.month - 1, p.date.day, p.time.hour, p.time.minute, p.second);
  return Math.round((wall(b) - wall(a)) / MINUTE_MS);
}

/**
 * The end instant of something starting at `start` (wall clock in `zone`) and
 * lasting `duration`: nominal days move the wall clock, exact time is added.
 */
export function endInstant(start: LocalParts, duration: Duration, zone: string): number {
  const sign = duration.negative ? -1 : 1;
  const date = addDays(start.date, sign * duration.days);
  return toInstant(date, start.time, zone) + start.second * 1000 + sign * duration.ms;
}

const zoneCache = new Map<string, boolean>();

/** The zone when the browser knows it, else null (unknown names are treated as floating). */
export function validZone(zone: string | null | undefined): string | null {
  if (!zone) return null;
  let known = zoneCache.get(zone);
  if (known === undefined) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: zone });
      known = true;
    } catch {
      known = false;
    }
    zoneCache.set(zone, known);
  }
  return known ? zone : null;
}

/** Every zone the browser knows, plus UTC. */
export function allZones(): readonly string[] {
  const list = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone').map(currentZoneName) : [];
  const unique = [...new Set(list)];
  return unique.includes('UTC') ? unique : ['UTC', ...unique];
}

/**
 * Zones browsers still list by an old name, and their names now: Chrome lists
 * Asia/Calcutta, so "Kolkata" would find nothing. (Booking keeps the same list;
 * it belongs in @lib/time.)
 */
const RENAMED: Readonly<Record<string, string>> = {
  'Africa/Asmera': 'Africa/Asmara',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Coral_Harbour': 'America/Atikokan',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
};
const FORMER: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(RENAMED).map(([old, now]) => [now, old]));

/** A zone by its current name ('Asia/Calcutta' → 'Asia/Kolkata'), when this browser knows that name. */
export function currentZoneName(zone: string): string {
  const now = RENAMED[zone];
  return now && validZone(now) ? now : zone;
}

/** The old name of a renamed zone ('Asia/Kolkata' → 'Asia/Calcutta'), so searches find either. */
export function formerZoneName(zone: string): string | null {
  return FORMER[zone] ?? null;
}

/** 'GMT+05:30' style offset label of a zone at an instant. */
export function offsetLabel(zone: string, at = Date.now()): string {
  const parts = zonedParts(at, zone);
  const wall = Date.UTC(parts.date.year, parts.date.month - 1, parts.date.day, parts.time.hour, parts.time.minute, parts.second);
  const minutes = Math.round((wall - Math.floor(at / 1000) * 1000) / MINUTE_MS);
  if (minutes === 0) return 'GMT';
  const sign = minutes > 0 ? '+' : '-';
  const abs = Math.abs(minutes);
  return `GMT${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** Minutes east of UTC of a zone at an instant. */
export function zoneOffset(zone: string, at = Date.now()): number {
  const parts = zonedParts(at, zone);
  const wall = Date.UTC(parts.date.year, parts.date.month - 1, parts.date.day, parts.time.hour, parts.time.minute, parts.second);
  return Math.round((wall - Math.floor(at / 1000) * 1000) / MINUTE_MS);
}

/** The start of a date in a zone, as an instant. */
export function dayStart(date: PlainDate, zone: string): number {
  return toInstant(date, { hour: 0, minute: 0 }, zone);
}

/** ISO week number (weeks start on Monday; week 1 holds the year's first Thursday). */
export function isoWeek(date: PlainDate): number {
  const ms = Date.UTC(date.year, date.month - 1, date.day);
  const day = (new Date(ms).getUTCDay() + 6) % 7; // Monday 0
  const thursday = ms + (3 - day) * DAY_MS;
  const yearStart = Date.UTC(new Date(thursday).getUTCFullYear(), 0, 1);
  return 1 + Math.floor((thursday - yearStart) / (7 * DAY_MS));
}
