// Order keys: plain text compared character by character (the order SQLite and
// JavaScript use), so any reader sorts items the same way. Digits are the
// printable ASCII characters '!' (0) to '~' (93). A key never ends with '!',
// so there is always room before it. Keys from the old engine ("10#a1b2c3",
// "00000003#0000") are printable ASCII too and need no change.
const ZERO = 33;
const BASE = 94;
const TOP = ZERO + BASE - 1;

const digit = (key: string, index: number): number => key.charCodeAt(index) - ZERO;
const char = (value: number): string => String.fromCharCode(value + ZERO);

/** A key strictly between `a` and `b` (fractions of digits; '' is 0 and null is 1). */
function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let common = 0;
    while (common < b.length && (a.charCodeAt(common) || ZERO) === b.charCodeAt(common)) common += 1;
    if (common > 0) return b.slice(0, common) + midpoint(a.slice(common), b.slice(common));
  }
  const low = a ? digit(a, 0) : 0;
  const high = b !== null && b.length ? digit(b, 0) : BASE;
  if (high - low > 1) return char(Math.floor((low + high) / 2));
  // Neighbouring digits: b's first digit alone is between when b goes on.
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return char(low) + midpoint(a.slice(1), null);
}

/** A key after `a` that stays short when items are added one after another. */
function after(a: string): string {
  for (let index = 0; index < a.length; index += 1) {
    if (a.charCodeAt(index) < TOP) return a.slice(0, index) + String.fromCharCode(a.charCodeAt(index) + 1);
  }
  return midpoint(a, null);
}

/** A key before `b` that stays short when items are added one before another. */
function before(b: string): string {
  for (let index = 0; index < b.length; index += 1) {
    if (digit(b, index) > 1) return b.slice(0, index) + char(digit(b, index) - 1);
  }
  return midpoint('', b);
}

/**
 * A key that sorts after `a` and before `b` (null: no item on that side).
 * When `a` is not before `b` (two devices made the same key), the key goes after `a`.
 */
export function keyBetween(a: string | null, b: string | null): string {
  if (a !== null && b !== null && a >= b) b = null;
  if (a === null && b === null) return char(Math.floor(BASE / 2));
  if (b === null) return after(a ?? '');
  if (a === null) return before(b);
  return midpoint(a, b);
}

/** `count` keys in order, all after `a` and before `b`. */
export function keysBetween(a: string | null, b: string | null, count: number): string[] {
  if (count <= 0) return [];
  if (count === 1) return [keyBetween(a, b)];
  if (b === null || (a !== null && a >= b)) {
    const keys: string[] = [];
    let last = a;
    for (let index = 0; index < count; index += 1) {
      last = keyBetween(last, null);
      keys.push(last);
    }
    return keys;
  }
  const half = Math.floor(count / 2);
  const middle = keyBetween(a, b);
  return [...keysBetween(a, middle, half), middle, ...keysBetween(middle, b, count - half - 1)];
}
