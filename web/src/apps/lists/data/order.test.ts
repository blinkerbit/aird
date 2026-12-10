import { describe, expect, it } from 'vitest';
import { keyBetween, keysBetween } from './order';

function byText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
const printable = /^[!-~]+$/;

function check(keys: readonly string[]): void {
  for (const key of keys) {
    expect(key).toMatch(printable);
    expect(key.endsWith('!')).toBe(false);
  }
  expect([...keys].sort(byText)).toEqual(keys);
  expect(new Set(keys).size).toBe(keys.length);
}

describe('order keys', () => {
  it('starts in the middle and stays short when appending or prepending', () => {
    expect(keyBetween(null, null)).toBe('P');
    const keys = ['P'];
    for (let n = 0; n < 1000; n += 1) keys.push(keyBetween(keys[keys.length - 1] ?? null, null));
    check(keys);
    expect(Math.max(...keys.map((key) => key.length))).toBeLessThan(30);
    const front = ['P'];
    for (let n = 0; n < 300; n += 1) front.unshift(keyBetween(null, front[0] ?? null));
    check(front);
    expect(Math.max(...front.map((key) => key.length))).toBeLessThan(30);
  });

  it('always finds a key between two neighbours', () => {
    let seed = 11;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const keys: string[] = [];
    for (let n = 0; n < 2000; n += 1) {
      const at = Math.floor(random() * (keys.length + 1));
      keys.splice(at, 0, keyBetween(keys[at - 1] ?? null, keys[at] ?? null));
    }
    check(keys);
  });

  it('works with the old engine keys', () => {
    const old = ['00000003#0000', '1#a1b2c3', '10#abc123', '2#ffffff', '9.5#000001'];
    const between = keyBetween('1#a1b2c3', '10#abc123');
    expect(between > '1#a1b2c3' && between < '10#abc123').toBe(true);
    const last = keyBetween(old[old.length - 1] ?? null, null);
    expect(last > '9.5#000001').toBe(true);
    const first = keyBetween(null, '00000003#0000');
    expect(first < '00000003#0000').toBe(true);
  });

  it('goes after a tie instead of failing', () => {
    expect(keyBetween('Q', 'Q') > 'Q').toBe(true);
    expect(keyBetween('R', 'Q') > 'R').toBe(true);
  });

  it('makes runs of keys for moving a branch', () => {
    const run = keysBetween('A', 'B', 25);
    check(['A', ...run, 'B']);
    const tail = keysBetween('A', null, 5);
    check(['A', ...tail]);
    expect(keysBetween(null, null, 3)).toHaveLength(3);
    check(keysBetween(null, null, 3));
    expect(keysBetween('A', 'B', 0)).toEqual([]);
  });
});
