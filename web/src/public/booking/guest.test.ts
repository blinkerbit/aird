// The guest pages' rules without the screen: times grouped by day in the
// guest's zone, the details form checked as the server checks it, the
// add-to-calendar links, what the server put on the page, and kind errors.
import { describe, expect, it } from 'vitest';
import type { BookingSlots } from '@contracts/wire.generated';
import { EngineError } from '@engine/guest';
import { readBoot } from './boot';
import { explain, waitText } from './errors';
import { bookingRequest, checkDetails, type GuestDetails, isEmail, problemField } from './form';
import { compactUtc, eventOf, googleLink, outlookLink, placeOf } from './links';
import { firstFreeDay, groupSlots, lastBookable, monthRange, slotDays } from './slots';
import { canonicalZone, searchZones, zoneOf } from './zones';

describe('free times by day', () => {
  const instants = ['2026-12-15T23:30:00Z', '2026-12-16T00:30:00Z', '2026-12-15T09:00:00Z', 'not a time'];

  it('groups start times by their date in the guest zone, in order', () => {
    expect(Object.fromEntries(groupSlots(instants, 'UTC'))).toEqual({
      '2026-12-15': ['2026-12-15T09:00:00Z', '2026-12-15T23:30:00Z'],
      '2026-12-16': ['2026-12-16T00:30:00Z'],
    });
    // Kolkata is 5:30 ahead: the evening times move to the next morning.
    expect(Object.fromEntries(groupSlots(instants, 'Asia/Kolkata'))).toEqual({
      '2026-12-15': ['2026-12-15T09:00:00Z'],
      '2026-12-16': ['2026-12-15T23:30:00Z', '2026-12-16T00:30:00Z'],
    });
    // Los Angeles is 8 behind: all three fall on the 15th.
    expect([...groupSlots(instants, 'America/Los_Angeles').keys()]).toEqual(['2026-12-15']);
  });

  it('puts one instant on different days either side of the date line', () => {
    const noon = ['2026-12-15T12:00:00Z'];
    expect([...groupSlots(noon, 'Pacific/Kiritimati').keys()]).toEqual(['2026-12-16']);
    expect([...groupSlots(noon, 'Pacific/Pago_Pago').keys()]).toEqual(['2026-12-15']);
  });

  it('regroups a reply asked in one zone for the zone the guest now sees', () => {
    const reply: BookingSlots = {
      timeZone: 'UTC',
      from: '2026-12-15',
      to: '2026-12-16',
      durationMinutes: 30,
      days: [
        { date: '2026-12-15', slots: ['2026-12-15T22:00:00Z'] },
        { date: '2026-12-16', slots: ['2026-12-16T09:00:00Z'] },
      ],
    };
    // Tokyo is 9 hours ahead: 22:00 UTC on the 15th is the morning of the 16th there.
    expect(Object.fromEntries(slotDays(reply, 'Asia/Tokyo'))).toEqual({
      '2026-12-16': ['2026-12-15T22:00:00Z', '2026-12-16T09:00:00Z'],
    });
  });

  it('asks only for the bookable days of a month', () => {
    const today = { year: 2026, month: 12, day: 10 };
    const max = { year: 2027, month: 1, day: 5 };
    expect(monthRange({ year: 2026, month: 12 }, today, max)).toEqual({ from: today, to: { year: 2026, month: 12, day: 31 } });
    expect(monthRange({ year: 2027, month: 1 }, today, max)).toEqual({ from: { year: 2027, month: 1, day: 1 }, to: max });
    expect(monthRange({ year: 2027, month: 2 }, today, max)).toBeNull();
    expect(monthRange({ year: 2026, month: 11 }, today, max)).toBeNull();
    expect(monthRange({ year: 2027, month: 2 }, today, null)).toEqual({ from: { year: 2027, month: 2, day: 1 }, to: { year: 2027, month: 2, day: 28 } });
    expect(lastBookable(today, 26)).toEqual(max);
  });

  it('opens the first day with a free time, not before today', () => {
    const days = new Map([
      ['2026-12-12', ['2026-12-12T09:00:00Z']],
      ['2026-12-09', ['2026-12-09T09:00:00Z']],
      ['2026-12-11', []],
    ]);
    expect(firstFreeDay(days, { year: 2026, month: 12, day: 10 })).toBe('2026-12-12');
    expect(firstFreeDay(days)).toBe('2026-12-09');
    expect(firstFreeDay(new Map())).toBeNull();
  });
});

