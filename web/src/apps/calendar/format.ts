// Times and dates as people read them, in the display zone.
import { formatter } from '@lib/time';
import { DAY_MS } from './model/time';

const TIME: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };
const DAY: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short' };

export function timeText(ms: number, zone: string, locale: string): string {
  return formatter(locale, { ...TIME, timeZone: zone }).format(ms);
}

/** "9:30", "14:00", or "9 AM" when it's on the hour in a 12-hour locale. */
export function shortTime(ms: number, zone: string, locale: string): string {
  return formatter(locale, { ...TIME, timeZone: zone }).format(ms).replace(/:00(?=\s?[^\d]|$)/, '');
}

/** "Thu 10 Dec, 09:30 – 10:00", "Thu 10 Dec 22:00 – Fri 11 Dec 02:00", or "10 – 12 Dec" for all-day. */
export function spanText(span: { readonly start: number; readonly end: number; readonly allDay: boolean }, zone: string, locale: string): string {
  if (span.allDay) {
    const last = Math.max(span.start, span.end - DAY_MS);
    const format = formatter(locale, { ...DAY, timeZone: zone });
    return last - span.start < DAY_MS / 2 ? format.format(span.start) : format.formatRange(span.start, last);
  }
  return formatter(locale, { ...DAY, ...TIME, timeZone: zone }).formatRange(span.start, Math.max(span.start, span.end));
}

/** "9:30 – 10:00" within a day. */
export function timeRange(start: number, end: number, zone: string, locale: string): string {
  return formatter(locale, { ...TIME, timeZone: zone }).formatRange(start, Math.max(start, end));
}

/** "Kolkata" from "Asia/Kolkata", "UTC" for UTC. */
export function zoneCity(zone: string): string {
  const city = zone.split('/').pop() ?? zone;
  return city.replaceAll('_', ' ');
}

/** "India Standard Time" (the zone's long name in the locale), or the city. */
export function zoneLongName(zone: string, locale: string, at = Date.now()): string {
  try {
    const part = formatter(locale, { timeZone: zone, timeZoneName: 'long' })
      .formatToParts(at)
      .find((item) => item.type === 'timeZoneName');
    return part?.value ?? zoneCity(zone);
  } catch {
    return zoneCity(zone);
  }
}

/** "Thursday 10 December". */
export function longDay(ms: number, zone: string, locale: string): string {
  return formatter(locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: zone }).format(ms);
}
