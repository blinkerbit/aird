// @vitest-environment jsdom
// Travel and order cards: schema.org JSON-LD read from a message's HTML.
import { describe, expect, it } from 'vitest';
import { cardTime, cardUid, hasEvent, jsonLdItems, travelCards } from './schema';

const script = (block: unknown) => `<script type="application/ld+json">${typeof block === 'string' ? block : JSON.stringify(block)}</script>`;
const page = (...blocks: unknown[]) => `<html><head>${blocks.map(script).join('')}</head><body><p>Your booking</p></body></html>`;

const FLIGHT = {
  '@context': 'https://schema.org',
  '@type': 'FlightReservation',
  reservationNumber: 'RXJ34P',
  reservationStatus: 'https://schema.org/ReservationConfirmed',
  modifyReservationUrl: 'https://air.example/manage/RXJ34P',
  reservedTicket: { '@type': 'Ticket', ticketedSeat: '14C' },
  reservationFor: {
    '@type': 'Flight',
    flightNumber: '117',
    airline: { '@type': 'Airline', name: 'Example Air', iataCode: 'EX' },
    departureAirport: { '@type': 'Airport', name: 'London Heathrow', iataCode: 'LHR' },
    arrivalAirport: { '@type': 'Airport', name: 'New York JFK', iataCode: 'JFK' },
    departureTime: '2026-12-20T08:25:00+00:00',
    arrivalTime: '2026-12-20T11:30:00-05:00',
  },
};

const HOTEL = {
  '@context': 'https://schema.org',
  '@type': 'LodgingReservation',
  reservationNumber: 'H-998',
  reservationFor: { '@type': 'LodgingBusiness', name: 'Harbour Hotel', address: { streetAddress: '1 Quay St', addressLocality: 'Bristol', addressCountry: 'GB' } },
  checkinDate: '2026-12-21',
  checkoutDate: '2026-12-23',
};

const PARCEL = {
  '@context': 'https://schema.org',
  '@type': 'ParcelDelivery',
  trackingNumber: '1Z999',
  carrier: { '@type': 'Organization', name: 'Parcel Co' },
  trackingUrl: 'https://parcels.example/track/1Z999',
  expectedArrivalUntil: '2026-12-12',
  itemShipped: { '@type': 'Product', name: 'Blue kettle' },
};

const ORDER = {
  '@context': 'https://schema.org',
  '@type': 'Order',
  orderNumber: 'A-1001',
  seller: { '@type': 'Organization', name: 'Shop Example' },
  orderDate: '2026-12-09T10:00:00Z',
  url: 'http://shop.example/orders/A-1001',
  acceptedOffer: [{ itemOffered: { name: 'Tea' } }, { itemOffered: { name: 'Cups' } }, { itemOffered: { name: 'Pot' } }, { itemOffered: { name: 'Tray' } }],
};

describe('travel and order cards', () => {
  it('reads a flight: number, airline, airports, times, seat and the manage link', () => {
    const [card] = travelCards(page(FLIGHT));
    expect(card).toMatchObject({
      kind: 'flight',
      title: 'EX 117',
      provider: 'Example Air',
      from: { name: 'London Heathrow', code: 'LHR' },
      to: { name: 'New York JFK', code: 'JFK' },
      reference: 'RXJ34P',
      detail: '14C',
      url: 'https://air.example/manage/RXJ34P',
      status: 'ReservationConfirmed',
    });
    expect(card?.start?.at).toBe(Date.parse('2026-12-20T08:25:00Z'));
    expect(card && hasEvent(card)).toBe(true);
  });

  it('reads a hotel stay as whole days, with its address', () => {
    const [card] = travelCards(page(HOTEL));
    expect(card).toMatchObject({ kind: 'hotel', title: 'Harbour Hotel', place: 'Harbour Hotel, 1 Quay St, Bristol, GB', reference: 'H-998' });
    expect(card?.start).toEqual({ text: '2026-12-21', at: Date.parse('2026-12-21T00:00:00Z'), allDay: true });
  });

  it('reads parcels and orders, which have no calendar event', () => {
    const cards = travelCards(page(PARCEL, ORDER));
    expect(cards.map((card) => card.kind)).toEqual(['parcel', 'order']);
    expect(cards[0]).toMatchObject({ title: 'Blue kettle', provider: 'Parcel Co', reference: '1Z999', url: 'https://parcels.example/track/1Z999' });
    expect(cards[1]).toMatchObject({ title: 'A-1001', provider: 'Shop Example', detail: 'Tea, Cups, Pot…' });
    expect(cards.some(hasEvent)).toBe(false);
  });

  it('only keeps https links', () => {
    expect(travelCards(page(ORDER))[0]?.url).toBeNull();
  });

  it('reads @graph and lists, skips broken blocks and repeats', () => {
    const cards = travelCards(page('{ not json', { '@context': 'https://schema.org', '@graph': [FLIGHT, HOTEL] }, [FLIGHT]));
    expect(cards.map((card) => card.kind)).toEqual(['flight', 'hotel']);
  });

  it('finds nothing in mail without JSON-LD, or with things it doesn’t know', () => {
    expect(travelCards('<p>Hello</p>')).toEqual([]);
    expect(jsonLdItems('<p>Hello</p>')).toEqual([]);
    expect(travelCards(page({ '@type': 'Recipe', name: 'Soup' }))).toEqual([]);
  });

  it('reads times with and without offsets', () => {
    expect(cardTime('2026-12-20T08:25:00Z')).toEqual({ text: '2026-12-20T08:25:00Z', at: Date.parse('2026-12-20T08:25:00Z'), allDay: false });
    expect(cardTime('2026-12-20T08:25:00')).toEqual({ text: '2026-12-20T08:25:00', at: null, allDay: false });
    expect(cardTime(null)).toBeNull();
  });

  it('gives a card the same calendar UID every time', () => {
    const [first] = travelCards(page(FLIGHT));
    const [again] = travelCards(page(FLIGHT));
    if (!first || !again) throw new Error('no card');
    expect(cardUid(first)).toBe(cardUid(again));
    expect(cardUid(first)).toMatch(/^aird-card-flight-[0-9a-z]+$/);
    expect(cardUid({ ...first, start: cardTime('2026-12-21T08:25:00Z') })).not.toBe(cardUid(first));
  });
});
