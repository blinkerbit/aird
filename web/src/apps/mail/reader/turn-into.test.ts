// "Turn into an event": the event the dialog makes.
import { describe, expect, it } from 'vitest';
import { eventFrom } from './turn-into';

const DATE = { year: 2026, month: 12, day: 15 };
const draft = { title: '  Lunch with Ana ', date: DATE, start: { hour: 9, minute: 0 }, end: { hour: 10, minute: 30 }, allDay: false, calendar: 'c1', notes: '' };

describe('turn into an event', () => {
  it('makes a timed event in the person’s zone', () => {
    const event = eventFrom(draft, 'Europe/London');
    expect(event).toMatchObject({ '@type': 'Event', title: 'Lunch with Ana', start: '2026-12-15T09:00:00', timeZone: 'Europe/London', duration: 'PT1H30M' });
    expect(event.uid).toMatch(/^aird-mail-/);
    expect(event).not.toHaveProperty('description');
  });

  it('makes an all-day event', () => {
    expect(eventFrom({ ...draft, allDay: true }, 'Europe/London')).toMatchObject({ start: '2026-12-15T00:00:00', showWithoutTime: true, timeZone: null, duration: 'P1D' });
  });

  it('runs an hour when the end isn’t after the start, and keeps the note', () => {
    const event = eventFrom({ ...draft, end: { hour: 8, minute: 0 }, notes: ' From: Ana\nlink ' }, 'Asia/Kolkata');
    expect(event).toMatchObject({ duration: 'PT1H', description: 'From: Ana\nlink' });
  });
});
