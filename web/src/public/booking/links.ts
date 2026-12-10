// "Add to calendar" links for a booking: Google and Outlook open their own
// add-event pages; Apple and everything else take the .ics file.
import type { BookingGuestView } from '@contracts/wire.generated';

export interface CalendarEvent {
  readonly title: string;
  /** UTC instants. */
  readonly start: string;
  readonly end: string;
  readonly details: string;
  readonly location: string;
}

/** 2026-12-15T09:30:00Z → 20261215T093000Z (Google's form). */
export function compactUtc(instant: string): string {
  return new Date(Date.parse(instant)).toISOString().replace(/\.\d{3}Z$/, 'Z').replaceAll('-', '').replaceAll(':', '');
}

/** Whole-second ISO in UTC: 2026-12-15T09:30:00Z (Outlook's form). */
export function isoUtc(instant: string): string {
  return new Date(Date.parse(instant)).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function googleLink(event: CalendarEvent): string {
  const query = new URLSearchParams({
    action: 'TEMPLATE',
    text: event.title,
    dates: `${compactUtc(event.start)}/${compactUtc(event.end)}`,
    details: event.details,
    location: event.location,
  });
  return `https://calendar.google.com/calendar/render?${query.toString()}`;
}

export function outlookLink(event: CalendarEvent): string {
  const query = new URLSearchParams({
    path: '/calendar/action/compose',
    rru: 'addevent',
    subject: event.title,
    startdt: isoUtc(event.start),
    enddt: isoUtc(event.end),
    body: event.details,
    location: event.location,
  });
  return `https://outlook.live.com/calendar/0/deeplink/compose?${query.toString()}`;
}

/** Where the meeting is, as a calendar's location line: the call's link, the number or the address. */
export function placeOf(view: Pick<BookingGuestView, 'location'>): string {
  return view.location.url ?? view.location.detail ?? '';
}

/** The event for a booking; `details` is the already translated description. */
export function eventOf(view: Pick<BookingGuestView, 'title' | 'start' | 'end' | 'location'>, details: string, title = view.title): CalendarEvent {
  return { title, start: view.start, end: view.end, details, location: placeOf(view) };
}
