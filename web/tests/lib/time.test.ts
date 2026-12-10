import { describe, expect, it } from 'vitest';
import {
  addDays,
  addMonths,
  currentZoneName,
  formerZoneName,
  isKnownZone,
  RENAMED_ZONES,
  dateOrder,
  dayOfWeek,
  formatDate,
  monthGrid,
  offsetMinutes,
  parseDate,
  parseTime,
  startOfWeek,
  toInstant,
  toISODate,
  weekStartFor,
  zonedParts,
  type PlainDate,
} from '@lib/time';

// Wednesday 9 December 2026.
const today: PlainDate = { year: 2026, month: 12, day: 9 };
const iso = (date: PlainDate | null) => (date ? toISODate(date) : null);
const us = (text: string, extra: Partial<Parameters<typeof parseDate>[1]> = {}) =>
  iso(parseDate(text, { today, locale: 'en-US', weekStart: 0, ...extra }));
const gb = (text: string, extra: Partial<Parameters<typeof parseDate>[1]> = {}) =>
  iso(parseDate(text, { today, locale: 'en-GB', weekStart: 1, ...extra }));

describe('plain dates', () => {
  it('adds days and months across boundaries', () => {
    expect(iso(addDays(today, 23))).toBe('2027-01-01');
    expect(iso(addMonths({ year: 2027, month: 1, day: 31 }, 1))).toBe('2027-02-28');
    expect(iso(addMonths({ year: 2028, month: 1, day: 31 }, 1))).toBe('2028-02-29');
    expect(iso(addMonths(today, -12))).toBe('2025-12-09');
  });

  it('knows weekdays and week starts', () => {
    expect(dayOfWeek(today)).toBe(3);
    expect(iso(startOfWeek(today, 1))).toBe('2026-12-07');
    expect(iso(startOfWeek(today, 0))).toBe('2026-12-06');
  });

  it('builds a six-week month grid starting on the week start', () => {
    const grid = monthGrid(2026, 12, 1);
    expect(grid).toHaveLength(6);
    expect(iso(grid[0]?.[0] ?? null)).toBe('2026-11-30');
    expect(grid.every((week) => week.length === 7)).toBe(true);
  });

  it('reads locale conventions', () => {
    expect(dateOrder('en-US')).toBe('mdy');
    expect(dateOrder('en-GB')).toBe('dmy');
    expect(dateOrder('ja-JP')).toBe('ymd');
    expect(weekStartFor('en-GB')).toBe(1);
    expect(weekStartFor('en-US')).toBe(0);
  });

  it('formats in the requested locale', () => {
    expect(formatDate(today, { day: 'numeric', month: 'long', year: 'numeric' }, 'en-GB')).toBe('9 December 2026');
  });
});

describe('parseDate', () => {
  it('understands words', () => {
    expect(us('today')).toBe('2026-12-09');
    expect(us('Tomorrow')).toBe('2026-12-10');
    expect(us('yesterday')).toBe('2026-12-08');
  });

  it('understands relative amounts', () => {
    expect(us('+3d')).toBe('2026-12-12');
    expect(us('in 2 weeks')).toBe('2026-12-23');
    expect(us('1 month')).toBe('2027-01-09');
    expect(us('3 days ago')).toBe('2026-12-06');
  });

  it('understands weekdays', () => {
    expect(us('fri')).toBe('2026-12-11');
    expect(us('wednesday')).toBe('2026-12-16'); // today is Wednesday: the next one
    expect(gb('next fri')).toBe('2026-12-18');
    expect(gb('next mon')).toBe('2026-12-14');
    expect(us('last fri')).toBe('2026-12-04');
  });

  it('reads numeric dates in the locale order', () => {
    expect(us('12/25')).toBe('2026-12-25');
    expect(gb('25/12')).toBe('2026-12-25');
    expect(gb('3/1')).toBe('2027-01-03'); // already past this year: next year
    expect(gb('3/1', { prefer: 'past' })).toBe('2026-01-03');
    expect(us('2/29/28')).toBe('2028-02-29');
    expect(us('2/30/28')).toBeNull();
    expect(us('2026-12-31')).toBe('2026-12-31');
  });

  it('reads month names in either order', () => {
    expect(us('dec 25')).toBe('2026-12-25');
    expect(gb('25 December')).toBe('2026-12-25');
    expect(gb('1st jan')).toBe('2027-01-01');
    expect(us('March 3, 2027')).toBe('2027-03-03');
    expect(us('mar 2027')).toBe('2027-03-01');
  });

  it('reads a bare day of the month', () => {
    expect(us('20')).toBe('2026-12-20');
    expect(us('5')).toBe('2027-01-05');
  });

  it('rejects text that is not a date', () => {
    expect(us('')).toBeNull();
    expect(us('banana')).toBeNull();
    expect(us('13/45')).toBeNull();
    expect(us('dec jan 4')).toBeNull();
  });
});

describe('parseTime', () => {
  it.each([
    ['3pm', 15, 0],
    ['3:30 pm', 15, 30],
    ['12am', 0, 0],
    ['12 p.m.', 12, 0],
    ['15:30', 15, 30],
    ['1530', 15, 30],
    ['930', 9, 30],
    ['9', 9, 0],
    ['15h30', 15, 30],
    ['noon', 12, 0],
    ['midnight', 0, 0],
  ])('reads %s', (text, hour, minute) => {
    expect(parseTime(text)).toEqual({ hour, minute });
  });

  it.each(['25:00', '13pm', '9:75', 'soon', ''])('rejects %s', (text) => {
    expect(parseTime(text)).toBeNull();
  });
});

describe('time zones', () => {
  it('names zones by their current names, and finds the old ones', () => {
    expect(currentZoneName('Asia/Calcutta')).toBe('Asia/Kolkata');
    expect(currentZoneName('Europe/Kiev')).toBe('Europe/Kyiv');
    expect(currentZoneName('Asia/Kolkata')).toBe('Asia/Kolkata');
    expect(currentZoneName('Mars/Olympus_Mons')).toBe('Mars/Olympus_Mons');
    expect(formerZoneName('Asia/Kolkata')).toBe('Asia/Calcutta');
    expect(formerZoneName('UTC')).toBeNull();
    expect(isKnownZone('Mars/Olympus_Mons')).toBe(false);
    // Every current name is one this runtime knows.
    expect(Object.values(RENAMED_ZONES).filter((zone) => !isKnownZone(zone))).toEqual([]);
  });

  it('converts wall time to instants', () => {
    const instant = toInstant({ year: 2026, month: 12, day: 9 }, { hour: 9, minute: 0 }, 'Asia/Kolkata');
    expect(new Date(instant).toISOString()).toBe('2026-12-09T03:30:00.000Z');
    expect(offsetMinutes(instant, 'Asia/Kolkata')).toBe(330);
    expect(zonedParts(instant, 'America/New_York').time).toEqual({ hour: 22, minute: 30 });
  });

  it('moves times skipped by a clock change forward', () => {
    // 8 March 2026, 02:30 does not exist in New York.
    const instant = toInstant({ year: 2026, month: 3, day: 8 }, { hour: 2, minute: 30 }, 'America/New_York');
    expect(zonedParts(instant, 'America/New_York').time).toEqual({ hour: 3, minute: 30 });
  });

  it('takes the earlier of a repeated time', () => {
    // 1 November 2026, 01:30 happens twice in New York.
    const instant = toInstant({ year: 2026, month: 11, day: 1 }, { hour: 1, minute: 30 }, 'America/New_York');
    expect(new Date(instant).toISOString()).toBe('2026-11-01T05:30:00.000Z');
  });
});
