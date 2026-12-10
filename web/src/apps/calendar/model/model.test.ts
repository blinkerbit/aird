// The calendar's rules without a screen: repeats (across a clock change),
// edit and delete plans for "this / following / all", .ics export, layout of
// overlapping events, free/busy suggestions, and who's who in an invitation.
import { describe, expect, it } from 'vitest';
import { planDelete, planEdit } from './edit';
import { merge, suggestTimes } from './freebusy';
import { escapeText, foldLine, toIcs } from './ics';
import { placeBars, placeColumns, snapMinutes } from './layout';
import { airdCopy, joinLink } from './links';
import { buildOccurrences } from './occurrences';
import { answerCounts, findMe, iOrganize, myStatus, rsvpPatch } from './people';
import { expand, eventSpan, nextInstance } from './recur';
import { describeRule } from './repeat';
import { parseDuration, parseLocal } from './time';
import type { CalendarEvent } from './types';

const event = (fields: Partial<CalendarEvent> & { id: string }): CalendarEvent => ({ '@type': 'Event', uid: `${fields.id}@test`, calendarIds: { c1: true }, ...fields });
const iso = (ms: number) => new Date(ms).toISOString();
const YEAR = { from: Date.UTC(2026, 0, 1), to: Date.UTC(2027, 0, 1), zone: 'UTC' };

describe('times', () => {
  it('reads local date-times, and a bare date as midnight', () => {
    expect(parseLocal('2026-12-18T09:30:15')).toMatchObject({ time: { hour: 9, minute: 30 }, second: 15 });
    expect(parseLocal('2026-12-18')).toMatchObject({ time: { hour: 0, minute: 0 }, second: 0 });
    expect(parseLocal('18/12/2026')).toBeNull();
    expect(parseLocal('2026-02-30T10:00:00')).toBeNull();
  });

  it('reads durations with days and times', () => {
    expect(parseDuration('P1DT2H30M')).toMatchObject({ negative: false, days: 1, ms: 9_000_000 });
    expect(parseDuration('-PT15M')).toMatchObject({ negative: true, days: 0, ms: 900_000 });
    expect(parseDuration('P2W')).toMatchObject({ days: 14, ms: 0 });
  });
});