describe('time zones', () => {
  it('finds a zone by city, region or offset', () => {
    expect(searchZones('kolkata').map((zone) => zone.id)).toContain('Asia/Kolkata');
    expect(searchZones('gmt+5:30').map((zone) => zone.id)).toContain('Asia/Kolkata');
    expect(searchZones('new york').map((zone) => zone.id)).toContain('America/New_York');
    expect(zoneOf('Asia/Kolkata', Date.parse('2026-12-15T00:00:00Z'))).toMatchObject({ offset: 330, gmt: 'GMT+5:30', city: 'Kolkata' });
  });

  it('uses the names the server knows, found by old names too', () => {
    // Chrome still says Asia/Calcutta; Aird's server only knows Asia/Kolkata.
    expect(canonicalZone('Asia/Calcutta')).toBe('Asia/Kolkata');
    expect(canonicalZone('Europe/Kiev')).toBe('Europe/Kyiv');
    expect(canonicalZone('Europe/Berlin')).toBe('Europe/Berlin');
    const found = searchZones('calcutta').map((zone) => zone.id);
    expect(found).toContain('Asia/Kolkata');
    expect(found).not.toContain('Asia/Calcutta');
  });
});

describe('guest details', () => {
  const type = {
    asksPhone: false,
    questions: [
      { id: 'topic', label: 'Topic', kind: 'text' as const, required: true },
      { id: 'size', label: 'Team size', kind: 'choice' as const, required: false, options: ['1-10', '11-50'] as [string, string] },
      { id: 'notes', label: 'Notes', kind: 'textarea' as const, required: false },
    ],
  };
  const details = (more: Partial<GuestDetails> = {}): GuestDetails => ({ name: ' Bo Guest ', email: 'bo@example.com', phone: '', answers: { topic: 'Pricing' }, website: '', ...more });

  it('takes the email addresses the server takes', () => {
    for (const good of ['bo@example.com', 'bo.guest+tag@mail.example.co.uk', "o'neil@example.org"]) expect(isEmail(good), good).toBe(true);
    for (const bad of ['bo', '@example.com', 'bo@example', 'bo@-example.com', 'bo@exa_mple.com', 'bo guest@example.com', 'bö@example.com', 'bo@example..com']) {
      expect(isEmail(bad), bad).toBe(false);
    }
  });

  it('says what is missing or wrong, field by field', () => {
    expect(checkDetails(details(), type)).toEqual({});
    expect(checkDetails(details({ name: '  ', email: '', answers: {} }), type)).toEqual({ name: 'required', email: 'required', 'answers.topic': 'required' });
    expect(checkDetails(details({ email: 'bo@example', answers: { topic: 'x', size: '100+', notes: 'n'.repeat(2001) } }), type)).toEqual({
      email: 'email',
      'answers.size': 'choice',
      'answers.notes': 'tooLong',
    });
    const phoneType = { ...type, asksPhone: true };
    expect(checkDetails(details(), phoneType)).toEqual({ phone: 'required' });
    expect(checkDetails(details({ phone: 'call me' }), phoneType)).toEqual({ phone: 'phone' });
    expect(checkDetails(details({ phone: '+91 (80) 1234-5678' }), phoneType)).toEqual({});
  });

  it('sends trimmed details, only the answers given, and the hidden field as typed', () => {
    const request = bookingRequest(details({ answers: { topic: ' Pricing ', size: '' }, website: 'spam.example' }), type, '2026-12-15T09:00:00Z', 'Asia/Kolkata');
    expect(request).toEqual({
      start: '2026-12-15T09:00:00Z',
      name: 'Bo Guest',
      email: 'bo@example.com',
      timeZone: 'Asia/Kolkata',
      answers: { topic: 'Pricing' },
      website: 'spam.example',
    });
    expect(bookingRequest(details({ phone: ' 12345 ' }), { ...type, asksPhone: true }, 's', 'UTC').phone).toBe('12345');
    expect(problemField('email: not a valid email address')).toBe('email');
    expect(problemField('answers.topic: required')).toBe('answers.topic');
    expect(problemField('no field')).toBeNull();
  });
});

