// Travel cards as calendar events: their own times, the journey as the title.
import { describe, expect, it } from 'vitest';
import { t } from '@shell';
import { cardEvent } from './cards';
import { cardTime, cardUid, type TravelCard } from './schema';

const card = (fields: Partial<TravelCard>): TravelCard => ({
  kind: 'flight',
  title: '',
  provider: null,
  from: null,
  to: null,
  start: null,
  end: null,
  place: null,
  reference: null,
  detail: null,
  url: null,
  status: null,
  ...fields,
});

describe('travel cards in the calendar', () => {
  it('makes a flight an event at its own times, with the journey and booking', () => {
    const flight = card({
      title: 'EX 117',
      provider: 'Example Air',
      from: { name: 'London Heathrow', code: 'LHR' },
      to: { name: 'New York JFK', code: 'JFK' },
      start: cardTime('2026-12-20T08:25:00+00:00'),
      end: cardTime('2026-12-20T11:30:00-05:00'),
      reference: 'RXJ34P',
      detail: '14C',
    });
    expect(cardEvent(flight)).toEqual({
      '@type': 'Event',
      uid: cardUid(flight),
      title: `${t('mail.card.flight')} EX 117 · London Heathrow (LHR) → New York JFK (JFK)`,
      start: '2026-12-20T08:25:00',
      timeZone: 'Etc/UTC',
      duration: 'PT8H5M',
      locations: { l1: { '@type': 'Location', name: 'London Heathrow' } },
      description: ['Example Air', t('mail.card.reference', { reference: 'RXJ34P' }), '14C'].join('\n'),
    });
  });

  it('makes a hotel stay whole days', () => {
    const stay = card({ kind: 'hotel', title: 'Harbour Hotel', place: 'Harbour Hotel, Bristol', start: cardTime('2026-12-21'), end: cardTime('2026-12-23') });
    expect(cardEvent(stay)).toMatchObject({ start: '2026-12-21T00:00:00', showWithoutTime: true, timeZone: null, duration: 'P2D', locations: { l1: { name: 'Harbour Hotel, Bristol' } } });
  });

  it('keeps a time without an offset as the sender wrote it, and gives a table two hours', () => {
    const table = card({ kind: 'restaurant', title: 'Luigi’s', start: cardTime('2026-12-24T19:30:00') });
    expect(cardEvent(table)).toMatchObject({ title: `${t('mail.card.restaurant')} Luigi’s`, start: '2026-12-24T19:30:00', timeZone: null, duration: 'PT2H' });
    expect(cardEvent(table)).not.toHaveProperty('description');
  });

  it('falls back to an hour when the end is before the start', () => {
    const odd = card({ kind: 'event', title: 'Gig', start: cardTime('2026-12-24T20:00:00Z'), end: cardTime('2026-12-24T19:00:00Z') });
    expect(cardEvent(odd).duration).toBe('PT1H');
  });
});