describe('repeats', () => {
  const standup = event({
    id: 'e1',
    title: 'Standup',
    start: '2026-10-19T10:00:00',
    timeZone: 'Europe/London',
    duration: 'PT30M',
    recurrenceRules: [{ '@type': 'RecurrenceRule', frequency: 'weekly', count: 3 }],
  });

  it('keeps the wall-clock time across a clock change', () => {
    const list = expand(standup, YEAR);
    expect(list.map((item) => iso(item.start))).toEqual(['2026-10-19T09:00:00.000Z', '2026-10-26T10:00:00.000Z', '2026-11-02T10:00:00.000Z']);
    expect(list.map((item) => item.recurrenceId)).toEqual(['2026-10-19T10:00:00', '2026-10-26T10:00:00', '2026-11-02T10:00:00']);
    expect(list.every((item) => item.end - item.start === 30 * 60_000)).toBe(true);
  });

  it('skips excluded occurrences and applies moved ones', () => {
    const changed = event({
      ...standup,
      recurrenceOverrides: {
        '2026-10-26T10:00:00': { excluded: true },
        '2026-11-02T10:00:00': { start: '2026-11-03T15:00:00', title: 'Moved standup' },
      },
    });
    const list = expand(changed, YEAR);
    expect(list).toHaveLength(2);
    expect(iso(list[1]!.start)).toBe('2026-11-03T15:00:00.000Z');
    expect(list[1]!.event.title).toBe('Moved standup');
    expect(list[1]!.recurrenceId).toBe('2026-11-02T10:00:00');
  });

  it('finds the nth weekday of each month', () => {
    const review = event({
      id: 'e2',
      start: '2026-01-13T09:00:00',
      timeZone: 'Asia/Kolkata',
      duration: 'PT1H',
      recurrenceRules: [{ '@type': 'RecurrenceRule', frequency: 'monthly', byDay: [{ '@type': 'NDay', day: 'tu', nthOfPeriod: 2 }], count: 3 }],
    });
    expect(expand(review, YEAR).map((item) => item.recurrenceId)).toEqual(['2026-01-13T09:00:00', '2026-02-10T09:00:00', '2026-03-10T09:00:00']);
  });

  it('includes the until time itself', () => {
    const daily = event({ id: 'e3', start: '2026-03-01T09:00:00', timeZone: 'UTC', duration: 'PT1H', recurrenceRules: [{ '@type': 'RecurrenceRule', frequency: 'daily', until: '2026-03-03T09:00:00' }] });
    expect(expand(daily, YEAR)).toHaveLength(3);
  });

  it('shows floating all-day events on the same days in any zone', () => {
    const holiday = event({ id: 'e4', start: '2026-12-25T00:00:00', showWithoutTime: true, duration: 'P1D' });
    expect(eventSpan(holiday, 'Asia/Kolkata')).toEqual({ start: Date.UTC(2026, 11, 24, 18, 30), end: Date.UTC(2026, 11, 25, 18, 30) });
    expect(eventSpan(holiday, 'UTC')).toEqual({ start: Date.UTC(2026, 11, 25), end: Date.UTC(2026, 11, 26) });
  });

  it('finds the next occurrence after a time', () => {
    const next = nextInstance(standup, Date.UTC(2026, 9, 20), 'UTC');
    expect(next?.recurrenceId).toBe('2026-10-26T10:00:00');
    expect(nextInstance(standup, Date.UTC(2026, 10, 5), 'UTC')).toBeNull();
  });

  it('says the rule in plain words', () => {
    expect(describeRule({ '@type': 'RecurrenceRule', frequency: 'weekly', byDay: [{ '@type': 'NDay', day: 'mo' }, { '@type': 'NDay', day: 'th' }] }, '2026-10-19T10:00:00', 'en-GB')).toBe('Every week on Monday and Thursday');
    expect(describeRule({ '@type': 'RecurrenceRule', frequency: 'daily', interval: 2, count: 5 }, '2026-10-19T10:00:00', 'en-GB')).toBe('Every 2 days, 5 times');
    expect(describeRule({ '@type': 'RecurrenceRule', frequency: 'monthly', byDay: [{ '@type': 'NDay', day: 'tu', nthOfPeriod: -1 }] }, '2026-10-27T10:00:00', 'en-GB')).toBe('Every month on the last Tuesday');
    expect(describeRule({ '@type': 'RecurrenceRule', frequency: 'weekly', byDay: ['mo', 'tu', 'we', 'th', 'fr'].map((day) => ({ '@type': 'NDay' as const, day: day as 'mo' })) }, '2026-10-19T10:00:00', 'en-GB')).toBe(
      'Every weekday (Monday to Friday)',
    );
  });
});