describe('add to calendar', () => {
  const view = {
    title: 'Intro call',
    start: '2026-12-15T09:30:00Z',
    end: '2026-12-15T10:00:00Z',
    location: { kind: 'meet' as const, url: 'https://meet.example/r/abc' },
  };

  it('writes Google and Outlook links with the time in UTC', () => {
    expect(compactUtc('2026-12-15T09:30:00Z')).toBe('20261215T093000Z');
    const event = eventOf(view, 'Booked with Ana.', 'Intro call with Ana');
    const google = new URL(googleLink(event));
    expect(google.origin + google.pathname).toBe('https://calendar.google.com/calendar/render');
    expect(Object.fromEntries(google.searchParams)).toEqual({
      action: 'TEMPLATE',
      text: 'Intro call with Ana',
      dates: '20261215T093000Z/20261215T100000Z',
      details: 'Booked with Ana.',
      location: 'https://meet.example/r/abc',
    });
    const outlook = new URL(outlookLink(event));
    expect(outlook.origin + outlook.pathname).toBe('https://outlook.live.com/calendar/0/deeplink/compose');
    expect(outlook.searchParams.get('startdt')).toBe('2026-12-15T09:30:00Z');
    expect(outlook.searchParams.get('enddt')).toBe('2026-12-15T10:00:00Z');
    expect(outlook.searchParams.get('subject')).toBe('Intro call with Ana');
  });

  it('uses the call link, else the address, as the place', () => {
    expect(placeOf(view)).toBe('https://meet.example/r/abc');
    expect(placeOf({ location: { kind: 'in_person', detail: '1 Main St' } })).toBe('1 Main St');
    expect(placeOf({ location: { kind: 'custom' } })).toBe('');
  });
});

describe('what the server put on the page', () => {
  const root = (data: Record<string, string>) => {
    const element = document.createElement('div');
    Object.assign(element.dataset, data);
    return element;
  };
  const token = `abcdef12.${'x'.repeat(32)}`;

  it('reads the view and its slugs or token', () => {
    expect(readBoot(root({ view: 'page', page: 'ana' }), '/book/ana')).toEqual({ view: 'page', page: 'ana', type: '', token: '' });
    expect(readBoot(root({ view: 'type', page: 'ana', type: 'intro-call' }), '/book/ana/intro-call')).toMatchObject({ view: 'type', type: 'intro-call' });
    expect(readBoot(root({ view: 'manage' }), `/book/manage/${token}`)).toMatchObject({ view: 'manage', token });
    expect(readBoot(root({ view: 'confirm' }), `/book/confirm/${token}/`)).toMatchObject({ view: 'confirm', token });
  });

  it('shows "missing" for anything it cannot trust', () => {
    expect(readBoot(null, '/book/ana').view).toBe('missing');
    expect(readBoot(root({ view: 'type', page: 'ana', type: '../x' }), '/book/ana/x').view).toBe('missing');
    expect(readBoot(root({ view: 'manage' }), '/book/manage/short.token').view).toBe('missing');
    expect(readBoot(root({ view: 'admin', page: 'ana' }), '/book/ana').view).toBe('missing');
  });
});

describe('errors in kind words', () => {
  const conflict = (detail: string) => new EngineError({ code: 'conflict', status: 409, message: detail });

  it('sends the guest back to the times when one was taken', () => {
    expect(explain(conflict('slot_taken'), 'Ana')).toMatchObject({ kind: 'taken', message: 'Someone just booked that time. Pick another.' });
    expect(explain(conflict('day_full'), 'Ana').kind).toBe('taken');
  });

  it('explains an expired hold, a wait, and a field to fix', () => {
    const expired = explain(conflict('hold_expired'), 'Ana');
    expect(expired.kind).toBe('gone');
    expect(expired.message).toContain('run out');
    expect(explain(new EngineError({ code: 'rate_limited', status: 429, retryAfter: 600 }), 'Ana').message).toBe('Too many tries from here. Try again in 10 minutes.');
    expect(explain(new EngineError({ code: 'rate_limited', status: 429, message: 'open_booking_limit' }), 'Ana').message).toContain('bookings waiting with Ana');
    expect(explain(new EngineError({ code: 'bad_request', status: 400, message: 'email: not valid' }), 'Ana')).toMatchObject({ kind: 'field', field: 'email' });
    expect(explain(new EngineError({ code: 'offline' }), 'Ana').kind).toBe('offline');
    expect(explain(new Error('boom'), 'Ana').kind).toBe('other');
    expect(waitText(30)).toBe('in a minute');
    expect(waitText(3 * 3600)).toBe('in 3 hours');
  });
});
