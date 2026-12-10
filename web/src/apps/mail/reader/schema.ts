// Travel and order details that senders put in their mail as schema.org
// JSON-LD (flights, trains, buses, hotels, cars, events, restaurants,
// parcels, orders), read from the message's HTML before it is cleaned. The
// reader shows them as cards only for senders the mail server verified.
// Pure, so it can be tested without a server.

export type CardKind = 'flight' | 'train' | 'bus' | 'hotel' | 'car' | 'event' | 'restaurant' | 'parcel' | 'order';

export interface CardPlace {
  readonly name: string;
  /** An airport's IATA code, a station's code. */
  readonly code: string | null;
}

/** A time as the sender wrote it: with an offset (an instant) or without (wall time). */
export interface CardTime {
  readonly text: string;
  /** The instant, when the time has an offset or is a whole day. */
  readonly at: number | null;
  readonly allDay: boolean;
}

export interface TravelCard {
  readonly kind: CardKind;
  /** Flight "BA 117", the hotel's name, the event's name, the order number. */
  readonly title: string;
  /** Airline, rail company, hotel brand, carrier, shop. */
  readonly provider: string | null;
  readonly from: CardPlace | null;
  readonly to: CardPlace | null;
  readonly start: CardTime | null;
  readonly end: CardTime | null;
  /** An address or venue. */
  readonly place: string | null;
  /** Booking reference, order or tracking number. */
  readonly reference: string | null;
  /** Seat, party size, the items ordered. */
  readonly detail: string | null;
  /** Manage the booking, track the parcel, see the order (https only). */
  readonly url: string | null;
  readonly status: string | null;
}

type Json = Readonly<Record<string, unknown>>;

const MAX_HTML = 2_000_000;
const MAX_CARDS = 6;

const isObject = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);

function str(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number') return String(value);
  if (isObject(value)) return str(value.name) ?? str(value['@id']);
  if (Array.isArray(value)) return str(value[0]);
  return null;
}

function typeOf(item: Json): string {
  const type = item['@type'];
  const name: unknown = Array.isArray(type) ? (type as unknown[])[0] : type;
  return typeof name === 'string' ? name.replace(/^https?:\/\/schema\.org\//, '') : '';
}

function https(value: unknown): string | null {
  const url = str(isObject(value) ? (value.url ?? value['@id']) : value);
  return url && /^https:\/\//i.test(url) ? url : null;
}

/** Everything in the JSON-LD blocks, @graph and lists flattened. */
export function jsonLdItems(html: string): Json[] {
  if (!/application\/ld\+json/i.test(html)) return [];
  const doc = new DOMParser().parseFromString(html.slice(0, MAX_HTML), 'text/html');
  const out: Json[] = [];
  const add = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(add);
    else if (isObject(value)) {
      if (Array.isArray(value['@graph'])) value['@graph'].forEach(add);
      else out.push(value);
    }
  };
  for (const script of doc.querySelectorAll('script[type="application/ld+json" i]')) {
    try {
      add(JSON.parse(script.textContent ?? ''));
    } catch {
      // A broken block is skipped.
    }
  }
  return out;
}

export function cardTime(value: unknown): CardTime | null {
  const text = str(value);
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return { text, at: Date.parse(`${text}T00:00:00Z`), allDay: true };
  const offset = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text);
  const at = offset ? Date.parse(text) : Number.NaN;
  return { text, at: Number.isFinite(at) ? at : null, allDay: false };
}

function place(value: unknown, codeKey: string): CardPlace | null {
  if (!isObject(value)) return str(value) ? { name: str(value) ?? '', code: null } : null;
  const code = str(value[codeKey]);
  const name = str(value.name) ?? code;
  return name ? { name, code } : null;
}

function address(value: unknown): string | null {
  if (!isObject(value)) return str(value);
  const where = isObject(value.address) ? value.address : value;
  const parts = [str(value.name), str(where.streetAddress), str(where.addressLocality), str(where.addressCountry)].filter(Boolean);
  return parts.length ? [...new Set(parts)].join(', ') : null;
}

