import { describe, expect, it } from 'vitest';
import { nextMorning, offsetOf, theirTime } from './zone';

describe('their time of day', () => {
  it('reads the sender’s UTC offset from the Date of their mail', () => {
    expect(offsetOf('2026-12-10T08:00:00+05:30')).toBe(330);
    expect(offsetOf('2026-12-10T08:00:00-0400')).toBe(-240);
    // "Z" says nothing about where they are.
    expect(offsetOf('2026-12-10T08:00:00Z')).toBeNull();
    expect(offsetOf(null)).toBeNull();
  });

  it('knows the time there now', () => {
    expect(theirTime(330, Date.UTC(2026, 11, 10, 20, 0))).toEqual({ hour: 1, minute: 30 });
    expect(theirTime(-300, Date.UTC(2026, 11, 10, 3, 15))).toEqual({ hour: 22, minute: 15 });
  });

  it('waits for half past eight there when it is night, and not while they are up', () => {
    // 01:30 in India: 08:30 the same morning there.
    expect(nextMorning(330, Date.UTC(2026, 11, 10, 20, 0))).toBe(Date.UTC(2026, 11, 11, 3, 0));
    // 22:00 in New York: 08:30 the next morning there.
    expect(nextMorning(-300, Date.UTC(2026, 11, 10, 3, 0))).toBe(Date.UTC(2026, 11, 10, 13, 30));
    // 15:30 in India: they're up, send now.
    expect(nextMorning(330, Date.UTC(2026, 11, 10, 10, 0))).toBeNull();
  });
});
