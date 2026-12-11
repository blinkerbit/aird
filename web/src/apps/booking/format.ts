// Words and numbers the booking screens show: durations, places, times, links.
import type { BookingHostState, BookingInterval, BookingLocationKind } from '@contracts/wire.generated';
import { toast } from '@kit/toast';
import { formatDate, formatDuration, formatInstant, formatLocale, formatTime, type PlainTime } from '@lib/time';
import { t } from '@shell';

export const LOCATION_LABEL: Readonly<Record<BookingLocationKind, `booking.${string}`>> = {
  meet: 'booking.location.meet',
  phone: 'booking.location.phone',
  in_person: 'booking.location.inPerson',
  custom: 'booking.location.custom',
};

export const LOCATION_ICON = { meet: 'video', phone: 'phone', in_person: 'map-pin', custom: 'link' } as const;

export const STATE_LABEL: Readonly<Record<BookingHostState, `booking.${string}`>> = {
  holding: 'booking.state.holding',
  unconfirmed: 'booking.state.unconfirmed',
  requested: 'booking.state.requested',
  confirmed: 'booking.state.confirmed',
  cancelled: 'booking.state.cancelled',
  declined: 'booking.state.declined',
  expired: 'booking.state.expired',
  failed: 'booking.state.failed',
};

export const STATE_TONE: Readonly<Record<BookingHostState, string>> = {
  holding: 'kit-tone-amber',
  unconfirmed: 'kit-tone-amber',
  requested: 'kit-tone-indigo',
  confirmed: 'kit-tone-green',
  cancelled: 'kit-tone-neutral',
  declined: 'kit-tone-neutral',
  expired: 'kit-tone-neutral',
  failed: 'kit-tone-red',
};

/** "30 min", "1 h 30 min", "2 days". */
export function spanLabel(minutes: number, locale = formatLocale()): string {
  if (minutes >= 1440 && minutes % 1440 === 0) {
    return new Intl.NumberFormat(locale, { style: 'unit', unit: 'day', unitDisplay: 'long' }).format(minutes / 1440);
  }
  return formatDuration(minutes, locale);
}

/** "HH:MM" from the server as a time; "24:00" (the end of the day) reads as midnight. */
export function wireTime(text: string): PlainTime {
  const [hour = 0, minute = 0] = text.split(':').map(Number);
  return { hour: hour === 24 ? 0 : hour, minute };
}

/** A time for the server; as an end, midnight means the end of the day. */
export function toWireTime(time: PlainTime, asEnd = false): string {
  if (asEnd && time.hour === 0 && time.minute === 0) return '24:00';
  return `${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')}`;
}

/** Minutes since midnight; an end of "24:00" (or 00:00) is 1440. */
export function wireMinutes(text: string, asEnd = false): number {
  const [hour = 0, minute = 0] = text.split(':').map(Number);
  const total = hour * 60 + minute;
  return asEnd && total === 0 ? 1440 : total;
}

/** "9:00 AM – 5:00 PM". */
export function intervalLabel(interval: BookingInterval, locale = formatLocale()): string {
  return `${formatTime(wireTime(interval.start), locale)} – ${formatTime(wireTime(interval.end), locale)}`;
}

/** "Tue, 15 Dec · 9:30 – 10:00 AM" in the given zone. */
export function whenLabel(startIso: string, endIso: string, timeZone?: string, locale = formatLocale()): string {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  const day = formatInstant(start, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }, timeZone, locale);
  const from = formatInstant(start, { hour: 'numeric', minute: '2-digit' }, timeZone, locale);
  const to = formatInstant(end, { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }, timeZone, locale);
  return `${day} · ${from} – ${to}`;
}

export function dateLabel(iso: string, locale = formatLocale()): string {
  const [year = 1970, month = 1, day = 1] = iso.split('-').map(Number);
  return formatDate({ year, month, day }, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }, locale);
}

/** A server path (/book/ana/intro) as a full link. */
export function absoluteUrl(path: string): string {
  return new URL(path, globalThis.location.origin).href;
}

/** Copy a link, saying whether it worked. */
export async function copyLink(path: string): Promise<void> {
  const url = absoluteUrl(path);
  try {
    await navigator.clipboard.writeText(url);
    toast({ message: t('booking.copied'), tone: 'success' });
  } catch (error) {
    toast({ message: t('booking.copyFailed', { url }), tone: 'error', timeoutMs: 12_000 });
    throw error;
  }
}

export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
