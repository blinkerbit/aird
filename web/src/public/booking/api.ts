// Every request the guest booking pages make, in one place
// (aird/next/booking/README.md). Writes carry X-XSRFToken from the _xsrf cookie
// the /book page sets; the server also checks they come from this site.
import type {
  BookingCancel,
  BookingGuestView,
  BookingPublicPage,
  BookingPublicType,
  BookingRequest,
  BookingReschedule,
  BookingSlots,
} from '@contracts/wire.generated';
import { type Http, startEngine } from '@engine';

let client: Http | null = null;

/**
 * The page's HTTP client, made on first use.
 * Switch to createHttp once @engine exports it, so the guest page stops
 * loading the engine core (one line):
 *   client ??= createHttp({ xsrf: readXsrfCookie });
 */
function http(): Http {
  client ??= startEngine({ user: 'guest', memoryOnly: true }).http;
  return client;
}

/** Tests hand in their own client. */
export function setHttp(next: Http | null): void {
  client = next;
}

const enc = encodeURIComponent;
const typePath = (page: string, type: string) => `/api/book/pages/${enc(page)}/types/${enc(type)}`;

export interface SlotRange {
  /** YYYY-MM-DD, in `tz`. */
  readonly from: string;
  readonly to: string;
  readonly tz: string;
}

export const getPage = (page: string) => http().get<BookingPublicPage>(`/api/book/pages/${enc(page)}`);
export const getType = (page: string, type: string) => http().get<BookingPublicType>(typePath(page, type));
export const getSlots = (page: string, type: string, range: SlotRange) => http().get<BookingSlots>(`${typePath(page, type)}/slots`, { query: { ...range } });
/** 201: booked (with manageUrl and icsUrl); 202: held until the guest confirms by email (state 'unconfirmed'). */
export const book = (page: string, type: string, request: BookingRequest) => http().post<BookingGuestView>(`${typePath(page, type)}/bookings`, request);

export const getConfirm = (token: string) => http().get<BookingGuestView>(`/api/book/confirm/${enc(token)}`);
export const confirm = (token: string) => http().post<BookingGuestView>(`/api/book/confirm/${enc(token)}`, {});

export const getManaged = (token: string) => http().get<BookingGuestView>(`/api/book/manage/${enc(token)}`);
export const getManageSlots = (token: string, range: SlotRange) => http().get<BookingSlots>(`/api/book/manage/${enc(token)}/slots`, { query: { ...range } });
export const reschedule = (token: string, body: BookingReschedule) => http().post<BookingGuestView>(`/api/book/manage/${enc(token)}/reschedule`, body);
export const cancel = (token: string, body: BookingCancel) => http().post<BookingGuestView>(`/api/book/manage/${enc(token)}/cancel`, body);
