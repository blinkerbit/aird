// Invitations in mail: iCalendar text read into what the card shows, and the
// event as the JSCalendar object the calendar gets.
import { describe, expect, it } from 'vitest';
import { durationText, eventDuration, parseIcs, recurrenceOf, toJsCalendar, unescapeText, zoneFor } from './ics';

const ics = (...lines: string[]) => lines.join('\r\n');

const INVITE = ics(
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'METHOD:REQUEST',
  'BEGIN:VEVENT',
  'UID:abc123@calendar.example',
  'SEQUENCE:2',
  'DTSTART;TZID=Europe/Berlin:20261215T093000',
  'DTEND;TZID=Europe/Berlin:20261215T103000',
  'SUMMARY:Quarterly review\\, Q4',
  'DESCRIPTION:Agenda:\\n1. Numbers\\n2. Plans for a rather long',
  '  meeting',
  'LOCATION:Room 4',
  'ORGANIZER;CN="Silva, Ana":mailto:ana@example.com',
  'ATTENDEE;CN=Ben;PARTSTAT=NEEDS-ACTION:mailto:ben@example.com',
  'ATTENDEE;CN=Cleo;PARTSTAT=accepted:MAILTO:cleo@example.com',
  'RRULE:FREQ=WEEKLY;COUNT=4;BYDAY=TU',
  'STATUS:CONFIRMED',
  'END:VEVENT',
  'END:VCALENDAR',
);

describe('reading iCalendar', () => {
  it('reads an invitation: method, times, text, people and repeats', () => {
    const { method, events } = parseIcs(INVITE);
    expect(method).toBe('REQUEST');
    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event).toMatchObject({
      uid: 'abc123@calendar.example',
      sequence: 2,
      title: 'Quarterly review, Q4',
      description: 'Agenda:\n1. Numbers\n2. Plans for a rather long meeting',
      location: 'Room 4',
      allDay: false,
      start: { date: { year: 2026, month: 12, day: 15 }, time: { hour: 9, minute: 30 }, zone: 'Europe/Berlin' },
      end: { time: { hour: 10, minute: 30 } },
      organizer: { name: 'Silva, Ana', email: 'ana@example.com' },
      rrule: 'FREQ=WEEKLY;COUNT=4;BYDAY=TU',
      status: 'CONFIRMED',
    });
    expect(event?.attendees.map((person) => [person.email, person.status])).toEqual([
      ['ben@example.com', 'NEEDS-ACTION'],
      ['cleo@example.com', 'ACCEPTED'],
    ]);
  });

  it('unescapes text', () => {
    expect(unescapeText('a\\, b\\; c\\\\d\\Ne')).toBe('a, b; c\\d\ne');
  });

  it('knows Windows zone names, IANA names and zone paths', () => {
    expect(zoneFor('W. Europe Standard Time')).toBe('Europe/Berlin');
    expect(zoneFor('India Standard Time')).toBe('Asia/Kolkata');
    expect(zoneFor('America/New_York')).toBe('America/New_York');
    expect(zoneFor('/mozilla.org/20050126_1/Europe/London')).toBe('Europe/London');
    expect(zoneFor('Nowhere Special Time')).toBeNull();
  });

  it('turns a zone it can’t name into UTC with the file’s own offset', () => {
    const { events } = parseIcs(
      ics('BEGIN:VCALENDAR', 'BEGIN:VTIMEZONE', 'TZID:Custom Zone', 'BEGIN:STANDARD', 'TZOFFSETTO:+0530', 'END:STANDARD', 'END:VTIMEZONE', 'BEGIN:VEVENT', 'UID:z', 'DTSTART;TZID=Custom Zone:20261215T100000', 'END:VEVENT', 'END:VCALENDAR'),
    );
    expect(events[0]?.start).toEqual({ date: { year: 2026, month: 12, day: 15 }, time: { hour: 4, minute: 30 }, second: 0, zone: 'Etc/UTC' });
  });

  it('reads UTC, floating and all-day times', () => {
    const { events } = parseIcs(
      ics('BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:u', 'DTSTART:20261215T083000Z', 'END:VEVENT', 'BEGIN:VEVENT', 'UID:f', 'DTSTART:20261215T083000', 'END:VEVENT', 'BEGIN:VEVENT', 'UID:d', 'DTSTART;VALUE=DATE:20261224', 'DTEND;VALUE=DATE:20261226', 'END:VEVENT', 'END:VCALENDAR'),
    );
    expect(events.map((event) => [event.uid, event.start.zone, event.allDay])).toEqual([
      ['u', 'Etc/UTC', false],
      ['f', null, false],
      ['d', null, true],
    ]);
  });

  it('puts the main event before changes to single occurrences', () => {
    const { method, events } = parseIcs(
      ics('BEGIN:VCALENDAR', 'METHOD:CANCEL', 'BEGIN:VEVENT', 'UID:r', 'RECURRENCE-ID:20261222T093000Z', 'DTSTART:20261222T093000Z', 'END:VEVENT', 'BEGIN:VEVENT', 'UID:r', 'DTSTART:20261215T093000Z', 'END:VEVENT', 'END:VCALENDAR'),
    );
    expect(method).toBe('CANCEL');
    expect(events.map((event) => event.recurrenceId)).toEqual([null, '20261222T093000Z']);
  });

  it('skips a file with no events', () => {
    expect(parseIcs('BEGIN:VCALENDAR\r\nEND:VCALENDAR').events).toEqual([]);
    expect(parseIcs('not a calendar').events).toEqual([]);
  });
});

