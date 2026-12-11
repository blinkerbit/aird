// The owner's booking API (/api/book/my/*, aird/next/booking/README.md), typed.
// Booking data is online-only: changes go straight to the server, and screens
// show them at once and offer Undo where the API can reverse them.
import type {
  BookingCancel,
  BookingDeleted,
  BookingHostView,
  BookingInterval,
  BookingList,
  BookingLocation,
  BookingPage,
  BookingPageList,
  BookingQuestion,
  BookingType,
} from '@contracts/wire.generated';
import { getEngine, isEngineError } from '@engine';

export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Day = (typeof DAYS)[number];
export type Weekly = Readonly<Record<Day, readonly BookingInterval[]>>;
export interface DateException {
  readonly date: string;
  /** Empty: not available that day. */
  readonly intervals: readonly BookingInterval[];
}

/** A page as it is created or changed (all optional on change). */
export interface PageInput {
  title?: string;
  slug?: string;
  description?: string;
  timeZone?: string;
  weekly?: Weekly;
  exceptions?: readonly DateException[];
  requireEmailConfirmation?: boolean;
  active?: boolean;
  calendarId?: string | null;
  /** The version the change was made on: a newer one on the server refuses it. */
  version?: number;
}

export interface QuestionInput {
  id?: string;
  label: string;
  kind: BookingQuestion['kind'];
  required: boolean;
  options?: readonly string[];
}

/** A meeting type as it is created or changed (all optional on change). */
export interface TypeInput {
  title?: string;
  slug?: string;
  description?: string;
  durationMinutes?: number;
  bufferBeforeMinutes?: number;
  bufferAfterMinutes?: number;
  minNoticeMinutes?: number;
  horizonDays?: number;
  slotStepMinutes?: number;
  dailyCap?: number;
  location?: BookingLocation;
  questions?: readonly QuestionInput[];
  secret?: boolean;
  /** Approve first: each booking waits for the owner to approve or decline it. */
  requireApproval?: boolean;
  active?: boolean;
  position?: number;
  version?: number;
}

export type BookingFilter = 'upcoming' | 'past' | 'cancelled';

const DAY_MS = 86_400_000;
const enc = encodeURIComponent;

function http() {
  return getEngine().http;
}

/** Server times are whole seconds in UTC: 2026-12-15T09:30:00Z. */
export function wireInstant(ms: number): string {
  return `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19)}Z`;
}

export const listPages = () => http().get<BookingPageList>('/api/book/my/pages');
export const getPage = (id: string) => http().get<BookingPage>(`/api/book/my/pages/${enc(id)}`);
export const createPage = (input: PageInput) => http().post<BookingPage>('/api/book/my/pages', input);
/** Also saves hours and exceptions: unlike PUT …/availability, the reply carries the new version. */
export const updatePage = (id: string, input: PageInput) => http().patch<BookingPage>(`/api/book/my/pages/${enc(id)}`, input);
export const deletePage = (id: string) => http().del<BookingDeleted>(`/api/book/my/pages/${enc(id)}`);

export const createType = (pageId: string, input: TypeInput) => http().post<BookingType>(`/api/book/my/pages/${enc(pageId)}/types`, input);
export const updateType = (id: string, input: TypeInput) => http().patch<BookingType>(`/api/book/my/types/${enc(id)}`, input);
export const deleteType = (id: string) => http().del<BookingDeleted>(`/api/book/my/types/${enc(id)}`);

/** The window and state each list asks for. */
export function bookingQuery(filter: BookingFilter, now = Date.now()): Record<string, string> {
  switch (filter) {
    case 'past':
      return { from: wireInstant(now - 180 * DAY_MS), to: wireInstant(now) };
    case 'cancelled':
      return { from: wireInstant(now - 180 * DAY_MS), to: wireInstant(now + 366 * DAY_MS), state: 'cancelled,declined' };
    default:
      return { from: wireInstant(now - DAY_MS), to: wireInstant(now + 366 * DAY_MS) };
  }
}

export const listBookings = (filter: BookingFilter, now = Date.now()) =>
  http().get<BookingList>('/api/book/my/bookings', { query: bookingQuery(filter, now) });
export const getBooking = (id: string) => http().get<BookingHostView>(`/api/book/my/bookings/${enc(id)}`);
export const cancelBooking = (id: string, body: BookingCancel) => http().post<BookingHostView>(`/api/book/my/bookings/${enc(id)}/cancel`, body);
/** Approve first: book a requested booking (event, room, the guest's invite). */
export const approveBooking = (id: string) => http().post<BookingHostView>(`/api/book/my/bookings/${enc(id)}/approve`, {});
/** Approve first: turn a request down; the reason goes in the email to the guest. */
export const declineBooking = (id: string, body: BookingCancel) => http().post<BookingHostView>(`/api/book/my/bookings/${enc(id)}/decline`, body);

/** What the server said was wrong: the ApiError detail ("slug_taken", "title: required"), or ''. */
export function problemOf(error: unknown): string {
  return isEngineError(error) ? error.message : '';
}

/** A validation error's field and problem ("slug: reserved" → slug, reserved), or null. */
export function fieldOf(error: unknown): { field: string; problem: string } | null {
  if (!isEngineError(error, 'bad_request')) return null;
  const at = error.message.indexOf(': ');
  return at > 0 ? { field: error.message.slice(0, at), problem: error.message.slice(at + 2) } : null;
}
