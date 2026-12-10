// Where each part of the Booking screen lives, so Back and links work:
// /booking (pages), /booking?page=<id>, /booking?view=bookings&filter=past,
// /booking?booking=<id> (host notifications link there).
import type { BookingFilter } from './api';

export const FILTERS: readonly BookingFilter[] = ['upcoming', 'past', 'cancelled'];

export interface BookingPlace {
  readonly page?: string | null;
  readonly booking?: string | null;
  readonly view?: 'pages' | 'bookings';
  readonly filter?: BookingFilter;
}

export function bookingUrl(to: BookingPlace): string {
  const query = new URLSearchParams();
  const bookings = !!to.booking || to.view === 'bookings';
  if (to.page) query.set('page', to.page);
  else if (to.booking) query.set('booking', to.booking);
  else if (bookings) query.set('view', 'bookings');
  if (!to.page && bookings && to.filter && to.filter !== 'upcoming') query.set('filter', to.filter);
  const text = query.toString();
  return text ? `/booking?${text}` : '/booking';
}

export function filterOf(value: string | undefined): BookingFilter {
  return FILTERS.includes(value as BookingFilter) ? (value as BookingFilter) : 'upcoming';
}