describe('to JSCalendar', () => {
  it('writes durations', () => {
    expect(durationText(90, false)).toBe('PT1H30M');
    expect(durationText(60, false)).toBe('PT1H');
    expect(durationText(15, false)).toBe('PT15M');
    expect(durationText(0, false)).toBe('PT0S');
    expect(durationText(2880, true)).toBe('P2D');
  });

  it('keeps the event’s own times, zone, repeats and status, and leaves people out', () => {
    const event = parseIcs(INVITE).events[0];
    if (!event) throw new Error('no event');
    const out = toJsCalendar(event, 'Asia/Kolkata');
    expect(out).toMatchObject({
      '@type': 'Event',
      uid: 'abc123@calendar.example',
      title: 'Quarterly review, Q4',
      start: '2026-12-15T09:30:00',
      timeZone: 'Europe/Berlin',
      duration: 'PT1H',
      showWithoutTime: false,
      sequence: 2,
      status: 'confirmed',
      locations: { l1: { '@type': 'Location', name: 'Room 4' } },
      recurrenceRules: [{ '@type': 'RecurrenceRule', frequency: 'weekly', count: 4, byDay: [{ '@type': 'NDay', day: 'tu' }] }],
    });
    // An organizer and attendees would make it a meeting the server may send replies for.
    expect(out).not.toHaveProperty('participants');
    expect(out).not.toHaveProperty('organizer');
  });

  it('makes an all-day event of whole days', () => {
    const event = parseIcs(ics('BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:d', 'SUMMARY:Holiday', 'DTSTART;VALUE=DATE:20261224', 'DTEND;VALUE=DATE:20261226', 'END:VEVENT', 'END:VCALENDAR')).events[0];
    if (!event) throw new Error('no event');
    expect(toJsCalendar(event, 'Europe/London')).toMatchObject({ start: '2026-12-24T00:00:00', timeZone: null, showWithoutTime: true, duration: 'P2D' });
  });

  it('uses DURATION when there is no end', () => {
    const event = parseIcs(ics('BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:x', 'DTSTART:20261215T083000Z', 'DURATION:PT45M', 'END:VEVENT', 'END:VCALENDAR')).events[0];
    if (!event) throw new Error('no event');
    expect(eventDuration(event, 'Etc/UTC')).toBe('PT45M');
  });

  it('moves a UTC end of repeats into the event’s zone, and reads days of the month', () => {
    expect(recurrenceOf('FREQ=DAILY;UNTIL=20261220T083000Z', 'Europe/Berlin')).toEqual({ '@type': 'RecurrenceRule', frequency: 'daily', until: '2026-12-20T09:30:00' });
    expect(recurrenceOf('FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=1,15;BYDAY=-1FR', null)).toEqual({
      '@type': 'RecurrenceRule',
      frequency: 'monthly',
      interval: 2,
      byDay: [{ '@type': 'NDay', day: 'fr', nthOfPeriod: -1 }],
      byMonthDay: [1, 15],
    });
    expect(recurrenceOf('FREQ=SOMETIMES', null)).toBeNull();
  });
});
