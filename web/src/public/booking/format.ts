// Dates, times and places as the guest reads them, in their time zone.
import type { BookingLocationKind } from '@contracts/wire.generated';
import { formatInstant } from '@lib/time';

export const LOCATION_KEY: Readonly<Record<BookingLocationKind, `public-booking.${string}`>> = {
  meet: 'public-booking.location.meet',
  phone: 'public-booking.location.phone',
  in_person: 'public-booking.location.inPerson',
  custom: 'public-booking.location.custom',
};

export const LOCATION_ICON: Readonly<Record<BookingLocationKind, string>> = { meet: 'video', phone: 'phone', in_person: 'map-pin', custom: 'link' };

/** "Tuesday, 15 December 2026". */
export function dayText(ms: number, zone: string): string {
  return formatInstant(ms, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }, zone);
}

/** "9:30 AM". */
export function timeText(ms: number, zone: string): string {
  return formatInstant(ms, { hour: 'numeric', minute: '2-digit' }, zone);
}

/** "Tuesday, 15 December 2026 · 9:30 AM – 10:00 AM". */
export function whenText(start: string, end: string, zone: string): string {
  const from = Date.parse(start);
  return `${dayText(from, zone)} · ${timeText(from, zone)} – ${timeText(Date.parse(end), zone)}`;
}