describe('edit and delete plans', () => {
  const series = event({
    id: 's1',
    title: 'Sync',
    start: '2026-11-02T09:00:00',
    timeZone: 'UTC',
    duration: 'PT1H',
    // As Stalwart 1.2.2 stores it: one rule.
    recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly', count: 6 },
  });

  it('changes a single event in place', () => {
    const single = event({ id: 'x1', start: '2026-11-02T09:00:00', timeZone: 'UTC', duration: 'PT1H' });
    expect(planEdit(single, null, 'all', { title: 'New' })).toEqual({ update: { id: 'x1', patch: { title: 'New' } } });
  });

  it('changes one occurrence with an override', () => {
    const plan = planEdit(series, '2026-11-16T09:00:00', 'this', { title: 'Just this once' });
    expect(plan).toEqual({ update: { id: 's1', patch: { recurrenceOverrides: { '2026-11-16T09:00:00': { title: 'Just this once' } } } } });
  });

  it('moves the whole series by the same amount', () => {
    const plan = planEdit(series, '2026-11-16T09:00:00', 'all', { start: '2026-11-16T10:30:00' });
    expect(plan.update?.patch.start).toBe('2026-11-02T10:30:00');
    expect(plan.create).toBeUndefined();
  });

  it('splits the series for "this and following"', () => {
    const plan = planEdit(series, '2026-11-16T09:00:00', 'following', { title: 'Sync (new time)', start: '2026-11-16T11:00:00' });
    expect(plan.update?.patch.recurrenceRule).toEqual({ '@type': 'RecurrenceRule', frequency: 'weekly', until: '2026-11-16T08:59:59' });
    expect(plan.update?.patch).not.toHaveProperty('recurrenceRules');
    expect(plan.create?.start).toBe('2026-11-16T11:00:00');
    expect(plan.create?.title).toBe('Sync (new time)');
    // Two of six came before the split, so four remain.
    expect(plan.create?.recurrenceRule).toEqual({ '@type': 'RecurrenceRule', frequency: 'weekly', count: 4 });
    expect(plan.create?.uid).not.toBe(series.uid);
  });

  it('deletes one occurrence, the rest, or all', () => {
    expect(planDelete(series, '2026-11-16T09:00:00', 'this')).toEqual({ update: { id: 's1', patch: { recurrenceOverrides: { '2026-11-16T09:00:00': { excluded: true } } } } });
    expect(planDelete(series, '2026-11-16T09:00:00', 'all')).toEqual({ destroy: 's1' });
    expect(planDelete(series, '2026-11-02T09:00:00', 'following')).toEqual({ destroy: 's1' });
    expect(planDelete(series, '2026-11-16T09:00:00', 'following').update?.patch.recurrenceRule).toEqual({ '@type': 'RecurrenceRule', frequency: 'weekly', until: '2026-11-16T08:59:59' });
  });

  it("writes Stalwart's single rule, clearing an RFC 8984 list the event had", () => {
    // Stalwart 1.2.2 stores a recurrenceRules list but doesn't repeat by it.
    const listed = event({ ...series, recurrenceRule: undefined, recurrenceRules: [{ '@type': 'RecurrenceRule', frequency: 'weekly', count: 6 }] });
    expect(expand(listed, { from: Date.UTC(2026, 10, 1), to: Date.UTC(2026, 11, 31), zone: 'UTC' })).toHaveLength(6);
    const patch = planDelete(listed, '2026-11-16T09:00:00', 'following').update?.patch;
    expect(patch).toMatchObject({ recurrenceRule: { frequency: 'weekly', until: '2026-11-16T08:59:59' }, recurrenceRules: null });
  });
});

describe('.ics export', () => {
  it('writes zones, repeats, exclusions and alarms', () => {
    const text = toIcs(
      [
        event({
          id: 'i1',
          uid: 'i1@aird',
          title: 'Plan, review; ship',
          start: '2026-12-14T10:00:00',
          timeZone: 'Asia/Kolkata',
          duration: 'PT45M',
          recurrenceRules: [{ '@type': 'RecurrenceRule', frequency: 'weekly', count: 4 }],
          recurrenceOverrides: { '2026-12-21T10:00:00': { excluded: true } },
          alerts: { a: { '@type': 'Alert', action: 'display', trigger: { '@type': 'OffsetTrigger', offset: '-PT10M' } } },
        }),
      ],
      { now: Date.UTC(2026, 11, 10) },
    );
    const lines = text.split('\r\n');
    expect(lines).toContain('DTSTART;TZID=Asia/Kolkata:20261214T100000');
    expect(lines).toContain('DURATION:PT45M');
    expect(lines).toContain('SUMMARY:Plan\\, review\\; ship');
    expect(lines).toContain('RRULE:FREQ=WEEKLY;COUNT=4');
    expect(lines).toContain('EXDATE;TZID=Asia/Kolkata:20261221T100000');
    expect(lines).toContain('TRIGGER:-PT10M');
    expect(lines[0]).toBe('BEGIN:VCALENDAR');
    expect(text.endsWith('END:VCALENDAR\r\n')).toBe(true);
  });

  it('folds long lines without breaking characters', () => {
    const folded = foldLine(`DESCRIPTION:${'ü'.repeat(60)}`);
    const parts = folded.split('\r\n ');
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(new TextEncoder().encode(part).length).toBeLessThanOrEqual(75);
    expect(parts.join('')).toBe(`DESCRIPTION:${'ü'.repeat(60)}`);
    expect(escapeText('a\nb\\c')).toBe('a\\nb\\\\c');
  });
});

