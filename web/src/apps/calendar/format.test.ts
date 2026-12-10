// Times as blocks show them, and what a block is called: the words it shows
// first, in order (WCAG 2.5.3), then what it doesn't show.
import { describe, expect, it } from 'vitest';
import { blockLabel } from './Block';
import { dayText, timeRange } from './format';
import type { Occurrence } from './model/occurrences';
import type { CalendarEvent } from './model/types';

const at = (day: number, hour: number, minute = 0) => Date.UTC(2026, 11, day, hour, minute);
/** Collapses Intl's narrow and thin spaces, so expectations can use plain ones. */
const plain = (text: string) => text.replace(/[  ]/g, ' ');

function occurrence(fields: Partial<Occurrence> & { start: number; end: number }, event: Partial<CalendarEvent> = {}): Occurrence {
  const base: CalendarEvent = { '@type': 'Event', id: 'e1', uid: 'e1@test', calendarIds: { c1: true }, title: 'Design review', ...event };
  return {
    key: 'a/e1',
    account: 'a',
    eventId: 'e1',
    recurrenceId: null,
    event: base,
    base,
    calendarId: 'c1',
    tone: 'blue',
    allDay: false,
    status: 'confirmed',
    myStatus: null,
    free: false,
    copy: null,
    pending: false,
    ...fields,
  };
}

describe('times in blocks', () => {
  it('gives a time range within a day once, with its day part shared', () => {
    expect(plain(timeRange(at(16, 10), at(16, 11), 'UTC', 'en-US'))).toBe('10:00 – 11:00 AM');
  });

  it('gives just the times across midnight, not both dates', () => {
    expect(plain(timeRange(at(10, 22), at(11, 2), 'UTC', 'en-US'))).toBe('10:00 PM – 2:00 AM');
    expect(plain(timeRange(at(10, 23), at(11, 0), 'UTC', 'en-US'))).toBe('11:00 PM – 12:00 AM');
  });

  it('names the day, or both days across midnight', () => {
    expect(dayText(at(16, 10), at(16, 11), 'UTC', 'en-US')).toBe('Wed, Dec 16');
    expect(plain(dayText(at(10, 22), at(11, 2), 'UTC', 'en-US'))).toBe('Thu, Dec 10 – Fri, Dec 11');
    // Ending at midnight is still the first day.
    expect(dayText(at(10, 23), at(11, 0), 'UTC', 'en-US')).toBe('Thu, Dec 10');
  });
});

describe('what a block is called', () => {
  it('starts with the title, then the day and time, the place and the state', () => {
    const item = occurrence({ start: at(16, 10), end: at(16, 11), myStatus: 'needs-action' }, { locations: { l1: { '@type': 'Location', name: 'Room 4' } } });
    expect(plain(blockLabel(item, 'UTC', 'en-US'))).toBe('Design review, Wed, Dec 16, 10:00 – 11:00 AM, Room 4, Not answered');
  });

  it('starts with what the block shows, in its order, and says the time only once', () => {
    const item = occurrence({ start: at(16, 10), end: at(16, 11) });
    const range = timeRange(item.start, item.end, 'UTC', 'en-US');
    // The week's block shows the title, then the time.
    expect(plain(blockLabel(item, 'UTC', 'en-US', ['Design review', range]))).toBe('Design review, 10:00 – 11:00 AM, Wed, Dec 16');
    // A month item shows the start, then the title; the name adds the whole span.
    expect(plain(blockLabel(item, 'UTC', 'en-US', ['10 AM', 'Design review']))).toBe('10 AM, Design review, Wed, Dec 16, 10:00 – 11:00 AM');
  });

  it("doesn't repeat what the block already shows, and skips empty parts", () => {
    const item = occurrence({ start: at(16, 10), end: at(16, 11), myStatus: 'needs-action' }, { locations: { l1: { '@type': 'Location', name: 'Room 4' } } });
    const range = timeRange(item.start, item.end, 'UTC', 'en-US');
    // An agenda row: time, title, place and calendar, and the answer badge.
    expect(plain(blockLabel(item, 'UTC', 'en-US', [range, 'Design review', 'Room 4 · Team', 'Not answered', null, '']))).toBe(
      '10:00 – 11:00 AM, Design review, Room 4 · Team, Not answered, Wed, Dec 16',
    );
  });
});
