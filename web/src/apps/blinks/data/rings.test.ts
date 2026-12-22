// The ring strip's order and looks: yours first, then unseen (coloured),
// then seen (grey), muted last and never coloured; newest first in each.
import { describe, expect, it } from 'vitest';
import type { Ring } from '../source/wire';
import { orderRings, playOn, ringLook, startIndex } from './rings';

const ring = (username: string, extra: Partial<Ring> = {}): Ring => ({
  username,
  name: username.toUpperCase(),
  avatarUrl: `/api/avatar/${username}`,
  count: 1,
  unseen: 1,
  seenAll: false,
  latestAt: 1000,
  muted: false,
  mine: false,
  ...extra,
});

describe('ring order', () => {
  it('puts yours first, then unseen, seen and muted, newest first in each', () => {
    const rings = [
      ring('muted-new', { muted: true, latestAt: 9000 }),
      ring('seen-old', { seenAll: true, unseen: 0, latestAt: 1000 }),
      ring('new-old', { latestAt: 2000 }),
      ring('me', { mine: true, seenAll: true, unseen: 0, latestAt: 10 }),
      ring('seen-new', { seenAll: true, unseen: 0, latestAt: 5000 }),
      ring('new-new', { latestAt: 4000 }),
      ring('muted-seen', { muted: true, seenAll: true, unseen: 0, latestAt: 100 }),
    ];
    expect(orderRings(rings).map((r) => r.username)).toEqual(['me', 'new-new', 'new-old', 'seen-new', 'seen-old', 'muted-new', 'muted-seen']);
  });

  it('breaks ties by name, ignoring case', () => {
    expect(orderRings([ring('bob'), ring('Ann'), ring('cleo')]).map((r) => r.username)).toEqual(['Ann', 'bob', 'cleo']);
  });

  it('colours only unseen, unmuted rings', () => {
    expect(ringLook(ring('a'))).toBe('new');
    expect(ringLook(ring('a', { seenAll: true, unseen: 0 }))).toBe('seen');
    expect(ringLook(ring('a', { muted: true }))).toBe('seen');
    expect(ringLook(ring('me', { mine: true }))).toBe('seen');
    expect(ringLook(ring('a', { count: 0 }))).toBeUndefined();
    expect(ringLook(null)).toBeUndefined();
    expect(ringLook(undefined)).toBeUndefined();
  });
});

describe('playing on', () => {
  it('starts at the first unseen blink, else the first', () => {
    expect(startIndex([{ seen: true }, { seen: false }, { seen: false }])).toBe(1);
    expect(startIndex([{ seen: true }, { seen: true }])).toBe(0);
    expect(startIndex([])).toBe(0);
  });

  it('plays on to the next people with something unseen, never muted ones or yours', () => {
    const rings = [
      ring('me', { mine: true }),
      ring('a', { latestAt: 5000 }),
      ring('b', { latestAt: 4000 }),
      ring('c', { latestAt: 3000, seenAll: true, unseen: 0 }),
      ring('m', { muted: true }),
    ];
    expect(playOn(rings, 'a')).toEqual(['b']);
    expect(playOn(rings, 'c')).toEqual([]);
    expect(playOn(rings, 'nobody')).toEqual(['a', 'b']);
  });
});