describe('layout', () => {
  it('puts overlapping events side by side', () => {
    const placed = placeColumns([
      { id: 'a', start: 0, end: 60 },
      { id: 'b', start: 30, end: 90 },
      { id: 'c', start: 90, end: 120 },
    ]);
    const of = (id: string) => placed.find((item) => item.item.id === id)!;
    expect(of('a').columns).toBe(2);
    expect(of('b').column).toBe(1);
    expect(of('c').columns).toBe(1);
    expect(snapMinutes(52)).toBe(45);
    expect(snapMinutes(53)).toBe(60);
  });

  it('stacks multi-day bars into lanes', () => {
    const days = [0, 1, 2, 3, 4, 5, 6].map((n) => ({ year: 2026, month: 12, day: 7 + n }));
    const sets = [
      {
        account: 'a1',
        events: [
          event({ id: 'trip', title: 'Trip', start: '2026-12-08T00:00:00', showWithoutTime: true, duration: 'P3D' }),
          event({ id: 'conf', title: 'Conference', start: '2026-12-09T00:00:00', showWithoutTime: true, duration: 'P2D' }),
        ],
      },
    ];
    const occurrences = buildOccurrences(sets, { from: Date.UTC(2026, 11, 7), to: Date.UTC(2026, 11, 14), zone: 'UTC', hidden: new Set(), tone: () => 'blue', mine: new Set() });
    const bars = placeBars(occurrences, days, 'UTC');
    expect(bars.map((bar) => [bar.occurrence.eventId, bar.from, bar.to, bar.lane])).toEqual([
      ['trip', 1, 4, 0],
      ['conf', 2, 4, 1],
    ]);
  });
});

describe('free/busy', () => {
  it('merges busy blocks and suggests free times in working hours', () => {
    expect(merge([{ start: 0, end: 10 }, { start: 5, end: 20 }, { start: 30, end: 40 }])).toEqual([
      { start: 0, end: 20 },
      { start: 30, end: 40 },
    ]);
    // Monday 14 Dec 2026, UTC; one person busy 09:00–11:00.
    const busy = [[{ start: Date.UTC(2026, 11, 14, 9), end: Date.UTC(2026, 11, 14, 11) }]];
    const times = suggestTimes({ busy, durationMinutes: 60, from: Date.UTC(2026, 11, 14, 8), days: 1, zone: 'UTC', count: 3 });
    expect(times.map(iso)).toEqual(['2026-12-14T11:00:00.000Z', '2026-12-14T11:30:00.000Z', '2026-12-14T12:00:00.000Z']);
  });
});

describe('people and Aird items', () => {
  const meeting = event({
    id: 'm1',
    start: '2026-12-14T10:00:00',
    timeZone: 'UTC',
    duration: 'PT30M',
    organizerCalendarAddress: 'mailto:ana@example.com',
    participants: {
      ana: { '@type': 'Participant', calendarAddress: 'mailto:ana@example.com', roles: { owner: true, attendee: true }, participationStatus: 'accepted' },
      ben: { '@type': 'Participant', calendarAddress: 'mailto:Ben@Example.com', roles: { attendee: true }, participationStatus: 'needs-action' },
      cy: { '@type': 'Participant', calendarAddress: 'mailto:cy@example.com', roles: { attendee: true }, participationStatus: 'declined' },
    },
  });

  it('finds me, my answer, and the counts', () => {
    const ben = new Set(['ben@example.com']);
    expect(findMe(meeting, ben)?.key).toBe('ben');
    expect(myStatus(meeting, ben)).toBe('needs-action');
    expect(iOrganize(meeting, ben)).toBe(false);
    expect(iOrganize(meeting, new Set(['ana@example.com']))).toBe(true);
    expect(rsvpPatch('ben', 'accepted', 'See you')).toMatchObject({ 'participants/ben/participationStatus': 'accepted', 'participants/ben/participationComment': 'See you' });
    expect(answerCounts(meeting)).toMatchObject({ accepted: 1, declined: 1, waiting: 1 });
  });

  it("recognises Aird's own copies and join links", () => {
    expect(airdCopy({ uid: 'aird-list-abcdefghijklmnop-ben@s1.staging.test', description: '' }, 'https://aird.test')).toEqual({ kind: 'list', id: 'abcdefghijklmnop', url: '/lists?note=abcdefghijklmnop' });
    expect(airdCopy({ uid: 'aird-meet-abcdefghijklmn@x', description: '' }, 'https://aird.test')?.url).toBe('/meet?id=abcdefghijklmn');
    expect(airdCopy({ uid: 'other@x', description: '' }, 'https://aird.test')).toBeNull();
    expect(joinLink(event({ id: 'j', description: 'Join at https://meet.google.com/abc-defg-hij please' }), 'https://aird.test')).toBe('https://meet.google.com/abc-defg-hij');
  });
});
