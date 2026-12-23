import { describe, expect, it } from 'vitest';
import { nextDueText, rolledOn } from './next';

// Tuesday 22 December 2026, 15:00 in Kolkata.
const NOW = Date.parse('2026-12-22T09:30:00Z');

describe('where a ticked repeating task went', () => {
  it('rolled on only when ticked done and back open with a repeat and a date', () => {
    const next = { done: false, repeat: 'FREQ=WEEKLY;BYDAY=MO', dueAt: '2026-12-28T03:30:00Z', dueDate: null };
    expect(rolledOn(true, next)).toBe(true);
    expect(rolledOn(false, next)).toBe(false);
    expect(rolledOn(true, { ...next, done: true })).toBe(false);
    expect(rolledOn(true, { ...next, repeat: null })).toBe(false);
    expect(rolledOn(true, { ...next, dueAt: null })).toBe(false);
  });

  it('names the day and time in the zone, the year only when it differs', () => {
    expect(nextDueText({ dueAt: '2026-12-28T03:30:00Z' }, 'Asia/Kolkata', 'en-GB', NOW)).toBe('Mon 28 Dec, 9:00');
    expect(nextDueText({ dueAt: '2027-01-03T22:00:00Z' }, 'Australia/Sydney', 'en-GB', NOW)).toBe('Mon, 4 Jan 2027, 9:00');
  });

  it('names the day alone for a day-only task', () => {
    expect(nextDueText({ dueAt: '2026-12-29T03:30:00Z', dueDate: '2026-12-29' }, 'Asia/Kolkata', 'en-GB', NOW)).toBe('Tue 29 Dec');
    expect(nextDueText({ dueAt: null, dueDate: null }, 'Asia/Kolkata', 'en-GB', NOW)).toBe('');
  });
});