function status(value: unknown): string | null {
  const text = str(value);
  return text ? text.replace(/^https?:\/\/schema\.org\//, '') : null;
}

const base = (kind: CardKind, item: Json): TravelCard => ({
  kind,
  title: '',
  provider: null,
  from: null,
  to: null,
  start: null,
  end: null,
  place: null,
  reference: str(item.reservationNumber) ?? str(item.orderNumber) ?? str(item.trackingNumber),
  detail: null,
  url: https(item.modifyReservationUrl) ?? https(item.potentialAction) ?? https(item.url),
  status: status(item.reservationStatus ?? item.orderStatus ?? item.deliveryStatus),
});

function flight(item: Json, trip: Json): TravelCard {
  const airline = isObject(trip.airline) ? trip.airline : {};
  const code = str(airline.iataCode);
  const number = str(trip.flightNumber);
  return {
    ...base('flight', item),
    title: [code, number].filter(Boolean).join(' ') || str(trip.name) || '',
    provider: str(airline.name),
    from: place(trip.departureAirport, 'iataCode'),
    to: place(trip.arrivalAirport, 'iataCode'),
    start: cardTime(trip.departureTime),
    end: cardTime(trip.arrivalTime),
    detail: str((isObject(item.reservedTicket) ? item.reservedTicket : {}).ticketedSeat) ?? str(item.airplaneSeat),
  };
}

function ride(kind: 'train' | 'bus', item: Json, trip: Json): TravelCard {
  const train = kind === 'train';
  return {
    ...base(kind, item),
    title: str(trip[train ? 'trainNumber' : 'busNumber']) ?? str(trip[train ? 'trainName' : 'busName']) ?? '',
    provider: str(trip.provider),
    from: place(trip[train ? 'departureStation' : 'departureBusStop'], 'identifier'),
    to: place(trip[train ? 'arrivalStation' : 'arrivalBusStop'], 'identifier'),
    start: cardTime(trip.departureTime),
    end: cardTime(trip.arrivalTime),
    detail: str((isObject(item.reservedTicket) ? item.reservedTicket : {}).ticketedSeat),
  };
}

function reservation(item: Json, type: string): TravelCard | null {
  const what = isObject(item.reservationFor) ? item.reservationFor : {};
  switch (type) {
    case 'FlightReservation':
      return flight(item, what);
    case 'TrainReservation':
      return ride('train', item, what);
    case 'BusReservation':
      return ride('bus', item, what);
    case 'LodgingReservation':
      return { ...base('hotel', item), title: str(what.name) ?? '', provider: str(what.brand), place: address(what), start: cardTime(item.checkinTime ?? item.checkinDate), end: cardTime(item.checkoutTime ?? item.checkoutDate) };
    case 'RentalCarReservation':
      return {
        ...base('car', item),
        title: [str(what.brand), str(what.model)].filter(Boolean).join(' ') || str(what.name) || '',
        provider: str(what.rentalCompany ?? item.provider),
        from: place(item.pickupLocation, 'identifier'),
        to: place(item.dropoffLocation, 'identifier'),
        start: cardTime(item.pickupTime),
        end: cardTime(item.dropoffTime),
      };
    case 'EventReservation':
      return { ...base('event', item), title: str(what.name) ?? '', place: address(what.location), start: cardTime(what.startDate), end: cardTime(what.endDate), detail: str((isObject(item.reservedTicket) ? item.reservedTicket : {}).ticketedSeat) };
    case 'FoodEstablishmentReservation':
      return { ...base('restaurant', item), title: str(what.name) ?? '', place: address(what), start: cardTime(item.startTime), end: cardTime(item.endTime), detail: str(item.partySize) };
    default:
      return null;
  }
}

function parcel(item: Json): TravelCard {
  const shipped = isObject(item.itemShipped) ? item.itemShipped : {};
  return {
    ...base('parcel', item),
    title: str(shipped.name) ?? str(item.trackingNumber) ?? '',
    provider: str(item.carrier ?? item.provider),
    end: cardTime(item.expectedArrivalUntil ?? item.expectedArrivalFrom),
    reference: str(item.trackingNumber),
    url: https(item.trackingUrl) ?? https(item.url),
    status: status(item.deliveryStatus),
  };
}

/** A value or a list of them, as a list. */
function listOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value as unknown[];
  return value ? [value] : [];
}

/** What was ordered (the first few), or else the total. */
function orderDetail(items: readonly string[], total: string | null, currency: string | null): string | null {
  if (items.length) return `${items.slice(0, 3).join(', ')}${items.length > 3 ? '…' : ''}`;
  return total ? [total, currency].filter(Boolean).join(' ') : null;
}

function order(item: Json): TravelCard {
  const items = listOf(item.acceptedOffer)
    .map((offer) => (isObject(offer) ? str(offer.itemOffered) : null))
    .filter((name): name is string => !!name);
  const total = isObject(item.price) ? null : str(item.price);
  return {
    ...base('order', item),
    title: str(item.orderNumber) ?? '',
    provider: str(item.seller ?? item.merchant),
    start: cardTime(item.orderDate),
    detail: orderDetail(items, total, str(item.priceCurrency)),
    url: https(item.url) ?? https(item.potentialAction),
    status: status(item.orderStatus),
  };
}

/** The cards a message's HTML describes (a few at most, no duplicates). */
export function travelCards(html: string): TravelCard[] {
  const out: TravelCard[] = [];
  const seen = new Set<string>();
  for (const item of jsonLdItems(html)) {
    const type = typeOf(item);
    let card: TravelCard | null = null;
    if (type.endsWith('Reservation')) card = reservation(item, type);
    else if (type === 'ParcelDelivery') card = parcel(item);
    else if (type === 'Order') card = order(item);
    if (!card || (!card.title && !card.reference)) continue;
    const key = `${card.kind}|${card.title}|${card.reference ?? ''}|${card.start?.text ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(card);
    if (out.length >= MAX_CARDS) break;
  }
  return out;
}

/** A stable UID for the card's calendar event, so adding it again updates it. */
export function cardUid(card: TravelCard): string {
  const key = `${card.kind}|${card.reference ?? ''}|${card.title}|${card.start?.text ?? ''}`;
  let hash = 0;
  for (let index = 0; index < key.length; index += 1) hash = (Math.imul(hash, 31) + key.charCodeAt(index)) | 0;
  return `aird-card-${card.kind}-${(hash >>> 0).toString(36)}`;
}

/** Whether the card can become a calendar event (it has a start; parcels and orders don't go in). */
export function hasEvent(card: TravelCard): boolean {
  return card.kind !== 'parcel' && card.kind !== 'order' && !!card.start;
}
